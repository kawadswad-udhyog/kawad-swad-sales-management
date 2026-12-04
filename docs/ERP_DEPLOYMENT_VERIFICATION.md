# Kawad Swad ERP — Deployment Verification, Provenance & Rollback Runbook

**Verification Date (UTC):** 2026-12-03  
**Production Deployment Status:** **NOT DEPLOYED FROM THIS CONTAINER** (Code verified locally + in real Apps Script Node VM; live Render & Google Apps Script deployments have NOT yet been updated because this container has no `.git` metadata, no `clasp` credentials, and no Render deployment access).

---

## 1. Live Production Read-Only Baseline Probe (Zero Mutations Executed)

Executed strictly read-only HTTP `GET` checks against the currently live Render endpoints on 2026-12-03:

| Service | Endpoint | HTTP Status | Verified Response Summary |
|---|---|---|---|
| Backend (`kawad-swad-sales-dev`) | `GET https://kawad-swad-sales-dev.onrender.com/health` | `200 OK` | `status=ok`, `google_sheets_connected=true`, `persistent_writes_enabled=true`, `storage_init_status=connected`, `apps_script_bridge_configured=true` |
| Backend (`kawad-swad-sales-dev`) | `GET https://kawad-swad-sales-dev.onrender.com/api/health` | `200 OK` | Identical healthy status flags |
| Backend (`kawad-swad-sales-dev`) | `GET https://kawad-swad-sales-dev.onrender.com/api/auth/me` (unauthenticated) | `401 Unauthorized` | `{"detail":"Missing Authorization header"}` (fail-closed) |
| Frontend (`kawad-swad-sales-frontend`) | `GET https://kawad-swad-sales-frontend.onrender.com/` | `200 OK` | Static SPA served cleanly |

> **Important:** Zero live Google Sheets rows, zero `IdAllocations` rows, zero `AuditLog` rows, and zero Owner bootstrap/recovery states were modified. No secrets, spreadsheet IDs, HMAC keys, JWTs, or service-account credentials are logged or exposed.

---

## 2. Verified Configuration Files

- **`apps_script/appsscript.json`**: `timeZone: "Asia/Kolkata"`, `runtimeVersion: "V8"`, `webapp.executeAs: "USER_DEPLOYING"`, `webapp.access: "ANYONE_ANONYMOUS"`.
- **`render.yaml`**: Single-instance backend (`WEB_CONCURRENCY=1`, `SALES_INSTANCE_COUNT=1`), persistent 1GB SQLite WAL coordinator disk (`/var/data/kawad_swad`), `SALES_TOKEN_HOURS="2"`, `SALES_APPS_SCRIPT_ENABLED="true"`, frontend rewrite rules `/api/*`, `/health`, `/auth/*` -> `https://kawad-swad-sales-dev.onrender.com`.

---

## 3. Source Artifact SHA-256 Checksums (Workspace Verification Set)

| File | SHA-256 |
|---|---|
| `apps_script/BridgeDomainHandlers.js` | `539e08aed9fd37cb46c7b2281da4b2de63fef35b34e568587b7afcd81f4ba38b` |
| `apps_script/WebAppBridge.js` | `c8772ee64c575182ffecfeea74c84bde30d1633b01445f0c8b3d0dbe2a242fad` |
| `apps_script/appsscript.json` | `468928af3d7ab2b62309df74de96ec5f1a25773d0798896e31583e05e39e1b32` |
| `backend/app/routers/v2_erp.py` | `2063b3324b21160b8a5ce216cacfe39c384bca38934afc946544a463f267ea9a` |
| `backend/app/accounting/reconciliation.py` | `ffcd0b4b35d474028ac19672578a67d03ae1ab29c55c9c5f0682bb3669d7f276` |
| `backend/app/routers/sales.py` | `cd54f906bb9850b03ee839258224d0f7b8e2ef4fe759e7126eef0002b45b9902` |
| `src/context/StoreContext.tsx` | `94024e0471ca1b2fb5f9122ab6f158109a7b1e74ed2887867b53e1fc03a11ff9` |
| `src/views/AuditView.tsx` | `7a1c3b49e490dffc34e056121c13df93dfbcf9cc48c50cfe5ebb9304e63179bb` |
| `backend/tests/test_apps_script_128_actions_vm.mjs` | `347b1721af92f5f105c28925d88c43b7663670cfbeb02a110b1aecfa569c7d22` |
| `scripts/test_final_frontend_contracts.ts` | `0120236c7809cc9adb5620f1ec92e1ad0a46e4d622c69ad7c907f4ce8f1aecc0` |
| `render.yaml` | `36ee72961baf44aea03ca115c61924791b46e08e87a37543dc45e6ebfbdc3148` |

---

## 4. Controlled Production Promotion Sequence (Owner / Release Operator Runbook)

Execute in this exact order — **never** deploy FastAPI/Frontend changes that expect `BridgeDomainHandlers.js` before deploying Apps Script:

1. **Pre-Cutover Backup (Mandatory):**
   - Take a full dated copy of the production Google Sheets workbook (`File -> Make a copy`) and record its Drive ID in `BackupRegister`.
   - Record the current active Google Apps Script Web App deployment version number and current Render backend/frontend commit SHAs.
2. **Deploy Google Apps Script First:**
   - Upload `apps_script/BridgeDomainHandlers.js` (new file) and updated `apps_script/WebAppBridge.js` to the bound Apps Script project (do NOT modify `LiveCutoverGate.js` or `SALES_APPS_SCRIPT_SHARED_SECRET`).
   - Verify `appsscript.json` matches `executeAs: USER_DEPLOYING` and `access: ANYONE_ANONYMOUS`.
   - Create a new versioned Web App deployment (or update the active deployment to the new version) and verify `GET <SALES_APPS_SCRIPT_WEBAPP_URL>` returns `ok: true`, `bridge_ready: true`, `domain_handlers_loaded: true`, `registered_action_count: 128`.
3. **Run Full Backend Python Tests in CI / Staging:**
   - Install `backend/requirements.txt` and run `SALES_TESTING=1 SALES_ENV=development PYTHONPATH=backend python3 -m unittest discover -s backend/tests -p "test_*.py" -v`.
4. **Synchronize to GitHub `main` & Monitor Render Deploy:**
   - Push verified changes to `kawadswad-udhyog/kawad-swad-sales-management` (`main`).
   - Confirm both `kawad-swad-sales-dev` and `kawad-swad-sales-frontend` deploy cleanly on Render.
   - Verify `/health`, `/api/health`, Owner login, authenticated `/api/v2/meta/capabilities`, and zero console errors.

---

## 5. Rollback Procedure
- **Apps Script Rollback:** In Google Apps Script (`Deploy -> Manage deployments`), repoint the active Web App deployment back to the previous recorded version number (instantaneous, zero workbook mutation).
- **Render Backend & Frontend Rollback:** Trigger Render "Rollback to previous deploy" on both `kawad-swad-sales-dev` and `kawad-swad-sales-frontend` (or revert the GitHub `main` commit).
- **Workbook Recovery:** Never run destructive purge/reset functions on live data; restore from the pre-cutover dated workbook backup only under explicit Owner authorization.
