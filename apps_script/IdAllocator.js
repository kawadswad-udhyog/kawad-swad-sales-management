/**
 * KAWAD SWAD ERP - AUTHORITATIVE CENTRAL ID ALLOCATOR
 * Wired to verified IdAllocations tab: [allocation_id, tab_name, allocated_id, nonce, created_at]
 * Enforces POL-002, REQ-101, Section 11.2 (LockService ownership + idempotency nonce + zero recycling)
 */

/**
 * Resolves the approved ID prefix for a table without inventing prefixes.
 * Accepts KS_CONFIG.ID_PREFIXES and (when explicitly authorized by bridge contract)
 * KS_BRIDGE_TABLE_ID_PREFIXES / explicitPrefix.
 *
 * @param {string} targetTabName
 * @param {{explicitPrefix?: string, allowBridgeTablePrefix?: boolean}=} opts
 * @return {string}
 */
function ksResolveApprovedIdPrefix_(targetTabName, opts) {
  const cleanTab = String(targetTabName || '').trim();
  if (!cleanTab) return '';
  const o = opts || {};
  if (o.allowBridgeTablePrefix === true && o.explicitPrefix && String(o.explicitPrefix).trim()) {
    return String(o.explicitPrefix).trim().toUpperCase();
  }
  if (typeof KS_CONFIG !== 'undefined' && KS_CONFIG.ID_PREFIXES && KS_CONFIG.ID_PREFIXES[cleanTab]) {
    return String(KS_CONFIG.ID_PREFIXES[cleanTab]).trim().toUpperCase();
  }
  if (o.allowBridgeTablePrefix === true && typeof KS_BRIDGE_TABLE_ID_PREFIXES !== 'undefined' && KS_BRIDGE_TABLE_ID_PREFIXES[cleanTab]) {
    return String(KS_BRIDGE_TABLE_ID_PREFIXES[cleanTab]).trim().toUpperCase();
  }
  return '';
}

/**
 * Internal caller-locked authoritative central ID allocator.
 * Caller MUST already hold `LockService.getScriptLock()` for the full enclosing transaction.
 * This helper NEVER acquires or releases `ScriptLock`.
 *
 * Guarantees:
 *  - Scans IdAllocations for idempotent replay by (tab_name, nonce) and prevents cross-tab nonce collision.
 *  - Scans IdAllocations AND (when present) target sheet PK column to prevent sequence recycling or collision.
 *  - Persists authoritative ALLOC-0000001 row into IdAllocations with read-back verification.
 *  - NEVER returns a nonce as a business ID.
 *
 * @param {string} targetTabName
 * @param {string} nonce
 * @param {{explicitPrefix?: string, allowBridgeTablePrefix?: boolean, idFieldHint?: string}=} opts
 * @return {{status: string, allocation_id: string, allocated_id: string, tab_name: string, nonce: string, already_recorded: boolean}}
 */
function ksAllocateIdLocked_(targetTabName, nonce, opts) {
  const cleanTab = String(targetTabName || '').trim();
  const prefix = ksResolveApprovedIdPrefix_(cleanTab, opts);
  if (!cleanTab || !prefix) {
    throw new Error('UNAPPROVED_ID_ALLOCATION_TABLE: Invalid or unapproved target table for ID allocation: ' + targetTabName);
  }
  const cleanNonce = String(nonce || '').trim();
  if (!cleanNonce) {
    throw new Error('MISSING_ALLOCATION_NONCE: Idempotency nonce is required for ID allocation.');
  }
  if (!LockService.getScriptLock().hasLock()) {
    throw new Error('LOCK_OWNERSHIP_VIOLATION: ksAllocateIdLocked_ requires caller-held ScriptLock.');
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error('SPREADSHEET_UNAVAILABLE: Active spreadsheet unavailable for ID allocation.');
  }
  const allocSheet = ss.getSheetByName(KS_CONFIG.TABS.ID_ALLOCATIONS);
  if (!allocSheet) {
    throw new Error('ID_ALLOCATIONS_TAB_MISSING: IdAllocations worksheet does not exist.');
  }
  const { headerMap } = ksGetHeaderMap_(allocSheet, KS_CONFIG.REQUIRED_HEADERS.IdAllocations);

  const lastRow = allocSheet.getLastRow();
  const tz = (typeof KS_CONFIG !== 'undefined' && KS_CONFIG.TIMEZONE) || 'Asia/Kolkata';
  const dateStamp = Utilities.formatDate(new Date(), tz, 'yyyyMMdd');
  const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const targetSeqRe = new RegExp('^' + escapedPrefix + '-(?:\\d{8}-)?(\\d{1,9})$');

  let maxAllocSeq = 0;
  let maxTargetSeq = 0;

  if (lastRow >= 2) {
    const data = allocSheet.getRange(2, 1, lastRow - 1, allocSheet.getLastColumn()).getValues();
    const idxAllocId = headerMap['allocation_id'] - 1;
    const idxTab = headerMap['tab_name'] - 1;
    const idxAllocatedId = headerMap['allocated_id'] - 1;
    const idxNonce = headerMap['nonce'] - 1;

    for (let i = 0; i < data.length; i++) {
      const rowNonce = String(data[i][idxNonce] || '').trim();
      const rowTab = String(data[i][idxTab] || '').trim();
      const rowAllocatedId = String(data[i][idxAllocatedId] || '').trim();

      // Idempotency check: return existing ID if this exact (tab_name + nonce) already succeeded
      if (rowNonce === cleanNonce && rowTab === cleanTab) {
        if (!rowAllocatedId || rowAllocatedId === cleanNonce) {
          throw new Error(
            'CORRUPT_ID_ALLOCATION_ROW: Existing IdAllocations row for nonce "' + cleanNonce + '" has empty or nonce-equivalent allocated_id.'
          );
        }
        return {
          status: 'EXISTING_IDEMPOTENT',
          allocation_id: String(data[i][idxAllocId]),
          allocated_id: rowAllocatedId,
          tab_name: cleanTab,
          nonce: cleanNonce,
          already_recorded: true
        };
      }

      // Track highest monotonic sequence numbers so IDs are never recycled (POL-002)
      // Match 1-9 digit ALLOC-* sequences so any legacy 13-digit epoch timestamp cannot corrupt numbering
      const allocMatch = String(data[i][idxAllocId] || '').trim().match(/^ALLOC-(\d{1,9})$/);
      if (allocMatch) maxAllocSeq = Math.max(maxAllocSeq, parseInt(allocMatch[1], 10));

      if (rowTab === cleanTab || rowAllocatedId.indexOf(prefix + '-') === 0) {
        const targetMatch = rowAllocatedId.match(targetSeqRe);
        if (targetMatch) {
          maxTargetSeq = Math.max(maxTargetSeq, parseInt(targetMatch[1], 10));
        } else if (rowTab === cleanTab) {
          const fallbackMatch = rowAllocatedId.match(/(\d{1,9})$/);
          if (fallbackMatch) maxTargetSeq = Math.max(maxTargetSeq, parseInt(fallbackMatch[1], 10));
        }
      }
    }
  }

  // Also scan existing target sheet PK column (when sheet exists) so pre-existing records are never collided with
  const targetSheet = ss.getSheetByName(cleanTab);
  if (targetSheet && targetSheet.getLastRow() >= 2 && targetSheet.getLastColumn() >= 1) {
    const shHeaders = targetSheet.getRange(1, 1, 1, targetSheet.getLastColumn()).getValues()[0].map(function (h) {
      return String(h || '').trim();
    });
    const pkHint = (opts && opts.idFieldHint) ||
      (typeof KS_BRIDGE_TABLE_PK_FIELDS !== 'undefined' && KS_BRIDGE_TABLE_PK_FIELDS[cleanTab]) ||
      '';
    let pkIdx = pkHint ? shHeaders.indexOf(pkHint) : -1;
    if (pkIdx === -1) {
      pkIdx = shHeaders.findIndex(function (h) { return h === 'record_id' || h.slice(-3) === '_id'; });
    }
    if (pkIdx !== -1) {
      const colVals = targetSheet.getRange(2, pkIdx + 1, targetSheet.getLastRow() - 1, 1).getValues();
      for (let j = 0; j < colVals.length; j++) {
        const val = String(colVals[j][0] || '').trim();
        const m = val.match(targetSeqRe);
        if (m) {
          maxTargetSeq = Math.max(maxTargetSeq, parseInt(m[1], 10));
        }
      }
    }
  }

  const nextAllocId = 'ALLOC-' + String(maxAllocSeq + 1).padStart(7, '0');
  const nextTargetId = prefix + '-' + dateStamp + '-' + String(maxTargetSeq + 1).padStart(5, '0');
  if (nextTargetId === cleanNonce) {
    throw new Error('ALLOCATOR_INVARIANT_VIOLATION: Allocated business ID cannot equal idempotency nonce.');
  }
  const nowIso = ksNowIso_();

  const allocRecord = {
    allocation_id: nextAllocId,
    tab_name: cleanTab,
    allocated_id: nextTargetId,
    nonce: cleanNonce,
    created_at: nowIso
  };

  ksAppendAndVerifyRow_(
    ss,
    KS_CONFIG.TABS.ID_ALLOCATIONS,
    allocRecord,
    'allocation_id',
    KS_CONFIG.REQUIRED_HEADERS.IdAllocations
  );

  return {
    status: 'NEW_ALLOCATED',
    allocation_id: nextAllocId,
    allocated_id: nextTargetId,
    tab_name: cleanTab,
    nonce: cleanNonce,
    already_recorded: true
  };
}

/**
 * Backward-compatible public ID allocator (`IdAllocator.js`).
 * - Standalone 2-arg callers `ksAllocateId(tab, nonce)`: acquires & releases ScriptLock safely.
 * - Caller-locked callers `ksAllocateId(tab, nonce, { callerHoldsLock: true })`: delegates to
 *   `ksAllocateIdLocked_` WITHOUT acquiring or releasing ScriptLock (fails closed if lock not held).
 *
 * @param {string} targetTabName
 * @param {string} nonce
 * @param {{callerHoldsLock?: boolean, explicitPrefix?: string, allowBridgeTablePrefix?: boolean, idFieldHint?: string}=} opts
 * @return {{status: string, allocation_id: string, allocated_id: string, tab_name: string, nonce: string, already_recorded: boolean}}
 */
function ksAllocateId(targetTabName, nonce, opts) {
  const cleanTab = String(targetTabName || '').trim();
  const prefix = ksResolveApprovedIdPrefix_(cleanTab, opts);
  if (!cleanTab || !prefix) {
    throw new Error('UNAPPROVED_ID_ALLOCATION_TABLE: Invalid or unapproved target table for ID allocation: ' + targetTabName);
  }
  if (!nonce || String(nonce).trim() === '') {
    throw new Error('MISSING_ALLOCATION_NONCE: Idempotency nonce is required for ID allocation.');
  }

  const callerHoldsLock = Boolean(opts && opts.callerHoldsLock === true);
  if (callerHoldsLock) {
    return ksAllocateIdLocked_(cleanTab, nonce, opts);
  }

  const lock = LockService.getScriptLock();
  if (lock.hasLock()) {
    throw new Error(
      'LOCK_OWNERSHIP_VIOLATION: ScriptLock is already held by caller; pass { callerHoldsLock: true } to ksAllocateId to prevent premature lock release.'
    );
  }
  try {
    lock.waitLock(KS_CONFIG.LOCK_TIMEOUT_MS);
  } catch (lockErr) {
    throw new Error('LOCK_ACQUISITION_TIMEOUT: Could not acquire ScriptLock for ID allocation: ' + (lockErr && lockErr.message ? lockErr.message : String(lockErr)));
  }
  if (!lock.hasLock()) {
    throw new Error('LOCK_ACQUISITION_TIMEOUT: ScriptLock was not acquired for ID allocation.');
  }

  try {
    return ksAllocateIdLocked_(cleanTab, nonce, opts);
  } finally {
    if (lock.hasLock()) {
      lock.releaseLock();
    }
  }
}
