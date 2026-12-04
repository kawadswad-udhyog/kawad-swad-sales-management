# Kawad Swad ERP — Executed Test Evidence Report

**Executed On:** 2026-12-03  
**Runtime Environment:** Node.js `v22.23.5`, TypeScript `5.9.3`, Vite `6.4.1`, Python 3 (stdlib only — no `fastapi`/`pydantic`/`PyJWT`/`pip` installed in this container).

---

## 1. Real Apps Script VM Suites (Zero Simulator — Actual `.js` Files Loaded in `vm.runInContext`)

| Suite | Command | Result | Coverage |
|---|---|---|---|
| **128-Action Parity & Security VM Suite** | `node backend/tests/test_apps_script_128_actions_vm.mjs` | **14/14 PASS (0 FAIL)** | Exact 128:128 action/tab/ID parity vs `backend/app/action_registry.py`; 5 retired legacy aliases rejected (403); `AssetsMaintenance` & `ComplianceRecords` fail-closed (409, zero writes); missing `BridgeDomainHandlers.js` fail-closed; **all 125 runnable non-bootstrap actions** `CONFIRMED` + exact idempotent replay (`idempotent_replay=true`, zero dupes) + mutated-payload 409 conflict + reordered/extra physical headers; `AUDITOR` 403; non-Owner financial 403; unbalanced JV rejected; closed period rejected; inactive CoA rejected; unapproved advance rejected; `APPROVE_AND_EXECUTE_REQUEST` target failure leaves request `PENDING`; post-write read-back corruption quarantined as `RECOVERY_REQUIRED` (409) with `ExceptionRegister` row and zero false `CONFIRMED` audit; sequential monotonic IDs. |
| **Bootstrap Owner VM Suite** | `node backend/tests/test_apps_script_bootstrap_vm.mjs` | **7/7 PASS (0 FAIL)** | Frozen `Config.js`, mandatory HMAC + version + `+/-300s` skew rejection, uninterrupted `ScriptLock`, `BOOTSTRAP_FIRST_OWNER` happy path (`USR-*`, `AUTH-*`, `AUD-*`), replay & B3 idempotency, flush/latch failure quarantine (`RECOVERY_REQUIRED`), timeout quarantine, lock contention. |
| **Bridge Diagnostic VM Suite** | `node backend/tests/test_apps_script_bridge_diagnostic_vm.mjs` | **21/21 PASS (0 FAIL)** | Mutual-HMAC zero-write `BRIDGE_DIAGNOSTIC_PING`, tampered HMAC/envelope rejection, non-owner 403, replay cache 660s TTL & duplicate 409, CacheService fail-closed handling, zero business-write spies. |
| **Live Cutover Baseline VM Suite (Pre-existing, Preserved)** | `node backend/tests/test_apps_script_live_cutover_baseline_vm.mjs` | **28/28 PASS (0 FAIL)** | `IdAllocations` integrity, legacy epoch rejection, PK resolution, fail-closed unresolved tables, purge preservation of `IdAllocations`. |

**Apps Script Real VM Subtotal:** **70/70 checks PASSED (0 FAILED)**.

---

## 2. Frontend TypeScript Tests, Typecheck & Production Build

| Suite / Check | Command | Result | Notes |
|---|---|---|---|
| **Final Frontend & Cross-Layer Contracts** | `npx tsx scripts/test_final_frontend_contracts.ts` | **5/5 PASS (0 FAIL)** | Payment ID safety, `localActivityHints` vs `auditLogs` separation, empty array hydration for `users`/`approval_requests`, `AuditView` authoritative scope, backend reconciliation/opening-balance/audit contracts. |
| **Mission 21 Storage Readiness** | `npx tsx scripts/test_mission21_storage_readiness.ts` | **9/9 PASS (0 FAIL)** | Health polling, capabilities, bridge-unconfigured write lock. |
| **Mission 25 Workspace & Dashboard** | `npx tsx scripts/test_mission25_workspace_dashboard.ts` | **9/9 PASS (0 FAIL)** | Workspace hydration, dashboard metrics, write-lock state. |
| **Mission 28B Session & Recovery** | `npx tsx scripts/test_mission28b_session_and_recovery.ts` | **9/9 PASS (0 FAIL)** | 15m inactivity / 2m warning / 2h max lifetime, `sessionStorage` isolation, multi-tab sync, stale user isolation, HTTP 401 handling, keepalive logout. |
| **Mission 51B-1 Frontend Tx Safety** | `npx tsx scripts/test_mission51b1_frontend_transaction_safety.ts` | **5/5 PASS (0 FAIL)** | Unknown-outcome locking and proxy recovery. |
| **Mission 51B-1R-F2 Tx Identity Closure** | `npx tsx scripts/test_mission51b1rf2_transaction_identity_closure.ts` | **39/39 PASS (0 FAIL)** | Nonce binding across sales, purchasing, workforce, salary, expenses, accounting. |
| **Phase 1.6 Frontend Contracts** | `npx tsx scripts/test_phase1_6_frontend_contracts.ts` | **17/17 PASS (0 FAIL)** | API payload normalization, role workspace isolation, zero mock defaults. |
| **TX-FINAL-04 Unknown Safety** | `npx tsx scripts/test_tx_final_04_frontend_unknown_safety.ts` | **6/6 PASS (0 FAIL)** | Fail-closed unknown-outcome safety across fetch/timeout/CORS errors. |
| **Mission 51B-1R-F Persistence & Fingerprint** | `npx tsx scripts/test_mission51b1rf_persistence_and_fingerprint.ts` | **17/18 PASS (1 FAIL — Pre-existing stale literal check)** | Test 18 asserts the pre-Mission-25 literal string `if (isOutcomeLocked \|\| shouldBlockDraftNonceReset(unknownOutcome)) return;` in `src/views/PurchasingView.tsx`, whereas Mission 25 strengthened line 1017 to `if (isWriteDisabled \|\| shouldBlockDraftNonceReset(unknownOutcome)) return;` where `isWriteDisabled = isOutcomeLocked \|\| isStorageWriteLocked`. Preserved unweakened per policy. |
| **TypeScript Typecheck** | `npm run lint` (`tsc --noEmit`) | **PASS (0 errors)** | Verified in final build step. |
| **Vite Production Build** | `npm run build` (`vite build`) | **PASS (0 errors)** | Verified in final build step. |

---

## 3. Backend Python Verification

| Check | Command | Result | Notes |
|---|---|---|---|
| **Python Bytecode Compilation** | `python3 -m compileall -q backend/app` | **PASS (0 syntax errors)** | Verified across all `backend/app/**/*.py` files including modified `v2_erp.py`, `reconciliation.py`, and `sales.py`. |
| **FastAPI / Pydantic Runtime Unit Tests (`backend/tests/test_*.py`)** | `python3 -m unittest discover -s backend/tests -p "test_*.py"` | **NOT EXECUTED (Environment Blocker)** | This container ships Python 3 stdlib only (`fastapi`, `pydantic`, `PyJWT`, `gspread`, `pip`, and `uv` are not installed). Must be executed in CI or a Python virtualenv with `pip install -r backend/requirements.txt` before production release. |

---

## 4. Explicit Statement of What Was NOT Executed
1. **Python FastAPI runtime test suites (`backend/tests/test_*.py` and `verify_acceptance_and_reconciliation.py`)** were NOT executed in this container due to missing Python third-party packages (`fastapi`, `pydantic`, `PyJWT`).
2. **Live Google Apps Script Web App deployment and live Google Sheets mutations** were NOT executed (`clasp` / Apps Script deployment credentials are not present, and live business workbooks must not be mutated without Owner cutover approval).
3. **Live Render backend/frontend deployment and GitHub push** were NOT executed (this workspace snapshot has no `.git` directory or Render deploy credentials).
4. **Live authenticated production business transactions** were NOT executed (strictly read-only health/auth probes only).
