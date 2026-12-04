# Kawad Swad ERP — Final Master Implementation Changelog

**Timestamp (UTC):** 2026-12-03  
**Scope:** Coordinated cross-layer hardening across Google Apps Script Single-Write-Owner gateway, FastAPI backend, React/TypeScript frontend, automated VM/contract verification, and governance registers.

---

## 1. Google Apps Script Gateway (`apps_script/`)

### Created: `apps_script/BridgeDomainHandlers.js`
- Implemented lock-preserving central monotonic business ID allocator (`ksAllocateBridgeIdLocked_`) that operates under caller-held `ScriptLock` without ever releasing locks prematurely or falling back to `nonce`/`Date.now()`.
- Implemented strict Row-1 header-name-mapped row mutation helpers (`ksBridgeAppendRowLocked_`, `ksBridgeUpdateRowLocked_`, `ksBridgeUpsertRowLocked_`, `ksBridgeDeleteRowsLocked_`) with mandatory `SpreadsheetApp.flush()` and full field-by-field authoritative read-back verification (immune to reordered or extra physical columns).
- Implemented pre-flight tab existence checks (`ksBridgeAssertTabsExist_`), open accounting period checks (`ksBridgeAssertOpenPeriodLocked_` supporting `entry_date`, `journal_date`, `voucher_date`, `record_date`), active chart-of-accounts verification (`ksBridgeAssertActiveAccountsLocked_`), and atomic credit-approval CAS checks.
- Implemented all **69** specialized multi-table, child-row, bulk-row, delete, and strict state-machine domain handlers inside `ksDispatchBridgeDomainAction_`, covering:
  - Double-entry accounting (`POST_JOURNAL_VOUCHER`, `REVERSE_JOURNAL_VOUCHER`, `CLOSE_ACCOUNTING_PERIOD`)
  - Sales, invoices, orders, payments, cancellations, and resumes (`CREATE_SALE`, `CREATE_SALES_INVOICE`, `CREATE_SALES_ORDER`, `CREATE_LEGACY_SALES_ORDER`, `CONFIRM_SALES_ORDER`, `RESUME_SALE`, `CANCEL_SALE`, `RECORD_SALE_PAYMENT`)
  - Approvals and credit overrides (`APPROVE_AND_EXECUTE_REQUEST` executing target mutation BEFORE marking `EXECUTED`, `REJECT_APPROVAL_REQUEST`, `RESERVE_CREDIT_APPROVAL`, `CONSUME_CREDIT_APPROVAL`, `RELEASE_CREDIT_APPROVAL`)
  - Procurement (`CREATE_PURCHASE_ORDER`, `RECEIVE_GOODS`, `CREATE_GOODS_RECEIPT`, `RECORD_SUPPLIER_PAYMENT`, `APPLY_SUPPLIER_ADVANCE`, `CREATE_SUPPLIER_RETURN`)
  - Raw materials, milling, production, and packaging (`VERIFY_RAW_MATERIAL_OPENING_STOCK`, `RECEIVE_RAW_MATERIAL`, `RECORD_MILLING_BATCH`, `RECOVER_MILLING_BATCH`, `CREATE_PRODUCTION_BATCH`, `ISSUE_RAW_MATERIALS`, `APPROVE_PRODUCTION_BATCH`, `REJECT_PRODUCTION_BATCH`, `RECOVER_RAW_MATERIALS_STATUS`, `RESOLVE_LEGACY_BATCH_COST`, `RECORD_PACKAGING_BATCH`, `RECORD_PACKAGING_PENDING_REVIEW`, `RECONCILE_PACKAGING_BATCH`, `RECOVER_PACKAGING`, `APPROVE_PACKAGING_DISCREPANCY`)
  - Quality, lots, returns, complaints, logistics, and dispatches (`CREATE_QUALITY_CHECK`, `CREATE_PRODUCT_LOT`, `UPDATE_LOT_STATUS`, `CREATE_CUSTOMER_RETURN`, `CREATE_COMPLAINT_OR_RECALL`, `CREATE_VAN_LOADING_PASS`, `ACCEPT_VAN_LOADING_PASS`, `REPORT_VAN_LOADING_DISCREPANCY`, `CANCEL_VAN_LOADING_PASS`, `PRODUCTION_STOCK_DISPATCH`, `RECONCILE_DISPATCH`, `RECORD_DISTRIBUTION_DISPATCH`, `RECORD_STOCK_MOVEMENT`, `REVIEW_STOCK_DISCREPANCY`, `REQUEST_STOCK_ADJUSTMENT`)
  - Identity, workforce, payroll, gig payouts, advances, and deletes (`CREATE_USER`, `UPDATE_USER`, `DEACTIVATE_USER`, `REACTIVATE_USER`, `RECONCILE_ROLE_ALIAS`, `CALCULATE_PAYROLL`, `UPDATE_PAYROLL_ITEM`, `RECORD_WORKFORCE_PAYMENT`, `UPSERT_SALARY_STRUCTURE`, `BULK_LABOUR_ATTENDANCE`, `RECORD_BULK_WORKER_ATTENDANCE`, `SUBMIT_DAILY_CLOSING`, `VERIFY_GIG_WORK_ENTRY`, `PAY_GIG_WORK_ENTRY`, `DISBURSE_APPROVED_ADVANCE`, `DELETE_CUSTOM_ROLE`, `REMOVE_DUPLICATE_ATTENDANCE`).

### Modified: `apps_script/WebAppBridge.js`
- Aligned `KS_BRIDGE_ACTION_TARGET_TAB_MAP` to an exact **128:128** single-tab match with `backend/app/action_registry.py` (`GOVERNED_ACTION_REGISTRY`), eliminating dual-target ambiguity.
- Retired 5 Apps Script-only legacy aliases (`CREATE_PRODUCTION_ORDER`, `QUALITY_CHECK_DECISION`, `RECORD_CUSTOMER_PAYMENT`, `RECORD_MATERIAL_CONSUMPTION`, `RECORD_PRODUCTION_OUTPUT`) into `KS_BRIDGE_RETIRED_LEGACY_ACTIONS` returning explicit HTTP 403 `ACTION_RETIRED_USE_CANONICAL`.
- Added fail-closed `KS_BRIDGE_PENDING_OWNER_MAPPING_TABS` guard (`AssetsMaintenance`, `ComplianceRecords`) returning HTTP 409 `PENDING_OWNER_MAPPING_BLOCKED` with zero writes until signed Owner schema mapping exists.
- Added defense-in-depth action-level RBAC table (`KS_BRIDGE_ACTION_ALLOWED_ROLES`) on high-privilege governance, approval, accounting, and payroll actions.
- Eliminated the `|| nonce` fallback in `doPost()`: all **64** ID-requiring actions (`KS_BRIDGE_ID_REQUIRED_ACTIONS`) must return a permanent centrally allocated business ID (`allocated_id !== nonce`) or fail closed with `MISSING_ALLOCATED_BUSINESS_ID`.
- Replaced broken legacy engine routing in `ksRouteGovernedWrite_` with strict dispatch to `KS_BRIDGE_SPECIALIZED_ACTIONS` (failing closed with `SPECIALIZED_HANDLER_NOT_LOADED` if `BridgeDomainHandlers.js` is not loaded — never silently falling back to single-row writes) and `KS_BRIDGE_APPROVED_GENERIC_SINGLE_ROW_ACTIONS` (56 explicitly allowlisted simple single-row actions with built-in central monotonic ID allocation when omitted).
- Added non-sensitive `domain_handlers_loaded` and `registered_action_count` read-only status fields to `doGet()`.

### Preserved Untouched
- `apps_script/LiveCutoverGate.js` and `backend/tests/test_apps_script_live_cutover_baseline_vm.mjs` (pre-existing Mission 29B-1B/1C work) were preserved completely untouched and re-verified (28/28 passing).

---

## 2. FastAPI Backend (`backend/app/`)

### Modified: `backend/app/routers/v2_erp.py`
- Upgraded `TransactionReconcileRequest` and `POST /api/v2/transactions/{nonce}/reconcile` to require structured Owner reconciliation proof (`disposition`, `evidence_reference`, `owner_approval_confirmed`, optional `evidence_hash`, `affected_ids`, and mandatory `final_allocated_id` when `disposition == "CONFIRMED_IN_SHEET"`) instead of free-text-only reconciliation, persisting structured evidence in both the transaction coordinator and `AuditLog`.

### Modified: `backend/app/accounting/reconciliation.py`
- Annotated `propose_opening_balances()` output explicitly with `approval_status: "UNAPPROVED_PROPOSAL_DO_NOT_POST"`, `approved_for_posting: False`, and explicit `warnings` flagging the unapproved ₹45.00/packet finished-goods valuation placeholder and ₹0.00 liabilities assumption without fabricating CA/Owner policy.

### Modified: `backend/app/routers/sales.py`
- Aligned legacy sales order audit logging action string from `"CREATE_SALES_ORDER"` to `"CREATE_LEGACY_SALES_ORDER"` to match its governed Apps Script bridge action.

---

## 3. Frontend (`src/`)

### Modified: `src/context/StoreContext.tsx`
- Removed synthetic `payment_id: res.payment_id || newSale.bill_number` fallback in `createSale`; payment records are appended only when the server returns a real `res.payment_id`.
- Separated non-authoritative `localActivityHints` state from server-verified `auditLogs` so `addAuditLog()` never contaminates `AuditView` or Excel exports with synthetic client-side `AUD-*` entries.
- Fixed workspace hydration for `users` and `approval_requests` so authoritative empty arrays (`[]`) from `/api/workspace` clear stale client state (removing the `workspace.users.length > 0` guard).

### Modified: `src/views/AuditView.tsx`
- Clarified subtitle so users know the table and Excel export contain strictly authoritative server-verified `AuditLog` records from Google Sheets (local UI hints excluded).

---

## 4. Automated Test Suites & Deliverables
- Created `backend/tests/test_apps_script_128_actions_vm.mjs` (real Node VM harness executing actual Apps Script files across all 128 actions + negative security/accounting/corruption invariants).
- Created `scripts/test_final_frontend_contracts.ts` (regression contracts for payment ID safety, audit log isolation, stale collection hydration, and backend reconciliation/opening-balance guards).
- Generated `docs/ERP_ACTION_CONTRACT_REGISTER.csv`, `docs/ERP_SCHEMA_RECONCILIATION.csv`, `docs/PHASE16_128_ACTION_MATRIX_FINAL.csv`, `docs/ERP_TEST_EVIDENCE.md`, `docs/ERP_KNOWN_BLOCKERS.md`, `docs/ERP_DEPLOYMENT_VERIFICATION.md`, and updated `README.md`.
