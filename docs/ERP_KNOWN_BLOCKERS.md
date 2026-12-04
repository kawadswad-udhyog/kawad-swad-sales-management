# Kawad Swad ERP — Known Real Blockers (External, Owner & CA Sign-Off)

This document lists ONLY genuine verified blockers that remain outside automated local code remediation. No placeholder or speculative blockers are included.

---

## 1. Deployment & Repository Infrastructure Blockers (Container / Ops)

| ID | Blocker | Impact | Required Resolution |
|---|---|---|---|
| **OPS-01** | **No `.git` metadata or GitHub push credentials in this container** | Changes made in this workspace could not be committed or pushed to GitHub `main` from inside this runtime. | Sync verified workspace files to GitHub `kawadswad-udhyog/kawad-swad-sales-management` via authorized Git / AI Studio GitHub workflow and verify target SHA. |
| **OPS-02** | **Apps Script v8 Deployment Required (`apps_script/BridgeDomainHandlers.js` + updated `WebAppBridge.js`)** | Live production Apps Script Web App does NOT yet include `BridgeDomainHandlers.js` or the hardened 128-action `WebAppBridge.js`. No `clasp` CLI, `.clasp.json`, or Apps Script Script ID exists in this container. | Copy/push `apps_script/BridgeDomainHandlers.js` and updated `apps_script/WebAppBridge.js` into the bound Google Apps Script project, verify `appsscript.json` (`executeAs: USER_DEPLOYING`, `access: ANYONE_ANONYMOUS`), deploy a new Web App version, and confirm `GET <WEBAPP_URL>` returns `domain_handlers_loaded: true` and `registered_action_count: 128`. |
| **OPS-03** | **Python FastAPI Unit Suites Not Executed Locally in Container** | Python runtime in this container has stdlib only (`fastapi`/`pydantic`/`PyJWT`/`pip` absent). | Run `SALES_TESTING=1 SALES_ENV=development PYTHONPATH=backend python3 -m unittest discover -s backend/tests -p "test_*.py" -v` in CI or Render build/test environment before promoting to production. |
| **OPS-04** | **Render Auto-Deploy Verification Required After Push** | Live Render services (`kawad-swad-sales-dev` and `kawad-swad-sales-frontend`) currently serve the previously deployed commit, NOT these new changes. | After GitHub sync and Apps Script deployment, verify Render build logs, deployed commit SHA, `/health`, `/api/health`, authenticated `/api/v2/meta/capabilities`, and frontend bundle hash. |

---

## 2. Owner Schema & Workbook Governance Blockers (Fail-Closed by Design)

| ID | Blocker | Current Behavior | Required Owner Artifact |
|---|---|---|---|
| **DB-007** | **12 Conflicting Core Tables Pending Physical Row-1 Header Verification** (`CustomRoles`, `Customers`, `Expenses`, `PackagingBatches`, `ProductionBatches`, `Products`, `RawMaterials`, `SalaryIncentives`, `Sales`, `ShopVisits`, `Suppliers`, `Workers`) | Backend `schema_registry.py` enforces fail-closed write protection until reconciled. Apps Script handlers use strict Row-1 header-name mapping (order-independent), but backend schema reconciliation remains required. | Owner exports physical Row-1 headers from the live Google Sheet and configures `SALES_APPROVED_CORE_SCHEMA_RECONCILIATIONS_JSON`. |
| **OWN-01** | **Unapproved Schema Tabs: `AssetsMaintenance` (`RECORD_ASSET_MAINTENANCE`) and `ComplianceRecords` (`RECORD_COMPLIANCE_ITEM`)** | Intentionally blocked fail-closed in BOTH backend `schema_registry.py` and Apps Script `WebAppBridge.js` (`HTTP 409 PENDING_OWNER_MAPPING_BLOCKED`, zero writes). | Signed Owner canonical column dictionary for `AssetsMaintenance` and `ComplianceRecords`. |
| **OWN-02** | **Extended Unmapped Workbook Tabs (`PENDING_OWNER_MAPPING_TABS` / 164 uncatalogued workbook tabs)** | Blocked from auto-creation (`auto_create=False`) and unregistered direct mutation. | Authoritative workbook schema export and signed field dictionary reconciliation (`DB-003`). |
| **OWN-03** | **Blueprint v2.0 vs v2.1 Governance Reconciliation** | Enforced conservatively using the stricter fail-closed controls from v2.1. | Signed Owner confirmation retiring legacy Blueprint v2.0 ambiguities. |

---

## 3. Chartered Accountant (CA) & Financial Policy Blockers (Fail-Closed by Design)

| ID | Blocker | Current Behavior | Required CA / Owner Decision |
|---|---|---|---|
| **CA-01** | **Opening Balance Migration Withheld (`propose_opening_balances()`)** | Explicitly tagged `approval_status: "UNAPPROVED_PROPOSAL_DO_NOT_POST"` and `approved_for_posting: False` with warnings documenting placeholder ₹45.00/packet finished-goods cost and ₹0.00 liabilities assumption. | Signed CA/Owner opening balance trial sheet, approved finished-goods valuation method, and verified opening payables/GST/accruals. |
| **CA-02** | **GST / Tax / Overhead Allocation & Accounting Period Cutover Policy** | CA-gated policies remain locked behind `Settings` (`OWNER_ADMIN` only) and `SALES_CA_POLICY_CONFIG_JSON`; closed accounting periods block backdated journal postings. | Signed CA policy parameters (`gst_rate`, overhead absorption, opening accounting period boundaries) before live financial posting cutover. |
| **TEST-01** | **Stale Literal String Assertion in Pre-existing `scripts/test_mission51b1rf_persistence_and_fingerprint.ts` (Test 18)** | Test 18 fails 1 literal string check (`isOutcomeLocked`) because Mission 25 strengthened `PurchasingView.tsx` line 1017 to `isWriteDisabled` (`isOutcomeLocked \|\| isStorageWriteLocked`). Not weakened per test integrity rules. | Owner authorization to update Test 18's literal match to accept `isWriteDisabled` (strictly stronger guard). |
