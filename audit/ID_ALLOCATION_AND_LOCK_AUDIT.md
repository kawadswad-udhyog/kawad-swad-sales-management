# Kawad Swad ERP — ID Allocation & ScriptLock Ownership Audit

**Evidence Classification:** `SOURCE VERIFIED` + `LOCAL TEST VERIFIED` (real `LockService.getScriptLock()` spy in Node.js VM; NOT live Apps Script verified).

---

## 1. Authoritative Allocator Architecture

`apps_script/IdAllocator.js` is the single authoritative ID allocator for both FastAPI bridge writes and Blueprint v2.0 standalone engines:

- **`ksAllocateIdLocked_(targetTabName, nonce, opts)`**:
  - **Precondition:** Caller MUST already hold `LockService.getScriptLock()`. Fails closed with `LOCK_OWNERSHIP_VIOLATION` if `!lock.hasLock()`.
  - **Prefix resolution (`ksResolveApprovedIdPrefix_`):** When `opts.allowBridgeTablePrefix === true` and `opts.explicitPrefix` is provided, uses `opts.explicitPrefix` first (preserving canonical bridge prefixes such as `SupplierPayments -> SPAY` vs Blueprint `PAY`); otherwise resolves strictly from `KS_CONFIG.ID_PREFIXES` and fails closed with `UNAPPROVED_ID_PREFIX`.
  - **Idempotency & anti-collision:** Scans `IdAllocations` (by `nonce` + `tab_name`) AND the target sheet's PK column so pre-existing records can never collide and archived IDs are never recycled.
  - **Zero nonce fallback:** Never returns the idempotency `nonce` as a business ID (`ALLOCATED_ID_EQUALS_NONCE_FORBIDDEN` / `MISSING_ALLOCATED_BUSINESS_ID`).
  - **Lock lifecycle:** NEVER acquires and NEVER releases `ScriptLock`.
- **`ksAllocateId(targetTabName, nonce, opts)`**:
  - **Caller-locked mode (`opts.callerHoldsLock === true`):** Delegates directly to `ksAllocateIdLocked_` without acquiring/releasing `ScriptLock`.
  - **Standalone 2-arg mode:** Rejects with `LOCK_OWNERSHIP_VIOLATION` (WITHOUT releasing the caller's lock!) if `lock.hasLock()` is already `true`; otherwise acquires `ScriptLock` with `KS_CONFIG.LOCK_TIMEOUT_MS` (failing closed with `LOCK_ACQUISITION_TIMEOUT`), delegates to `ksAllocateIdLocked_`, and releases in `finally`.

---

## 2. Complete Allocator Call-Site Audit

| File | Function / Entry Point | Allocator Invoked | Lock Ownership Context | Duplicate `IdAllocations` Risk | Status |
|---|---|---|---|---|---|
| `apps_script/WebAppBridge.js` | `ksWriteCanonicalRowByHeaders_` | `ksAllocateIdLocked_(targetTab, nonce, { explicitPrefix, allowBridgeTablePrefix: true, idFieldHint })` | `doPost` holds `ScriptLock` continuously | **ELIMINATED** — `ksRecordIdAllocation_` deduplicates `(nonce, targetTab)` and rejects conflicting IDs (`DUPLICATE_ALLOCATION_CONFLICT`) | `LOCAL TEST VERIFIED` |
| `apps_script/BridgeDomainHandlers.js` | `ksAllocateBridgeIdLocked_` (all 60+ specialized action call-sites) | Delegates to `ksAllocateIdLocked_` (primary uses `active.nonce`; children use `active.nonce + '::' + targetTab + '::' + seq`) | `doPost` holds `ScriptLock` continuously | **ELIMINATED** — primary nonce written once; child sub-nonces distinct; all recorded in `txState.allocatedRecords` | `LOCAL TEST VERIFIED` |
| `apps_script/BootstrapOwnerHandler.js` | `ksHandleBootstrapFirstOwnerLocked_` | `ksAllocateIdLocked_` (`Users`, `AuthUsers`, `AuditLog`) | `doPost` holds `ScriptLock` continuously | **NONE** (untouched; 7/7 bootstrap VM tests pass) | `LOCAL TEST VERIFIED` |
| `apps_script/AuditAndExceptions.js` | `ksLogAuditStrictLocked_`, `ksLogExceptionLocked_`, `ksLogAudit_`, `ksLogException_` | `ksAllocateIdLocked_` when locked; `ksAllocateId` only if standalone unlocked | Respects `callerHoldsLock` / `lock.hasLock()` — never releases caller lock | **NONE** (unique `AUD_*` / `EXC_*` nonces) | `LOCAL TEST VERIFIED` |
| `apps_script/AccountingEngine.js` | `ksPostBalancedJournalVoucher` | `tx.allocateId` -> `ksAllocateIdLocked_` (`JournalEntries`, `JournalEntryLines`) | `ksExecuteGovernedTx_` (acquires once if standalone; reuses if nested under `WorkforceEngine`) | **NONE** (parent + child sub-nonces) | `LOCAL TEST VERIFIED` |
| `apps_script/SalesEngine.js` | `ksCreateSalesOrder`, `ksCreateSalesInvoice`, `ksRecordCustomerReceiptAndAllocation` | `tx.allocateId` -> `ksAllocateIdLocked_` | `ksExecuteGovernedTx_` (single lock lifecycle) | **NONE** | `LOCAL TEST VERIFIED` |
| `apps_script/InventoryEngine.js` | `ksCreateInventoryLotAndReceipt` | `tx.allocateId` -> `ksAllocateIdLocked_` (`InventoryLots`, `InventoryMovements`) | `ksExecuteGovernedTx_` (acquires once standalone; reuses caller lock when called from `ProductionAndPackagingEngine`) | **NONE** | `LOCAL TEST VERIFIED` |
| `apps_script/ProductionAndPackagingEngine.js` | `ksCreateProductionOrder`, `ksRecordProductionConsumption`, `ksRecordProductionOutputAndLoss`, `ksRecordQualityRelease`, `ksRecordPackagingOutput` | `tx.allocateId` -> `ksAllocateIdLocked_` + nested `ksCreateInventoryLotAndReceipt(..., { callerHoldsLock: true, skipEngineAudit: true })` | Outer `ksExecuteGovernedTx_` holds single lock across entire parent + child chain | **NONE** | `LOCAL TEST VERIFIED` |
| `apps_script/WorkforceEngine.js` | `ksRegisterWorkerOrEmployee`, `ksRecordWorkerProductionEntry`, `ksVerifyWorkerProductionEntry`, `ksRecordEmployeeAdvance`, `ksProcessGigWorkerPayout`, `ksProcessFixedEmployeeSalary` | `tx.allocateId` -> `ksAllocateIdLocked_` + nested `ksPostBalancedJournalVoucher(..., { callerHoldsLock: true, skipEngineAudit: true })` | Outer `ksExecuteGovernedTx_` holds single lock across workforce write + nested journal voucher | **NONE** | `LOCAL TEST VERIFIED` |
| `apps_script/ReleaseAndTests.js` | Disposable-copy test helpers (`ksRunPhaseG*`) | Standalone `ksAllocateId` (2-arg unlocked) | Acquires & releases lock cleanly per standalone test call | **NOT EXECUTED** (prohibited on live workbook) | `SOURCE VERIFIED` |

---

## 3. Nested Lock Propagation Matrix (Verified via `LockService.getScriptLock()` Spy)

| Call Chain | `waitLockCount` | `releaseLockCount` | Premature Release? | Test Reference |
|---|---|---|---|---|
| `doPost` -> `ksRouteGovernedWrite_` -> `ksWriteCanonicalRowByHeaders_` -> `ksAllocateIdLocked_` -> `ksLogAuditStrictLocked_` | `1` | `1` | **NO** | `test_apps_script_correction_vm.mjs` B1 |
| `ksRecordProductionOutputAndLoss` -> `ksCreateInventoryLotAndReceipt` | `1` | `1` | **NO** | `test_apps_script_correction_vm.mjs` B2 |
| `ksRecordPackagingOutput` -> `ksCreateInventoryLotAndReceipt` | `1` | `1` | **NO** | `test_apps_script_correction_vm.mjs` B3 |
| `ksRecordEmployeeAdvance` -> `ksPostBalancedJournalVoucher` | `1` | `1` | **NO** | `test_apps_script_correction_vm.mjs` B4 |
| `ksProcessGigWorkerPayout` -> `ksPostBalancedJournalVoucher` | `1` | `1` | **NO** | `test_apps_script_correction_vm.mjs` B4 |
| `ksProcessFixedEmployeeSalary` -> `ksPostBalancedJournalVoucher` | `1` | `1` | **NO** | `test_apps_script_correction_vm.mjs` B4 |
| Standalone `ksAllocateId(tab, nonce)` | `1` | `1` | **NO** | `test_apps_script_correction_vm.mjs` B5 |
| `ksAllocateIdLocked_` called without lock | `0` | `0` | Throws `LOCK_OWNERSHIP_VIOLATION` | `test_apps_script_correction_vm.mjs` B5 |
| Standalone 2-arg `ksAllocateId` called while lock already held | `0` | `0` | Throws `LOCK_OWNERSHIP_VIOLATION` without releasing outer lock | `test_apps_script_correction_vm.mjs` B5 |

---

## 4. Remaining Risks & Boundaries

1. **Google Apps Script execution time limit (6 minutes):** `ScriptLock` is automatically released by Google's runtime if Apps Script suffers an abrupt hard timeout mid-write. Partial rows are preserved and caught on retry only if the quarantine write completed before timeout; abrupt timeout recovery relies on forensic `IdAllocations` + `AuditLog` comparison (consistent with existing `BootstrapOwnerHandler` B4 design).
2. **Legacy non-production scripts (`ReleaseAndTests.js`, `GovernanceInit.js`, etc.):** Not modified; only run manually on disposable copies.
3. **Live Apps Script runtime concurrency:** Verified locally via deterministic VM spies (`LOCAL TEST VERIFIED`); live Google `LockService` contention testing requires an authorized disposable-copy deployment outside this mission's scope.
