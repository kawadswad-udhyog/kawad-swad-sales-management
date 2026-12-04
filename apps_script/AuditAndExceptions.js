/**
 * KAWAD SWAD ERP - AUDIT LOGGER, EXCEPTION REGISTER & TRANSACTION RECOVERY COORDINATOR
 * Aligned to verified AuditLog (12 cols) and ExceptionRegister (14 cols)
 * Enforces REQ-103, REQ-108, REQ-109, Section 11.5
 */

/**
 * Safely initializes ONLY missing governance tabs (AuditLog, ExceptionRegister)
 * in a disposable copy without touching existing data tabs (POL-018).
 */
function ksInitGovernanceTabs() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const governanceTabs = ['AuditLog', 'ExceptionRegister'];
  const created = [];

  governanceTabs.forEach(function (tabName) {
    let sheet = ss.getSheetByName(tabName);
    if (!sheet) {
      sheet = ss.insertSheet(tabName);
      const headers = KS_CONFIG.REQUIRED_HEADERS[tabName];
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      sheet.setFrozenRows(1);
      created.push(tabName);
    }
  });

  return { initialized: created, timestamp: ksNowIso_() };
}

/**
 * Resolves the active Google user's email to a user_id in the Users tab if present,
 * otherwise records their email safely without exposing PII/secrets (POL-012).
 */
function ksResolveActorId_() {
  const email = ksGetActorEmail_();
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const userSheet = ss.getSheetByName(KS_CONFIG.TABS.USERS);
    if (!userSheet || userSheet.getLastRow() < 2) return email;

    const { headerMap } = ksGetHeaderMap_(userSheet, ['user_id']);
    const emailCol = headerMap['email'] || headerMap['work_email'] || headerMap['login_email'];
    if (!emailCol) return email;

    const data = userSheet.getRange(2, 1, userSheet.getLastRow() - 1, userSheet.getLastColumn()).getValues();
    for (let i = 0; i < data.length; i++) {
      if (String(data[i][emailCol - 1] || '').trim().toLowerCase() === email.toLowerCase()) {
        return String(data[i][headerMap['user_id'] - 1]);
      }
    }
  } catch (e) {
    // Fallback to email if Users lookup is not yet populated
  }
  return email;
}

/**
 * Appends an immutable field/record audit entry aligned to the 12-column AuditLog schema.
 * Respects callerHoldsLock so it NEVER acquires or releases a caller-owned ScriptLock.
 */
function ksLogAudit_(action, entityType, entityId, opts) {
  const o = opts || {};
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss || !ss.getSheetByName(KS_CONFIG.TABS.AUDIT_LOG)) return null;

    const useCallerLock = Boolean(o.callerHoldsLock) || Boolean(LockService.getScriptLock().hasLock());
    const alloc = ksAllocateId(
      KS_CONFIG.TABS.AUDIT_LOG,
      o.audit_nonce || ('AUD_' + Utilities.getUuid()),
      { callerHoldsLock: useCallerLock }
    );
    const auditRecord = {
      audit_id: alloc.allocated_id,
      event_datetime: ksNowIso_(),
      actor_user_id: o.actor_user_id || ksResolveActorId_(),
      action: action,
      entity_type: entityType,
      entity_id: entityId || '',
      field_changed: o.field_changed || '*',
      old_value: o.old_value !== undefined ? String(o.old_value) : '',
      new_value: o.new_value !== undefined ? String(o.new_value) : '',
      reason: o.reason || '',
      approved_by_user_id: o.approved_by_user_id || '',
      related_record_id: o.related_record_id || ''
    };

    const writeRes = ksAppendAndVerifyRow_(
      ss,
      KS_CONFIG.TABS.AUDIT_LOG,
      auditRecord,
      'audit_id',
      ['audit_id', 'event_datetime', 'actor_user_id', 'action', 'entity_type']
    );
    return { audit_id: alloc.allocated_id, row: writeRes.row, record: writeRes.record };
  } catch (e) {
    console.error('CRITICAL AUDIT FAILURE: ' + e.message);
    return null;
  }
}

/**
 * Records a failed write, validation breach, or reconciliation mismatch (REQ-109).
 * Respects opts.callerHoldsLock (and never releases a lock already held by caller).
 */
function ksLogException_(severity, sourceFunction, tabName, referenceId, errorMessage, payloadObj, opts) {
  const o = opts || {};
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss || !ss.getSheetByName(KS_CONFIG.TABS.EXCEPTION_REGISTER)) return null;

    const useCallerLock = Boolean(o.callerHoldsLock) || Boolean(LockService.getScriptLock().hasLock());
    if (useCallerLock) {
      return ksLogExceptionLocked_(severity, sourceFunction, tabName, referenceId, errorMessage, payloadObj);
    }

    const alloc = ksAllocateId(KS_CONFIG.TABS.EXCEPTION_REGISTER, 'EXC_' + Utilities.getUuid());
    const excRecord = {
      exception_id: alloc.allocated_id,
      created_at: ksNowIso_(),
      severity: severity || 'HIGH',
      source_function: sourceFunction,
      tab_name: tabName || '',
      reference_id: referenceId || '',
      error_message: String(errorMessage),
      payload_json: JSON.stringify(payloadObj || {}),
      assigned_owner: 'OWNER_ADMIN',
      due_date: '',
      status: 'OPEN',
      resolution_notes: '',
      resolved_by: '',
      resolved_at: ''
    };

    const writeRes = ksAppendAndVerifyRow_(
      ss,
      KS_CONFIG.TABS.EXCEPTION_REGISTER,
      excRecord,
      'exception_id',
      ['exception_id', 'created_at', 'severity', 'source_function', 'error_message', 'status']
    );
    return { exception_id: alloc.allocated_id, row: writeRes.row, record: writeRes.record };
  } catch (e) {
    console.error('CRITICAL EXCEPTION LOGGING FAILURE: ' + e.message);
    return null;
  }
}

/**
 * Phase G Disposable-Copy Verification Test:
 * Tests schema headers, ID allocation, idempotency retry safety, and AuditLog write.
 */
function ksRunPhaseGCoreTest() {
  ksInitGovernanceTabs();
  const testNonce = 'TEST_NONCE_001';
  const firstCall = ksAllocateId('Customers', testNonce);
  const retryCall = ksAllocateId('Customers', testNonce);

  if (firstCall.allocated_id !== retryCall.allocated_id || retryCall.status !== 'EXISTING_IDEMPOTENT') {
    throw new Error('Idempotency test failed!');
  }

  ksLogAudit_('ID_ALLOC_TEST', 'IdAllocations', firstCall.allocated_id, {
    field_changed: 'allocated_id',
    new_value: firstCall.allocated_id,
    reason: 'Phase G Core Verification Test (nonce=' + testNonce + ')',
    related_record_id: firstCall.allocation_id
  });

  Logger.log('Phase G Core Test Passed: ' + JSON.stringify(retryCall));
}

/**
 * Read-only inventory of all existing tabs and column/row counts (Phase B).
 */
function ksListAllExistingTabs() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const summary = ss.getSheets().map(function (s) {
    return s.getName() + ' (cols=' + s.getLastColumn() + ', rows=' + s.getLastRow() + ')';
  });
  Logger.log(JSON.stringify(summary, null, 2));
}

/**
 * Strict, caller-locked AuditLog writer for governed security-critical transactions.
 * Caller MUST already hold `LockService.getScriptLock()`.
 * NEVER acquires or releases `ScriptLock`. NEVER swallows exceptions.
 *
 * @param {string} action
 * @param {string} entityType
 * @param {string} entityId
 * @param {Object=} opts { actor_user_id, field_changed, old_value, new_value, reason, approved_by_user_id, related_record_id, audit_nonce }
 * @return {{audit_id: string, row: number, record: Object}}
 */
function ksLogAuditStrictLocked_(action, entityType, entityId, opts) {
  if (!LockService.getScriptLock().hasLock()) {
    throw new Error('LOCK_OWNERSHIP_VIOLATION: ksLogAuditStrictLocked_ requires caller-held ScriptLock.');
  }
  if (typeof ksAllocateIdLocked_ !== 'function') {
    throw new Error('BOUND_DEPENDENCY_MISSING: ksAllocateIdLocked_ is required for caller-locked audit logging.');
  }

  const o = opts || {};
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) {
    throw new Error('MANDATORY_AUDIT_FAILED: Active spreadsheet is unavailable.');
  }
  const auditSheet = ss.getSheetByName(KS_CONFIG.TABS.AUDIT_LOG);
  if (!auditSheet) {
    throw new Error('MANDATORY_AUDIT_TAB_MISSING: AuditLog worksheet does not exist.');
  }

  const auditNonce = o.audit_nonce && String(o.audit_nonce).trim()
    ? String(o.audit_nonce).trim()
    : ('AUD_' + Utilities.getUuid());

  // Allocates audit_id WITHOUT releasing caller's ScriptLock
  const alloc = ksAllocateIdLocked_(KS_CONFIG.TABS.AUDIT_LOG, auditNonce);
  const auditId = String((alloc && alloc.allocated_id) || '').trim();
  if (!auditId || auditId.indexOf('AUD-') !== 0) {
    throw new Error('MANDATORY_AUDIT_ID_INVALID: Expected AUD-* audit_id, got "' + auditId + '".');
  }

  const auditRecord = {
    audit_id: auditId,
    event_datetime: ksNowIso_(),
    actor_user_id: o.actor_user_id || ksResolveActorId_(),
    action: action,
    entity_type: entityType,
    entity_id: entityId || '',
    field_changed: o.field_changed || '*',
    old_value: o.old_value !== undefined ? String(o.old_value) : '',
    new_value: o.new_value !== undefined ? String(o.new_value) : '',
    reason: o.reason || '',
    approved_by_user_id: o.approved_by_user_id || '',
    related_record_id: o.related_record_id || ''
  };

  const writeRes = ksAppendAndVerifyRow_(
    ss,
    KS_CONFIG.TABS.AUDIT_LOG,
    auditRecord,
    'audit_id',
    ['audit_id', 'event_datetime', 'actor_user_id', 'action', 'entity_type']
  );

  return {
    audit_id: auditId,
    row: writeRes.row,
    record: writeRes.record
  };
}

/**
 * Caller-locked ExceptionRegister writer for governed security-critical transactions (Stage 5 W1/W5).
 * Caller MUST already hold `LockService.getScriptLock()`.
 * NEVER acquires or releases `ScriptLock`.
 *
 * @param {string} severity
 * @param {string} sourceFunction
 * @param {string} tabName
 * @param {string} referenceId
 * @param {string} errorMessage
 * @param {Object=} payloadObj
 * @return {{exception_id: string, row: number, record: Object}|null}
 */
function ksLogExceptionLocked_(severity, sourceFunction, tabName, referenceId, errorMessage, payloadObj) {
  if (!LockService.getScriptLock().hasLock()) {
    throw new Error('LOCK_OWNERSHIP_VIOLATION: ksLogExceptionLocked_ requires caller-held ScriptLock.');
  }
  if (typeof ksAllocateIdLocked_ !== 'function') {
    throw new Error('BOUND_DEPENDENCY_MISSING: ksAllocateIdLocked_ is required for caller-locked exception logging.');
  }
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss || !ss.getSheetByName(KS_CONFIG.TABS.EXCEPTION_REGISTER)) {
    return null;
  }

  const alloc = ksAllocateIdLocked_(KS_CONFIG.TABS.EXCEPTION_REGISTER, 'EXC_' + Utilities.getUuid());
  const excRecord = {
    exception_id: alloc.allocated_id,
    created_at: ksNowIso_(),
    severity: severity || 'CRITICAL',
    source_function: sourceFunction || 'WebAppBridge.doPost',
    tab_name: tabName || '',
    reference_id: referenceId || '',
    error_message: String(errorMessage || ''),
    payload_json: JSON.stringify(payloadObj || {}),
    assigned_owner: 'OWNER_ADMIN',
    due_date: '',
    status: 'OPEN',
    resolution_notes: '',
    resolved_by: '',
    resolved_at: ''
  };

  const writeRes = ksAppendAndVerifyRow_(
    ss,
    KS_CONFIG.TABS.EXCEPTION_REGISTER,
    excRecord,
    'exception_id',
    ['exception_id', 'created_at', 'severity', 'source_function', 'error_message', 'status']
  );

  return {
    exception_id: alloc.allocated_id,
    row: writeRes.row,
    record: writeRes.record
  };
}

/**
 * Extracts a structured uppercase error_code prefix from an Error message when present.
 */
function ksExtractErrorCode_(errMsg, fallbackCode) {
  const m = String(errMsg || '').trim().match(/^([A-Z][A-Z0-9_]{2,64})\s*:/);
  return m ? m[1] : (fallbackCode || 'TRANSACTION_ERROR');
}

/**
 * Checks ExceptionRegister (approved governance tab) for any OPEN RECOVERY_REQUIRED
 * quarantine matching `nonce` so a partial-write transaction cannot be blindly retried
 * into duplicate rows.
 */
function ksFindOpenRecoveryQuarantineLocked_(nonce) {
  const cleanNonce = String(nonce || '').trim();
  if (!cleanNonce) return null;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return null;
  const excTab = (typeof KS_CONFIG !== 'undefined' && KS_CONFIG.TABS && KS_CONFIG.TABS.EXCEPTION_REGISTER) || 'ExceptionRegister';
  const sh = ss.getSheetByName(excTab);
  if (!sh || sh.getLastRow() < 2 || sh.getLastColumn() < 1) return null;

  const data = sh.getDataRange().getValues();
  const headers = data[0].map(function (h) { return String(h || '').trim(); });
  const excIdIdx = headers.indexOf('exception_id');
  const refIdx = headers.indexOf('reference_id');
  const payloadIdx = headers.indexOf('payload_json');
  const statusIdx = headers.indexOf('status');
  const errIdx = headers.indexOf('error_message');
  if (payloadIdx === -1 && refIdx === -1) return null;

  for (let i = data.length - 1; i >= 1; i--) {
    const rowStatus = statusIdx !== -1 ? String(data[i][statusIdx] || '').trim().toUpperCase() : 'OPEN';
    if (rowStatus !== 'OPEN') continue;
    const rawPayload = payloadIdx !== -1 ? String(data[i][payloadIdx] || '') : '';
    let parsed = null;
    if (rawPayload) {
      try {
        parsed = JSON.parse(rawPayload);
      } catch (_parseErr) {
        parsed = null;
      }
    }
    const isRecoveryEntry = Boolean(
      parsed &&
      (
        parsed.recovery_status === 'RECOVERY_REQUIRED' ||
        parsed.recovery_action === 'MANUAL_RECONCILIATION_REQUIRED' ||
        parsed.owner_reconciliation_required === true
      )
    );
    if (!isRecoveryEntry) continue;
    const payloadNonce = parsed && parsed.nonce ? String(parsed.nonce).trim() : '';
    const refVal = refIdx !== -1 ? String(data[i][refIdx] || '').trim() : '';
    if (payloadNonce === cleanNonce || refVal === cleanNonce) {
      return {
        exception_id: excIdIdx !== -1 ? String(data[i][excIdIdx] || '').trim() : '',
        primary_record_id: (parsed && (parsed.primary_record_id || parsed.allocated_id)) || '',
        primary_table: (parsed && (parsed.primary_table || parsed.target_tab)) || '',
        allocated_records: (parsed && Array.isArray(parsed.allocated_records)) ? parsed.allocated_records : [],
        written_records: (parsed && Array.isArray(parsed.written_records)) ? parsed.written_records : [],
        error_message: errIdx !== -1 ? String(data[i][errIdx] || '') : ''
      };
    }
  }
  return null;
}

/**
 * Builds the standardized Apps Script transaction result contract (Sections 6 & 7).
 */
function ksBuildStandardTxResult_(params) {
  const p = params || {};
  const status = p.status || 'REJECTED';
  const primaryId = String(p.primary_record_id || p.allocated_id || '').trim();
  const primaryTable = String(p.primary_table || p.target_tab || '').trim();
  const result = {
    success: status === 'CONFIRMED',
    status: status,
    action: String(p.action || '').trim(),
    primary_record_id: primaryId,
    allocated_id: primaryId,
    primary_table: primaryTable,
    target_tab: primaryTable,
    allocated_records: Array.isArray(p.allocated_records) ? p.allocated_records : [],
    nonce: String(p.nonce || '').trim(),
    correlation_id: String(p.correlation_id || '').trim(),
    record: p.record || {},
    verified_records: Array.isArray(p.verified_records) ? p.verified_records : [],
    verification_status: p.verification_status || (status === 'CONFIRMED' ? 'VERIFIED' : (status === 'RECOVERY_REQUIRED' ? 'FAILED' : 'NOT_VERIFIED')),
    recovery_status: p.recovery_status || (status === 'RECOVERY_REQUIRED' ? 'RECOVERY_REQUIRED' : 'NONE'),
    recovery_exception_id: String(p.recovery_exception_id || '').trim(),
    error_code: p.error_code || null,
    message: String(p.message || '')
  };
  if (p.extra && typeof p.extra === 'object') {
    Object.keys(p.extra).forEach(function (k) {
      if (!Object.prototype.hasOwnProperty.call(result, k)) {
        result[k] = p.extra[k];
      }
    });
  }
  return result;
}

/**
 * Unified, lock-safe, append-only Transaction Execution & Partial-Write Recovery Coordinator
 * for specialized Apps Script transaction engines.
 *
 * Guarantees:
 *  - Caller-held lock mode asserts `lock.hasLock()` and NEVER reacquires or releases ScriptLock.
 *  - Standalone mode acquires ScriptLock cleanly and releases it in `finally`.
 *  - Blocks blind retry of any nonce already quarantined in ExceptionRegister as RECOVERY_REQUIRED.
 *  - Distinguishes pre-write validation rejections (zero sheet mutations -> REJECTED) from
 *    post-write failures (partial rows preserved, quarantined in ExceptionRegister -> RECOVERY_REQUIRED).
 *  - Tracks every allocated business ID, parent-child linkage, and verified write record.
 *  - Produces ONE coherent audit record (never duplicates when bridge writes the unified audit).
 */
function ksExecuteGovernedTx_(spec, runFn) {
  const s = spec || {};
  const opts = s.opts || {};
  const callerHoldsLock = Boolean(opts.callerHoldsLock === true);
  const lock = LockService.getScriptLock();
  let acquiredHere = false;

  const txNonce = String(s.nonce || '').trim();
  const txCorr = String(opts.correlationId || s.correlationId || ('TX-' + (txNonce || Utilities.getUuid()))).trim();
  const rejectPreLock = function (errCode, message) {
    const rejRes = ksBuildStandardTxResult_({
      status: 'REJECTED',
      action: String(s.action || '').trim(),
      primary_record_id: '',
      primary_table: String(s.primaryTable || '').trim(),
      allocated_records: [],
      nonce: txNonce,
      correlation_id: txCorr,
      record: {},
      verified_records: [],
      verification_status: 'NOT_VERIFIED',
      recovery_status: 'NONE',
      error_code: errCode,
      message: message
    });
    if (opts.returnStructuredOnError === true) {
      return { handled: true, result: rejRes };
    }
    const e = new Error(message);
    e.ksTxResult = rejRes;
    throw e;
  };

  if (callerHoldsLock) {
    if (!lock.hasLock()) {
      const r = rejectPreLock('LOCK_OWNERSHIP_VIOLATION', 'LOCK_OWNERSHIP_VIOLATION: ' + (s.sourceFunction || s.action || 'ksExecuteGovernedTx_') + ' requires caller-held ScriptLock.');
      if (r && r.handled) return r.result;
    }
  } else {
    if (lock.hasLock()) {
      const r = rejectPreLock(
        'LOCK_OWNERSHIP_VIOLATION',
        'LOCK_OWNERSHIP_VIOLATION: ScriptLock is already held; pass { callerHoldsLock: true } to ' +
        (s.sourceFunction || s.action || 'handler') + ' to preserve outer lock ownership.'
      );
      if (r && r.handled) return r.result;
    }
    try {
      lock.waitLock(KS_CONFIG.LOCK_TIMEOUT_MS);
    } catch (lockErr) {
      const r = rejectPreLock('LOCK_ACQUISITION_TIMEOUT', 'LOCK_ACQUISITION_TIMEOUT: ' + (lockErr && lockErr.message ? lockErr.message : String(lockErr)));
      if (r && r.handled) return r.result;
    }
    if (!lock.hasLock()) {
      const r = rejectPreLock('LOCK_ACQUISITION_TIMEOUT', 'LOCK_ACQUISITION_TIMEOUT: Could not acquire ScriptLock.');
      if (r && r.handled) return r.result;
    }
    acquiredHere = true;
  }

  const tx = {
    action: String(s.action || '').trim(),
    primaryTable: String(s.primaryTable || '').trim(),
    primaryRecordId: '',
    sourceFunction: String(s.sourceFunction || s.action || 'ksExecuteGovernedTx_').trim(),
    nonce: txNonce,
    correlationId: txCorr,
    expectedSteps: Array.isArray(s.expectedSteps) ? s.expectedSteps.slice() : [],
    completedSteps: [],
    currentStep: 'PRE_WRITE_VALIDATION',
    writeStarted: false,
    allocatedRecords: [],
    verifiedRecords: [],
    callerHoldsLock: true,
    skipEngineAudit: Boolean(opts.skipEngineAudit === true),
    actorContext: opts.actorContext || null,
    setStep: function (stepName) {
      tx.currentStep = String(stepName || '');
    },
    markWriteStarted: function (stepName) {
      if (stepName) tx.currentStep = String(stepName);
      tx.writeStarted = true;
    },
    allocateId: function (tabName, allocNonce, meta) {
      const m = meta || {};
      const res = ksAllocateIdLocked_(tabName, allocNonce, m);
      if (!tx.primaryRecordId && tabName === tx.primaryTable) {
        tx.primaryRecordId = res.allocated_id;
      }
      const alreadyTracked = tx.allocatedRecords.some(function (a) {
        return a.table === tabName && a.record_id === res.allocated_id;
      });
      if (!alreadyTracked) {
        tx.allocatedRecords.push({
          table: tabName,
          record_id: res.allocated_id,
          id_field: m.idFieldHint || '',
          parent_table: m.parentTable || '',
          parent_record_id: m.parentRecordId || '',
          allocation_id: res.allocation_id,
          role: m.role || (tabName === tx.primaryTable ? 'PRIMARY' : 'CHILD')
        });
      }
      return res;
    },
    mergeChildResult: function (childRes, parentTable, parentRecordId) {
      if (!childRes || typeof childRes !== 'object') return;
      if (Array.isArray(childRes.allocated_records)) {
        childRes.allocated_records.forEach(function (a) {
          const entry = Object.assign({}, a);
          if (!entry.parent_table && parentTable) entry.parent_table = parentTable;
          if (!entry.parent_record_id && parentRecordId) entry.parent_record_id = parentRecordId;
          const dup = tx.allocatedRecords.some(function (x) {
            return x.table === entry.table && x.record_id === entry.record_id;
          });
          if (!dup) tx.allocatedRecords.push(entry);
        });
      }
      if (Array.isArray(childRes.verified_records)) {
        childRes.verified_records.forEach(function (v) {
          tx.verifiedRecords.push(v);
        });
      }
      tx.writeStarted = true;
    },
    appendAndVerify: function (ss, tabName, recordObj, pkField, mandatoryFields, verifyOpts, stepName) {
      tx.writeStarted = true;
      if (stepName) tx.currentStep = String(stepName);
      const writeRes = ksAppendAndVerifyRow_(ss, tabName, recordObj, pkField, mandatoryFields, verifyOpts);
      const recId = String((writeRes.record && writeRes.record[pkField]) || recordObj[pkField] || '').trim();
      tx.verifiedRecords.push({
        table: tabName,
        row: writeRes.row,
        record_id: recId,
        record: writeRes.record
      });
      if (stepName) tx.completedSteps.push(String(stepName));
      return writeRes;
    },
    recordMutationVerified: function (tabName, rowNum, recordId, recordObj, stepName) {
      tx.writeStarted = true;
      tx.verifiedRecords.push({
        table: tabName,
        row: rowNum,
        record_id: String(recordId || '').trim(),
        record: recordObj || {}
      });
      if (stepName) tx.completedSteps.push(String(stepName));
    },
    writeAudit: function (auditAction, entityType, entityId, auditOpts) {
      if (tx.skipEngineAudit) return null;
      tx.currentStep = 'AUDIT_LOG';
      const ao = Object.assign({}, auditOpts || {}, {
        callerHoldsLock: true,
        audit_nonce: (auditOpts && auditOpts.audit_nonce) || ('AUD_' + tx.action + '_' + tx.nonce)
      });
      const res = ksLogAuditStrictLocked_(auditAction, entityType, entityId, ao);
      tx.completedSteps.push('AUDIT_LOG');
      return res;
    }
  };

  try {
    // 1. Refuse blind retry if this nonce is already quarantined in ExceptionRegister as RECOVERY_REQUIRED
    if (txNonce) {
      const existingQuarantine = ksFindOpenRecoveryQuarantineLocked_(txNonce);
      if (existingQuarantine) {
        const qRes = ksBuildStandardTxResult_({
          status: 'RECOVERY_REQUIRED',
          action: tx.action,
          primary_record_id: existingQuarantine.primary_record_id,
          primary_table: existingQuarantine.primary_table || tx.primaryTable,
          allocated_records: existingQuarantine.allocated_records,
          nonce: txNonce,
          correlation_id: txCorr,
          record: {},
          verified_records: existingQuarantine.written_records,
          verification_status: 'FAILED',
          recovery_status: 'RECOVERY_REQUIRED',
          recovery_exception_id: existingQuarantine.exception_id,
          error_code: 'TRANSACTION_QUARANTINED_RECOVERY_REQUIRED',
          message:
            'Transaction nonce "' + txNonce + '" is quarantined in RECOVERY_REQUIRED (' +
            existingQuarantine.exception_id + '). Blind retry blocked to prevent duplicate records; Owner reconciliation required.'
        });
        if (opts.returnStructuredOnError === true) {
          return qRes;
        }
        const qErr = new Error('TRANSACTION_QUARANTINED_RECOVERY_REQUIRED: ' + qRes.message);
        qErr.ksTxResult = qRes;
        throw qErr;
      }
    }

    // 2. Execute handler logic
    const result = runFn(tx);

    // 3. Enforce verified result before returning CONFIRMED
    if (!result || result.status !== 'CONFIRMED' || result.verification_status !== 'VERIFIED') {
      throw new Error('INCOMPLETE_TRANSACTION_RESULT: Handler did not produce a verified CONFIRMED result.');
    }
    if (!result.primary_record_id || result.primary_record_id === txNonce) {
      throw new Error('MISSING_ALLOCATED_BUSINESS_ID: Primary record ID missing or equal to idempotency nonce.');
    }
    return result;
  } catch (err) {
    if (err && err.ksTxResult) {
      if (opts.returnStructuredOnError === true) return err.ksTxResult;
      throw err;
    }
    const errMsg = err && err.message ? err.message : String(err);
    if (tx.writeStarted) {
      // Partial write or post-mutation failure: NEVER delete written rows; record durable RECOVERY_REQUIRED quarantine
      let excId = '';
      try {
        const excRes = ksLogExceptionLocked_(
          'CRITICAL',
          tx.sourceFunction,
          tx.primaryTable,
          tx.primaryRecordId || txNonce,
          errMsg,
          {
            recovery_status: 'RECOVERY_REQUIRED',
            owner_reconciliation_required: true,
            action: tx.action,
            nonce: txNonce,
            correlation_id: txCorr,
            primary_table: tx.primaryTable,
            primary_record_id: tx.primaryRecordId,
            expected_steps: tx.expectedSteps,
            completed_steps: tx.completedSteps,
            failed_step: tx.currentStep,
            allocated_records: tx.allocatedRecords,
            written_records: tx.verifiedRecords.map(function (v) {
              return { table: v.table, row: v.row, record_id: v.record_id };
            })
          }
        );
        if (excRes && excRes.exception_id) excId = excRes.exception_id;
      } catch (_excErr) {
        // Never mask RECOVERY_REQUIRED if secondary logging fails
      }

      const recRes = ksBuildStandardTxResult_({
        status: 'RECOVERY_REQUIRED',
        action: tx.action,
        primary_record_id: tx.primaryRecordId,
        primary_table: tx.primaryTable,
        allocated_records: tx.allocatedRecords,
        nonce: txNonce,
        correlation_id: txCorr,
        record: (tx.verifiedRecords[0] && tx.verifiedRecords[0].record) || {},
        verified_records: tx.verifiedRecords,
        verification_status: 'FAILED',
        recovery_status: 'RECOVERY_REQUIRED',
        recovery_exception_id: excId,
        error_code: ksExtractErrorCode_(errMsg, 'PARTIAL_WRITE_RECOVERY_REQUIRED'),
        message: 'Partial write or post-mutation failure at step "' + tx.currentStep + '"; quarantined for Owner reconciliation: ' + errMsg
      });
      if (opts.returnStructuredOnError === true) {
        return recRes;
      }
      const wrapped = new Error('RECOVERY_REQUIRED [' + tx.currentStep + ']: ' + errMsg);
      wrapped.ksTxResult = recRes;
      throw wrapped;
    }

    // Pure pre-write validation/auth rejection: zero business rows written
    const rejRes = ksBuildStandardTxResult_({
      status: 'REJECTED',
      action: tx.action,
      primary_record_id: '',
      primary_table: tx.primaryTable,
      allocated_records: [],
      nonce: txNonce,
      correlation_id: txCorr,
      record: {},
      verified_records: [],
      verification_status: 'NOT_VERIFIED',
      recovery_status: 'NONE',
      error_code: ksExtractErrorCode_(errMsg, 'VALIDATION_REJECTED'),
      message: errMsg
    });
    if (opts.returnStructuredOnError === true) {
      return rejRes;
    }
    err.ksTxResult = rejRes;
    throw err;
  } finally {
    if (acquiredHere && lock.hasLock()) {
      lock.releaseLock();
    }
  }
}
