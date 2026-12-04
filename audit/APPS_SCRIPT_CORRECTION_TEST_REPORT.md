# Kawad Swad ERP — Consolidated Apps Script Correction Test Report

**Test Date:** 2026-12-04  
**Environment:** Local container (`/app/applet`) — Node.js v22.23.5, Python 3 stdlib  
**Production Safety Statement:** **ZERO live Google Sheets accesses, ZERO live Apps Script executions, ZERO `clasp` pushes/deployments, and ZERO production writes occurred during any test.**

---

## 1. Summary of Executed Verification Suites

| # | Suite / Check | Exact Command | Passed | Failed | Evidence Classification |
|---|---|---|---|---|---|
| 1 | Consolidated Correction VM Suite (Categories A–H) | `node backend/tests/test_apps_script_correction_vm.mjs` | **29** | **0** | `LOCAL TEST VERIFIED` |
| 2 | 128-Action Parity, Replay, Conflict & Security VM Suite | `node backend/tests/test_apps_script_128_actions_vm.mjs` | **14** (covers all 128 actions & 125 runnable executions + replay + conflict) | **0** | `LOCAL TEST VERIFIED` |
| 3 | Owner Bootstrap Security & Quarantine VM Suite | `node backend/tests/test_apps_script_bootstrap_vm.mjs` | **7** | **0** | `LOCAL TEST VERIFIED` |
| 4 | Bridge Diagnostic HMAC & Zero-Write VM Suite | `node backend/tests/test_apps_script_bridge_diagnostic_vm.mjs` | **21** | **0** | `LOCAL TEST VERIFIED` |
| 5 | Live Cutover Baseline VM Suite (Untouched File) | `node backend/tests/test_apps_script_live_cutover_baseline_vm.mjs` | **28** | **0** | `LOCAL TEST VERIFIED` |
| 6 | FastAPI Bridge Client Syntax & Contract AST Check | `python3 -m py_compile backend/app/apps_script_bridge.py` + AST contract verification | **23** `BridgeResult` fields + guards verified | **0** | `STATIC CHECK VERIFIED` |

**Total Automated Local VM Assertions Executed:** **99 / 99 PASSED (0 FAILED)**.

---

## 2. Detailed Coverage Matrix (`test_apps_script_correction_vm.mjs` — 29/29)

- **Category A — Bridge Dispatch (A1–A4):**
  - `A1`: Exact 128-action clean partition (`BOOTSTRAP_FIRST_OWNER`, 2 pending-mapping blocked, specialized handlers, approved generic single-row); `KS_BRIDGE_ALLOWED_TARGET_TABS` strictly limited to 55 canonical backend tables.
  - `A2`: Proposed Blueprint v2.0 tables (`ProductionOrders`, `MaterialConsumption`, `ProductionOutputs`, `PackagingOutputs`, `JournalEntries`, `SalesInvoices`, `CustomerPayments`) fail closed (`403`) with zero writes.
  - `A3`: Retired legacy action (`RECORD_CUSTOMER_PAYMENT` -> `ACTION_RETIRED_USE_CANONICAL`, 403) and unregistered action (`UNKNOWN_UNREGISTERED_ACTION` -> `UNREGISTERED_BRIDGE_ACTION`, 403) fail closed.
  - `A4`: Missing `BridgeDomainHandlers.js` fails closed as `REJECTED` (`SPECIALIZED_HANDLER_NOT_LOADED`, HTTP 503) with zero writes and zero `ExceptionRegister` rows.
- **Category B — ScriptLock Ownership & Propagation (B1–B6):**
  - `B1`: Bridge `doPost` acquires once and releases once (`waitLockCount === 1`, `releaseLockCount === 1`).
  - `B2`: Nested `ksRecordProductionOutputAndLoss -> ksCreateInventoryLotAndReceipt` holds single `ScriptLock`.
  - `B3`: Nested `ksRecordPackagingOutput -> ksCreateInventoryLotAndReceipt` holds single `ScriptLock`.
  - `B4`: Nested Workforce -> AccountingEngine (`ksRecordEmployeeAdvance`, `ksProcessGigWorkerPayout`, `ksProcessFixedEmployeeSalary` -> `ksPostBalancedJournalVoucher`) each hold single `ScriptLock`.
  - `B5`: Standalone `ksAllocateId` acquires/releases once; `ksAllocateIdLocked_` without lock throws `LOCK_OWNERSHIP_VIOLATION`; 2-arg `ksAllocateId` while lock already held throws `LOCK_OWNERSHIP_VIOLATION` without releasing caller lock.
  - `B6`: Lock timeout fails closed cleanly with `LOCK_ACQUISITION_TIMEOUT`.
- **Category C — ID Allocation Integrity (C1–C2):**
  - `C1`: Single-row bridge write creates exact 1 `IdAllocations` row (zero duplicates), idempotent replay returns identical `allocated_id` with zero extra rows, next nonce allocates strictly monotonic ID, `allocated_id !== nonce`.
  - `C2`: Multi-row `POST_JOURNAL_VOUCHER`, `CREATE_SALE`, and `ksRecordCustomerReceiptAndAllocation` return complete parent-child `allocated_records` with zero duplicate `IdAllocations` rows.
- **Category D — Validate Before First Write (D1–D7):**
  - `D1`: `ksRecordCustomerReceiptAndAllocation` over-allocation (`500 > 300`) rejected (`ALLOCATION_EXCEEDS_RECEIPT`) with ZERO `CustomerPayments`, ZERO `CustomerPaymentAllocations`, ZERO `IdAllocations`.
  - `D2`: `ksPostBalancedJournalVoucher` missing `account_code` on line 2 rejected (`MISSING_ACCOUNT_CODE`) with ZERO rows/IDs.
  - `D3`: `ksCreateSalesOrder` negative quantity on line 2 rejected with ZERO rows/IDs.
  - `D4`: `ksRecordQualityRelease` non-existent `product_lot_id` rejected (`LOT_NOT_FOUND`) with ZERO rows/IDs.
  - `D5`: `ksCreateSalesInvoice` invalid parent `sales_order_id` rejected (`INVALID_SALES_ORDER_ID`) with ZERO rows/IDs.
  - `D6`: `CREATE_CUSTOMER` with existing PK rejected (`DUPLICATE_PRIMARY_KEY_OVERWRITE_FORBIDDEN`, 409) without modifying existing customer row.
  - `D7`: Duplicate (`SCHEMA_DUPLICATE_HEADER`) and blank (`SCHEMA_BLANK_HEADER`) Row-1 headers rejected before write.
- **Category E — Partial Writes & Quarantine Recovery (E1–E3):**
  - `E1`: Simulated failure on `JournalEntryLines` line 2 returns `RECOVERY_REQUIRED`, preserves header row non-destructively, appends `ExceptionRegister` quarantine with `allocated_records` + `written_records`, emits ZERO `CONFIRMED` audit rows, and blocks subsequent retry with `TRANSACTION_QUARANTINED_RECOVERY_REQUIRED` (zero duplicate rows).
  - `E2`: Simulated failure on bridge `POST_JOURNAL_VOUCHER` `JournalLines` line 2 returns `RECOVERY_REQUIRED` (409), preserves `JournalHeaders` row, quarantines in `ExceptionRegister`, emits ZERO `CONFIRMED` audit rows, and blocks signed retry with `TRANSACTION_QUARANTINED_RECOVERY_REQUIRED` (409).
  - `E3`: Post-write `AuditLog` failure returns `RECOVERY_REQUIRED` (409) with `ExceptionRegister` quarantine.
- **Category F — Accounting Controls (F1–F3):**
  - `F1`: Balanced journal voucher accepted (`CONFIRMED`, `VERIFIED`, 3 verified records) with integer-paise math.
  - `F2`: Unbalanced (`UNBALANCED_JOURNAL_VOUCHER`), closed period (`CLOSED_PERIOD_VIOLATION`), and inactive COA (`INACTIVE_ACCOUNT_CODE`) rejected with zero writes.
  - `F3`: Missing `FinancialPeriods` fails closed (`FINANCIAL_PERIOD_UNCONFIGURED`, zero writes) and succeeds when explicit `{ allowUnconfiguredBootstrapPeriod: true }` is passed.
- **Category G — Read-Back Verification (G1–G3):**
  - `G1`: Missing mandatory field (`record_date`) on read-back quarantined as `RECOVERY_REQUIRED`.
  - `G2`: Corrupted PK on read-back quarantined as `RECOVERY_REQUIRED` (409).
  - `G3`: Corrupted parent FK (`parent_record_id`) on child read-back quarantined as `RECOVERY_REQUIRED`.
- **Category H — Security & RBAC (H1):**
  - Invalid HMAC (401), stale timestamp >300s (401), `payload_hash` replay conflict (409), `AUDITOR` write (403), `FIELD_SALESMAN` on `POST_JOURNAL_VOUCHER` (403), and unauthorized standalone engine user (`ACCESS_DENIED`) all verified fail-closed.

---

## 3. Known Test Environment Limitations (Honest Disclosure)

1. **FastAPI `pytest` not executed:** The local container Python environment contains only Python standard library modules (`fastapi`, `pydantic`, `PyJWT`, `httpx`, `pytest` are not installed in this container). `backend/app/apps_script_bridge.py` was verified via `python3 -m py_compile` and AST contract inspection (`STATIC CHECK VERIFIED`). Full `pytest` execution should be run in the backend CI / virtualenv environment prior to production release.
2. **No live Google Apps Script / Google Sheets execution:** All Apps Script tests ran inside local Node.js `vm` harnesses simulating `SpreadsheetApp`, `LockService`, `PropertiesService`, `Utilities`, `Session`, and `ContentService`. Live runtime verification requires deploying to a disposable copy workbook after Owner review.
