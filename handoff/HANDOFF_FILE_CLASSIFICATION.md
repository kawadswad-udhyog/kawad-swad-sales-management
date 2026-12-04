# Kawad Swad ERP — Source Handoff Package Classification

**Generated:** 2026-12-03  
**Workspace Source:** `/app/applet`  
**Archive:** `handoff/kawad-swad-erp-source-handoff-2026-12-03.zip`  
**Archive Size:** `4,675,537` bytes  
**Archive SHA-256:** `93fdc36dee9511c2d6726cd9e1a0354b7b24b7cd5600264746d6804556f19daa`  
**Per-File SHA-256 Manifest:** `handoff/kawad-swad-erp-source-handoff-2026-12-03.sha256` (`482` entries)  
**Archive SHA-256 File:** `handoff/kawad-swad-erp-source-handoff-2026-12-03.zip.sha256`

---

## Verification Status

| Check | Result |
|---|---|
| ZIP CRC integrity (`zipfile.testzip()`) | PASS (`0` corrupt members across `482` files) |
| Manifest parity (`ZIP members` vs `.sha256` manifest) | PASS (`482 / 482` exact 1:1 SHA-256 match) |
| Disk parity (`ZIP members` vs workspace source) | PASS (`482 / 482` byte-for-byte match) |
| Archive checksum (`zip` vs `.zip.sha256`) | PASS (`93fdc36dee9511c2d6726cd9e1a0354b7b24b7cd5600264746d6804556f19daa`) |
| Excluded/forbidden files (`node_modules`, `.env`, credentials, tokens, secrets, build caches) | PASS (`0` forbidden entries, `0` secret-pattern matches) |
| Live deployments / commits / pushes | NONE performed (read-only local packaging only) |

---

## 1. Newly Created Files (10)

| # | Path | SHA-256 |
|---:|---|---|
| 1 | `apps_script/BridgeDomainHandlers.js` | `539e08aed9fd37cb46c7b2281da4b2de63fef35b34e568587b7afcd81f4ba38b` |
| 2 | `backend/tests/test_apps_script_128_actions_vm.mjs` | `347b1721af92f5f105c28925d88c43b7663670cfbeb02a110b1aecfa569c7d22` |
| 3 | `scripts/test_final_frontend_contracts.ts` | `0120236c7809cc9adb5620f1ec92e1ad0a46e4d622c69ad7c907f4ce8f1aecc0` |
| 4 | `docs/ERP_ACTION_CONTRACT_REGISTER.csv` | `965fe551c12bc67b81b34285c92e24d0590aab47f04b2d34f0e93e923cda3e78` |
| 5 | `docs/ERP_SCHEMA_RECONCILIATION.csv` | `29caa597ee782808280987539fdeb6a09566470d3bfe88369afc610da4cdcf95` |
| 6 | `docs/PHASE16_128_ACTION_MATRIX_FINAL.csv` | `7013364d6a6c211c2a6b2cf2fe64cadd3af74f8a4e6253cbb29cc462179df94c` |
| 7 | `docs/ERP_IMPLEMENTATION_CHANGELOG.md` | `34d24a674ef6d4c06b7fcf3511bdb5de5f8a637977dcdde673a59c41ea5abeeb` |
| 8 | `docs/ERP_TEST_EVIDENCE.md` | `9209f98b32c4e3b3b0ea7795475180314f54a6ef697474f275d6c2707555fc6e` |
| 9 | `docs/ERP_KNOWN_BLOCKERS.md` | `6b7f6e0af615a7f3a10d55ef7556d447165ff60c081ba842168c5dff35aea277` |
| 10 | `docs/ERP_DEPLOYMENT_VERIFICATION.md` | `7fe4b7c27ffdcf82b76453e429a0f1a6ec003924a907108c40f4e0a28fe77e2a` |

---

## 2. Modified Files (7)

| # | Path | SHA-256 |
|---:|---|---|
| 1 | `apps_script/WebAppBridge.js` | `c8772ee64c575182ffecfeea74c84bde30d1633b01445f0c8b3d0dbe2a242fad` |
| 2 | `backend/app/routers/v2_erp.py` | `2063b3324b21160b8a5ce216cacfe39c384bca38934afc946544a463f267ea9a` |
| 3 | `backend/app/accounting/reconciliation.py` | `ffcd0b4b35d474028ac19672578a67d03ae1ab29c55c9c5f0682bb3669d7f276` |
| 4 | `backend/app/routers/sales.py` | `cd54f906bb9850b03ee839258224d0f7b8e2ef4fe759e7126eef0002b45b9902` |
| 5 | `src/context/StoreContext.tsx` | `94024e0471ca1b2fb5f9122ab6f158109a7b1e74ed2887867b53e1fc03a11ff9` |
| 6 | `src/views/AuditView.tsx` | `7a1c3b49e490dffc34e056121c13df93dfbcf9cc48c50cfe5ebb9304e63179bb` |
| 7 | `README.md` | `27226415800152570bb95e9cfb1d1d2030fd57550f7c46cc962c1848a7bfcf3c` |

---

## 3. Intentionally Unchanged Files (465 included in archive)

All remaining `465` source, test, configuration, and documentation files in the archive are preserved verbatim from the workspace baseline. Key intentionally unchanged components include:

### Apps Script Core & Preserved Cutover Gate
- `apps_script/LiveCutoverGate.js` (preserved untouched from separate cutover baseline session; 28/28 VM tests passing)
- `apps_script/BootstrapOwnerHandler.js`
- `apps_script/WebAppBridge_BootstrapIntegration.js`
- `apps_script/Config.js`
- `apps_script/SafeWriter.js`
- `apps_script/IdAllocator.js`
- `apps_script/AuditAndExceptions.js`
- `apps_script/SchemaRegistry.js`
- `apps_script/AccountingEngine.js`, `apps_script/InventoryEngine.js`, `apps_script/ProductionAndPackagingEngine.js`, `apps_script/SalesEngine.js`, `apps_script/WorkforceEngine.js`, `apps_script/ReportsAndClosingEngine.js`, `apps_script/AuthAndMenu.js`, `apps_script/Code.js`
- `apps_script/appsscript.json`

### Existing Apps Script VM & Backend/Frontend Test Suites
- `backend/tests/test_apps_script_live_cutover_baseline_vm.mjs` (preserved untouched from separate session)
- `backend/tests/test_apps_script_bootstrap_vm.mjs`
- `backend/tests/test_apps_script_bridge_diagnostic_vm.mjs`
- `scripts/test_mission51b1rf_persistence_and_fingerprint.ts` (preserved unweakened per policy)
- All other `backend/tests/*` and `scripts/*` suites

### Backend Core & Security Modules
- `backend/app/action_registry.py`
- `backend/app/apps_script_bridge.py`
- `backend/app/schema_registry.py`
- `backend/app/auth.py`
- `backend/app/config.py`
- `backend/app/sheets.py`
- `backend/app/main.py`
- All unchanged routers/services under `backend/app/`

### Frontend, Build & Deployment Configuration
- `src/App.tsx`, `src/main.tsx`, `src/api/*`, `src/components/*`, `src/types/*`, and all other views under `src/views/` (except `src/views/AuditView.tsx`)
- `render.yaml`, `.env.example`, `.gitignore`, `.github/workflows/phase-4-2a-security.yml`
- `package.json`, `package-lock.json`, `tsconfig.json`, `tsconfig.node.json`, `vite.config.ts`, `index.html`, `requirements.txt`, `backend/requirements.txt`

*(Every single one of the `482` packaged files and its exact SHA-256 digest is enumerated in `handoff/kawad-swad-erp-source-handoff-2026-12-03.sha256`.)*

---

## 4. Excluded Files & Directories (Not Packaged)

- Dependencies & build/cache outputs: `node_modules/`, `dist/`, `__pycache__/`, `*.pyc`, `*.pyo`, `.vite/`, `bun.lock`
- Secrets, environment & local database files: `.env*` (except `.env.example`), `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.db`, `*.sqlite*`, `credentials.json`, `service_account.json`, `client_secret.json`, `token.json`
- Platform & packaging artifacts: `.aistudio/`, `public/assets/aistudio/`, `metadata.json`, `.git/`, `*.bundle`, `*.patch`, `handoff/`

---

## 5. Independent Verification Commands (For Recipient)

```bash
# 1. Verify the ZIP archive checksum (run inside handoff/)
(cd handoff && sha256sum -c kawad-swad-erp-source-handoff-2026-12-03.zip.sha256)

# 2. Extract into an empty directory and verify every packaged file
mkdir -p kawad-swad-erp-extracted
unzip -q handoff/kawad-swad-erp-source-handoff-2026-12-03.zip -d kawad-swad-erp-extracted
(cd kawad-swad-erp-extracted && sha256sum -c ../handoff/kawad-swad-erp-source-handoff-2026-12-03.sha256)
```
