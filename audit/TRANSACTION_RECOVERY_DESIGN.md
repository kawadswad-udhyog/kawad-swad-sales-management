# Kawad Swad ERP — Transaction Lifecycle & Partial-Write Recovery Design

**Governance Rule:** Google Sheets has no native multi-sheet ACID rollback. Destructive row deletion is strictly forbidden (`POL-003` / append-only audit governance). No new unapproved recovery tabs were created; durable quarantine uses ONLY the existing approved `ExceptionRegister` tab.

---

## 1. Standardized Transaction Result Contract

All governed writes (`WebAppBridge.js` `doPost` and all 5 Blueprint v2.0 standalone engines via `ksExecuteGovernedTx_`) emit the following canonical result contract (alongside backward-compatible legacy fields):

```json
{
  "success": true,
  "status": "CONFIRMED | REJECTED | RECOVERY_REQUIRED",
  "action": "POST_JOURNAL_VOUCHER",
  "primary_record_id": "JV-20261204-00001",
  "allocated_id": "JV-20261204-00001",
  "primary_table": "JournalHeaders",
  "target_tab": "JournalHeaders",
  "allocated_records": [
    { "table": "JournalHeaders", "record_id": "JV-20261204-00001", "id_field": "journal_id", "parent_table": "", "parent_record_id": "", "allocation_id": "ALLOC-0000001", "role": "PRIMARY" },
    { "table": "JournalLines", "record_id": "JL-20261204-00001", "id_field": "line_id", "parent_table": "JournalHeaders", "parent_record_id": "JV-20261204-00001", "allocation_id": "ALLOC-0000002", "role": "CHILD" }
  ],
  "nonce": "NONCE-...",
  "correlation_id": "CORR-...",
  "record": {},
  "verified_records": [],
  "verification_status": "VERIFIED | NOT_VERIFIED | FAILED",
  "recovery_status": "NONE | RECOVERY_REQUIRED",
  "recovery_exception_id": "",
  "error_code": null,
  "message": "..."
}
```

### Status Semantics

| Status | HTTP Status (Bridge) | Meaning | Sheet Mutations Allowed | `AuditLog` `CONFIRMED` Emitted? | `ExceptionRegister` Quarantine Row? |
|---|---|---|---|---|---|
| **`CONFIRMED`** | `200` | All mutations completed, flushed, read-back verified (PK + mandatory fields + parent FKs), `IdAllocations` recorded, and `AuditLog` written. | All expected parent + child rows verified | **YES** (exact 1 bridge/engine audit row) | **NO** |
| **`REJECTED`** | `400 / 401 / 403 / 409 / 422 / 503` | Failed BEFORE first business write (`writeStarted === false`): auth/HMAC, RBAC, allowlist, missing handler, schema/header check, FK/COA/period/balance/over-allocation validation, or replay hash conflict. | **ZERO** business rows, **ZERO** new `IdAllocations` rows | **NO** | **NO** (avoids polluting `ExceptionRegister` with clean pre-write rejections) |
| **`RECOVERY_REQUIRED`** | `409` | Failed AFTER first business mutation began (`writeStarted === true`): child-row write failure, post-write read-back mismatch, `IdAllocations` conflict, `AuditLog` failure, or flush error. | Written rows **PRESERVED NON-DESTRUCTIVELY** | **NEVER** | **YES** (`status: 'OPEN'`, `severity: 'CRITICAL'`, `assigned_owner: 'OWNER_ADMIN'`) |

---

## 2. Validate-Before-First-Write Phase Order

Every multi-row and single-row transaction executes strictly in this order:
1. Acquire/verify `ScriptLock` ownership (never release caller-held lock).
2. Authenticate actor / verify HMAC-SHA256 + `±300s` timestamp + RBAC.
3. Check `ExceptionRegister` (`ksFindOpenRecoveryQuarantineLocked_`) for any `OPEN` `RECOVERY_REQUIRED` quarantine bound to `nonce` -> if found, immediately return `RECOVERY_REQUIRED` (`TRANSACTION_QUARANTINED_RECOVERY_REQUIRED`, HTTP `409`) with **zero writes**.
4. Check `IdAllocations` + `AuditLog` for completed idempotent replay (verifying action, actor, and `payload_hash` match; rejecting mutations with HTTP `409`).
5. Validate ALL target tabs exist and Row-1 headers contain no blank or duplicate headers and include all mandatory fields.
6. Validate complete payload: positive amounts, integer-paise balance (`debits === credits`), non-empty active `ChartOfAccounts` codes on every line, open `FinancialPeriods` / `AccountingPeriods`, parent foreign keys, `allocated_amount <= amount_received`, and `DUPLICATE_PRIMARY_KEY_OVERWRITE_FORBIDDEN` for create-only actions.
7. Only NOW allocate IDs via `ksAllocateIdLocked_` and set `txState.writeStarted = true` immediately prior to the first sheet mutation.
8. Perform writes with `SpreadsheetApp.flush()` and full field-by-field + PK + parent-FK read-back verification (`SafeWriter.js` / `BridgeDomainHandlers.js` / `WebAppBridge.js`).
9. Record `IdAllocations` (deduplicated) and mandatory `AuditLog`, flush, and return `CONFIRMED` (`verification_status: 'VERIFIED'`).

---

## 3. Durable Quarantine & Blind-Retry Prevention

When any error occurs while `writeStarted === true`:
1. Previously written rows are **NEVER deleted or overwritten**.
2. `ksLogExceptionLocked_` appends a `CRITICAL` `OPEN` row to `ExceptionRegister` containing:
   - `source_function`, `tab_name`, `reference_id` (`primary_record_id || nonce`)
   - Structured `payload_json` with `recovery_status: "RECOVERY_REQUIRED"`, `owner_reconciliation_required: true`, `action`, `nonce`, `correlation_id`, `primary_table`, `primary_record_id`, `failed_step`, `allocated_records`, and `written_records` (table, row, record_id).
3. **Zero `CONFIRMED` `AuditLog` rows** are emitted.
4. Any subsequent retry using the same `nonce` hits `ksFindOpenRecoveryQuarantineLocked_` BEFORE `ksFindByNonce_` and BEFORE any write, returning `RECOVERY_REQUIRED` (`error_code: 'TRANSACTION_QUARANTINED_RECOVERY_REQUIRED'`, `recovery_exception_id: '<EXC-...>'`), completely blocking duplicate parent/child record creation.
5. FastAPI (`backend/app/apps_script_bridge.py`) also fails closed if Apps Script ever returns `CONFIRMED` with `verification_status != "VERIFIED"`, `allocated_id == nonce`, or mismatched `primary_record_id`.

---

## 4. Owner Manual Reconciliation Procedure

To clear a quarantined transaction (`EXC-YYYYMMDD-NNNNN`):
1. Open `ExceptionRegister` and locate the `OPEN` `CRITICAL` row matching `recovery_exception_id` and `nonce`.
2. Inspect `payload_json` -> `allocated_records`, `written_records`, and `failed_step`.
3. Inspect each referenced sheet row (`table` + `row` + `record_id`) and confirm which parent/child rows exist physically in Google Sheets.
4. Choose the governed remediation:
   - **Option A (Complete via compensating/approved entry):** Record the missing child rows or post an Owner-approved reversing/adjusting journal entry (never deleting financial rows).
   - **Option B (Void non-financial draft):** Mark the incomplete parent record's `status` to `VOIDED_RECOVERY` via an audited Owner action and issue a fresh transaction with a **new** `nonce`.
5. Update the `ExceptionRegister` row's `status` from `OPEN` to `RESOLVED`, fill `resolution_notes`, `resolved_by`, and `resolved_at`.
6. Once `ExceptionRegister.status` is no longer `OPEN`, the quarantine gate clears.
