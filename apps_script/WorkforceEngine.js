/**
 * KAWAD SWAD ERP - WORKFORCE, ATTENDANCE, GIG-WORKER & FIXED-SALARY PAYROLL ENGINE
 * Blueprint Version: 2.0 | Enforces POL-003..004, POL-008, POL-011..013, DB-10, REQ-003, REQ-023, REQ-050..059
 * Supports both:
 *   1. GIG / PIECE-RATE / DAILY WORKERS (verified ProductionWorkerEntries -> payout)
 *   2. FIXED SALARIED EMPLOYEES (monthly/periodic salary + approved overtime - advance recovery -> payout)
 * Confidential salary/bank operations are strictly restricted to OWNER_ADMIN (POL-012).
 *
 * Hardened for:
 *  - Caller-held ScriptLock propagation into nested ksPostBalancedJournalVoucher calls
 *  - Pre-write validation of FinancialPeriods, ChartOfAccounts, and all target schemas BEFORE writing payroll/advance rows
 *  - Read-back verification on row appends and status updates
 *  - Append-only RECOVERY_REQUIRED quarantine on partial-write failure
 *  - Single coherent audit record per governed transaction
 *  - Standardized CONFIRMED / REJECTED / RECOVERY_REQUIRED transaction result contract
 */

const KS_WORKFORCE_TABLES = Object.freeze([
  'Employees',
  'LeaveRecords',
  'ShiftSchedules',
  'OvertimeRecords',
  'IncentiveRules',
  'SalaryPayments',
  'EmployeeAdvances',
  'EmployeeGrievances',
  'TrainingRecords',
  'WorkplaceSafetyRecords',
  'ProductionWorkerEntries'
]);

function ksInspectWorkforceHeaders() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Logger.log('=== SCHEMA INSPECTION: WORKFORCE (' + KS_WORKFORCE_TABLES.length + ' tables) ===');
  KS_WORKFORCE_TABLES.forEach(function (tabName) {
    const sh = ss.getSheetByName(tabName);
    if (!sh) {
      Logger.log('[MISSING TAB] ' + tabName);
      return;
    }
    const lastCol = sh.getLastColumn();
    const headers = lastCol > 0 ? sh.getRange(1, 1, 1, lastCol).getValues()[0] : [];
    Logger.log('[OK] ' + tabName + ' (rows=' + sh.getLastRow() + ', cols=' + lastCol + '): ' + JSON.stringify(headers));
  });
}

function ksHydrateWorkforceTables() {
  const ctx = ksRequireRole_([KS_ROLES.OWNER_ADMIN], 'ksHydrateWorkforceTables');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const dict = ksLoadDictionaryIndex_();
  let hydratedCount = 0;

  KS_WORKFORCE_TABLES.forEach(function (tabName) {
    const sh = ss.getSheetByName(tabName);
    if (!sh) return;
    const lastCol = sh.getLastColumn();
    const currentHeaders = lastCol > 0 ? sh.getRange(1, 1, 1, lastCol).getValues()[0].map(function (h) { return String(h).trim(); }) : [];
    const expectedItems = dict.byTable[tabName] || [];
    const missing = expectedItems
      .map(function (item) { return item.field; })
      .filter(function (h) { return currentHeaders.indexOf(h) === -1; });

    if (missing.length > 0) {
      sh.getRange(1, lastCol + 1, 1, missing.length).setValues([missing]);
      sh.setFrozenRows(1);
      hydratedCount++;

      ksLogAudit_('SCHEMA_HYDRATE', tabName, tabName, {
        actor_user_id: ctx.user_id,
        field_changed: 'headers',
        old_value: currentHeaders.length + ' cols',
        new_value: (currentHeaders.length + missing.length) + ' cols',
        reason: 'Hydrated ' + missing.length + ' workforce fields from ' + KS_DICTIONARY_TAB
      });
    }
  });

  SpreadsheetApp.flush();
  Logger.log('Hydrated ' + hydratedCount + ' workforce tables.');
  return hydratedCount;
}

/**
 * 1. Registers an Employee or Gig Worker in Employees (REQ-050, POL-012).
 * employment_type must be: FIXED_SALARIED | GIG_WORKER | DAILY_WAGE | CONTRACT
 */
function ksRegisterWorkerOrEmployee(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'REGISTER_WORKER_OR_EMPLOYEE',
    primaryTable: 'Employees',
    sourceFunction: 'ksRegisterWorkerOrEmployee',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_EMPLOYEE', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.HR],
      'ksRegisterWorkerOrEmployee',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );

    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.full_name || !payload.employment_type || !payload.designation) {
      throw new Error('MISSING_REQUIRED_FIELDS: full_name, employment_type, and designation are required (REQ-050).');
    }

    const empType = String(payload.employment_type).trim().toUpperCase();
    if (['FIXED_SALARIED', 'GIG_WORKER', 'DAILY_WAGE', 'CONTRACT'].indexOf(empType) === -1) {
      throw new Error('INVALID_EMPLOYMENT_TYPE: Invalid employment_type "' + empType + '". Use FIXED_SALARIED, GIG_WORKER, DAILY_WAGE, or CONTRACT.');
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    ksVerifySheetSchema_(ss, 'Employees', ['record_id', 'employee_id', 'full_name', 'employment_type']);

    const nowIso = ksNowIso_();
    const cleanNonce = String(payload.nonce).trim();
    const alloc = tx.allocateId('Employees', cleanNonce + '_EMP', {
      idFieldHint: 'employee_id',
      role: 'PRIMARY'
    });
    const empId = alloc.allocated_id;

    const empRecord = {
      record_id: empId,
      employee_id: empId,
      employee_code: payload.employee_code || empId,
      full_name: String(payload.full_name).trim(),
      mobile: String(payload.mobile || '').trim(),
      email: String(payload.email || '').trim(),
      designation: String(payload.designation).trim(),
      department: String(payload.department || 'PRODUCTION').trim(),
      employment_type: empType,
      joining_date: payload.joining_date || nowIso.slice(0, 10),
      exit_date: '',
      employment_status: 'ACTIVE',
      reporting_manager_id: payload.reporting_manager_id || '',
      address: payload.address || '',
      emergency_contact: payload.emergency_contact || '',
      bank_details_reference: payload.bank_details_reference || '', // Store Drive/vault ref, never raw passwords/secrets (POL-012)
      active: true,
      status: 'ACTIVE',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: payload.notes || ''
    };

    const empWrite = tx.appendAndVerify(
      ss,
      'Employees',
      empRecord,
      'employee_id',
      ['employee_id', 'full_name', 'employment_type'],
      null,
      'WRITE_EMPLOYEE'
    );

    tx.writeAudit('EMPLOYEE_REGISTERED', 'Employees', empId, {
      actor_user_id: ctx.user_id,
      field_changed: 'employment_type',
      new_value: empType + ' (' + empRecord.designation + ')'
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'REGISTER_WORKER_OR_EMPLOYEE',
      primary_record_id: empId,
      primary_table: 'Employees',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: empWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Worker or employee registered and verified.',
      extra: {
        employee_id: empId,
        employment_type: empType
      }
    });
  });
}

/**
 * 2. Records Gig / Piece-Rate / Daily Worker Activity (REQ-023, POL-013).
 * Starts as SUBMITTED unless verified_by supervisor is supplied.
 */
function ksRecordWorkerProductionEntry(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'RECORD_WORKER_PRODUCTION_ENTRY',
    primaryTable: 'ProductionWorkerEntries',
    sourceFunction: 'ksRecordWorkerProductionEntry',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_WORKER_ENTRY', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.PA, KS_ROLES.PRODUCTION, KS_ROLES.HR],
      'ksRecordWorkerProductionEntry',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );

    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.production_batch_id || !payload.employee_id || !payload.work_date || !payload.task_type) {
      throw new Error('MISSING_REQUIRED_FIELDS: production_batch_id, employee_id, work_date, and task_type are required (REQ-023).');
    }

    const hoursWorked = payload.hours_worked !== undefined && payload.hours_worked !== '' ? Number(payload.hours_worked) : 0;
    const unitsCompleted = payload.units_completed !== undefined && payload.units_completed !== '' ? Number(payload.units_completed) : 0;
    const rate = payload.rate !== undefined && payload.rate !== '' ? Number(payload.rate) : 0;
    if (!isFinite(hoursWorked) || hoursWorked < 0 || !isFinite(unitsCompleted) || unitsCompleted < 0) {
      throw new Error('INVALID_WORK_METRICS: hours_worked and units_completed cannot be negative.');
    }
    if (hoursWorked <= 0 && unitsCompleted <= 0) {
      throw new Error('INVALID_WORK_METRICS: Either hours_worked or units_completed must be > 0 (POL-013).');
    }
    if (!isFinite(rate) || rate < 0) {
      throw new Error('INVALID_RATE: rate cannot be negative.');
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    ksVerifySheetSchema_(ss, 'ProductionWorkerEntries', ['record_id', 'worker_entry_id', 'production_batch_id', 'employee_id', 'work_date', 'task_type']);

    const isPieceRate = (String(payload.pay_basis || '').toUpperCase() === 'PIECE' || (unitsCompleted > 0 && hoursWorked === 0));
    const basisQty = isPieceRate ? unitsCompleted : hoursWorked;
    const amount = Math.round(basisQty * rate * 100) / 100;

    const nowIso = ksNowIso_();
    const cleanNonce = String(payload.nonce).trim();
    const alloc = tx.allocateId('ProductionWorkerEntries', cleanNonce + '_PWE', {
      idFieldHint: 'worker_entry_id',
      role: 'PRIMARY'
    });
    const entryId = alloc.allocated_id;

    const record = {
      record_id: entryId,
      worker_entry_id: entryId,
      production_batch_id: String(payload.production_batch_id).trim(),
      employee_id: String(payload.employee_id).trim(),
      work_date: payload.work_date,
      task_type: String(payload.task_type).trim(),
      hours_worked: hoursWorked,
      units_completed: unitsCompleted,
      rate: rate,
      amount: amount,
      verified_by: payload.verified_by || '',
      status: payload.verified_by ? 'VERIFIED' : 'SUBMITTED',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: payload.notes || ''
    };

    const writeRes = tx.appendAndVerify(
      ss,
      'ProductionWorkerEntries',
      record,
      'worker_entry_id',
      ['worker_entry_id', 'production_batch_id', 'employee_id', 'work_date', 'task_type'],
      null,
      'WRITE_WORKER_ENTRY'
    );

    tx.writeAudit('WORKER_PRODUCTION_LOGGED', 'ProductionWorkerEntries', entryId, {
      actor_user_id: ctx.user_id,
      field_changed: 'task_type',
      new_value: record.task_type + ' (hrs=' + hoursWorked + ', units=' + unitsCompleted + ')',
      related_record_id: record.production_batch_id
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'RECORD_WORKER_PRODUCTION_ENTRY',
      primary_record_id: entryId,
      primary_table: 'ProductionWorkerEntries',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: writeRes.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Worker production entry recorded and verified.',
      extra: {
        worker_entry_id: entryId,
        calculated_amount: amount,
        entry_status: record.status
      }
    });
  });
}

/**
 * 3. Supervisor Verification of Gig Worker Entry (Segregation of Duties: REQ-023 & POL-011).
 */
function ksVerifyWorkerProductionEntry(workerEntryId, opts) {
  const o = opts || {};
  const cleanEntryId = String(workerEntryId || '').trim();
  const nonce = (o.nonce && String(o.nonce).trim()) || ('VERIFY_PWE_' + cleanEntryId);
  return ksExecuteGovernedTx_({
    action: 'VERIFY_WORKER_PRODUCTION_ENTRY',
    primaryTable: 'ProductionWorkerEntries',
    sourceFunction: 'ksVerifyWorkerProductionEntry',
    nonce: nonce,
    expectedSteps: ['PRE_WRITE_VALIDATION', 'UPDATE_WORKER_ENTRY_STATUS', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.PRODUCTION],
      'ksVerifyWorkerProductionEntry',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );
    if (!cleanEntryId) {
      throw new Error('MISSING_WORKER_ENTRY_ID: workerEntryId is required.');
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sh = ss.getSheetByName('ProductionWorkerEntries');
    const info = ksVerifySheetSchema_(ss, 'ProductionWorkerEntries', ['worker_entry_id', 'verified_by', 'status', 'updated_at', 'updated_by']);
    const headerMap = info.headerMap;
    const lastRow = sh.getLastRow();
    if (lastRow < 2) {
      throw new Error('WORKER_ENTRY_NOT_FOUND: No records in ProductionWorkerEntries.');
    }

    const ids = sh.getRange(2, headerMap['worker_entry_id'], lastRow - 1, 1).getValues();
    let rowNum = -1;
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0] || '').trim() === cleanEntryId) {
        rowNum = i + 2;
        break;
      }
    }
    if (rowNum === -1) {
      throw new Error('WORKER_ENTRY_NOT_FOUND: Worker entry "' + cleanEntryId + '" not found.');
    }

    const currentStatus = String(sh.getRange(rowNum, headerMap['status']).getValue() || '').trim().toUpperCase();
    if (currentStatus === 'PAID') {
      throw new Error('ALREADY_PAID: Worker entry "' + cleanEntryId + '" is already PAID and cannot be re-verified.');
    }

    tx.primaryRecordId = cleanEntryId;
    tx.markWriteStarted('UPDATE_WORKER_ENTRY_STATUS');
    const nowIso = ksNowIso_();
    sh.getRange(rowNum, headerMap['verified_by']).setValue(ctx.user_id);
    sh.getRange(rowNum, headerMap['status']).setValue('VERIFIED');
    sh.getRange(rowNum, headerMap['updated_at']).setValue(nowIso);
    sh.getRange(rowNum, headerMap['updated_by']).setValue(ctx.user_id);
    SpreadsheetApp.flush();

    const readBackStatus = String(sh.getRange(rowNum, headerMap['status']).getValue() || '').trim();
    if (readBackStatus !== 'VERIFIED') {
      throw new Error('READBACK_VERIFICATION_FAILED: ProductionWorkerEntries.status read back "' + readBackStatus + '" instead of "VERIFIED".');
    }
    const verifiedRec = {
      worker_entry_id: cleanEntryId,
      verified_by: ctx.user_id,
      status: readBackStatus,
      updated_at: nowIso,
      updated_by: ctx.user_id
    };
    tx.recordMutationVerified('ProductionWorkerEntries', rowNum, cleanEntryId, verifiedRec, 'UPDATE_WORKER_ENTRY_STATUS');

    tx.writeAudit('WORKER_ENTRY_VERIFIED', 'ProductionWorkerEntries', cleanEntryId, {
      actor_user_id: ctx.user_id,
      field_changed: 'status',
      old_value: currentStatus || 'SUBMITTED',
      new_value: 'VERIFIED',
      approved_by_user_id: ctx.user_id
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'VERIFY_WORKER_PRODUCTION_ENTRY',
      primary_record_id: cleanEntryId,
      primary_table: 'ProductionWorkerEntries',
      allocated_records: tx.allocatedRecords,
      nonce: nonce,
      correlation_id: tx.correlationId,
      record: verifiedRec,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Worker entry verified and persisted.',
      extra: {
        worker_entry_id: cleanEntryId,
        verified_by: ctx.user_id
      }
    });
  });
}

/**
 * 4. Records an Employee Advance / Loan Disbursement (REQ-056, POL-006)
 * and posts its balanced journal entry under the SAME ScriptLock.
 */
function ksRecordEmployeeAdvance(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'RECORD_EMPLOYEE_ADVANCE_ENGINE',
    primaryTable: 'EmployeeAdvances',
    sourceFunction: 'ksRecordEmployeeAdvance',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_EMPLOYEE_ADVANCE', 'POST_ADVANCE_JOURNAL', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN, KS_ROLES.ACCOUNTS],
      'ksRecordEmployeeAdvance',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );
    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    const rawAmt = Number(payload.amount);
    if (!payload.employee_id || !String(payload.employee_id).trim() || !isFinite(rawAmt) || !(rawAmt > 0)) {
      throw new Error('INVALID_ADVANCE_REQUEST: employee_id and positive advance amount are required.');
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const nowIso = ksNowIso_();
    const recordDate = ksNormalizeStrictIsoDate_(payload.record_date || nowIso.slice(0, 10), 'record_date');
    const paymentAccount = String(payload.payment_account || '1110-PETTY-CASH').trim();
    if (!paymentAccount) {
      throw new Error('MISSING_PAYMENT_ACCOUNT: payment_account cannot be blank.');
    }

    // Pre-validate period, ChartOfAccounts, and ALL target schemas BEFORE first write!
    ksAssertOpenFinancialPeriod_(recordDate, o);
    ksValidateJournalAccountCodes_(ss, ['1150-EMPLOYEE-ADVANCES', paymentAccount]);
    ksVerifySheetSchema_(ss, 'EmployeeAdvances', ['record_id', 'employee_advance_id', 'employee_id', 'amount']);
    ksVerifySheetSchema_(ss, 'JournalEntries', ['record_id', 'journal_entrie_id', 'record_date', 'amount']);
    ksVerifySheetSchema_(ss, 'JournalEntryLines', ['record_id', 'journal_entry_line_id', 'parent_record_id', 'item_id', 'line_amount']);

    const cleanNonce = String(payload.nonce).trim();
    const alloc = tx.allocateId('EmployeeAdvances', cleanNonce + '_EADV', {
      idFieldHint: 'employee_advance_id',
      role: 'PRIMARY'
    });
    const advId = alloc.allocated_id;
    const amt = Math.round(rawAmt * 100) / 100;

    const advRecord = {
      record_id: advId,
      employee_advance_id: advId,
      employee_id: String(payload.employee_id).trim(),
      period_start: payload.period_start || recordDate,
      period_end: payload.period_end || '',
      record_date: recordDate,
      quantity_or_days: 1,
      amount: amt,
      approval_status: 'APPROVED',
      approved_by: ctx.user_id,
      payment_status: 'DISBURSED',
      status: 'OPEN_BALANCE',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: payload.notes || ''
    };

    const advWrite = tx.appendAndVerify(
      ss,
      'EmployeeAdvances',
      advRecord,
      'employee_advance_id',
      ['employee_advance_id', 'employee_id', 'amount'],
      null,
      'WRITE_EMPLOYEE_ADVANCE'
    );

    // Post double-entry accounting voucher under caller-held ScriptLock (no nested release, no duplicate audit)
    tx.setStep('POST_ADVANCE_JOURNAL');
    const jv = ksPostBalancedJournalVoucher({
      nonce: cleanNonce + '_JV',
      reference_type: 'EMPLOYEE_ADVANCE',
      reference_id: advId,
      record_date: recordDate,
      description: 'Employee advance disbursed: ' + advId,
      lines: [
        { dr_cr: 'DEBIT', account_code: '1150-EMPLOYEE-ADVANCES', amount: amt, description: 'Advance ' + advId },
        { dr_cr: 'CREDIT', account_code: paymentAccount, amount: amt, description: 'Advance payout ' + advId }
      ]
    }, {
      callerHoldsLock: true,
      actorContext: ctx,
      correlationId: tx.correlationId,
      skipEngineAudit: true,
      allowUnconfiguredBootstrapPeriod: o.allowUnconfiguredBootstrapPeriod === true
    });
    tx.mergeChildResult(jv, 'EmployeeAdvances', advId);
    tx.completedSteps.push('POST_ADVANCE_JOURNAL');

    tx.writeAudit('EMPLOYEE_ADVANCE_RECORDED', 'EmployeeAdvances', advId, {
      actor_user_id: ctx.user_id,
      field_changed: 'amount',
      new_value: 'INR ' + amt.toFixed(2),
      related_record_id: jv.journal_voucher_id
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'RECORD_EMPLOYEE_ADVANCE_ENGINE',
      primary_record_id: advId,
      primary_table: 'EmployeeAdvances',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: advWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Employee advance and accounting journal posted and verified.',
      extra: {
        employee_advance_id: advId,
        amount: amt,
        journal_voucher_id: jv.journal_voucher_id
      }
    });
  });
}

/**
 * 5. Processes a Gig-Worker Payout from VERIFIED ProductionWorkerEntries (OWNER_ADMIN only per POL-012).
 * Marks settled entries as PAID so they can never be double-paid (REQ-081).
 * Pre-validates FinancialPeriods and accounting schemas BEFORE writing SalaryPayments or updating entries!
 */
function ksProcessGigWorkerPayout(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'PROCESS_GIG_WORKER_PAYOUT',
    primaryTable: 'SalaryPayments',
    sourceFunction: 'ksProcessGigWorkerPayout',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_SALARY_PAYMENT', 'MARK_ENTRIES_PAID', 'POST_PAYOUT_JOURNAL', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN],
      'ksProcessGigWorkerPayout',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );
    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.employee_id || !payload.period_start || !payload.period_end) {
      throw new Error('MISSING_REQUIRED_FIELDS: employee_id, period_start, and period_end are required.');
    }

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const pweSheet = ss.getSheetByName('ProductionWorkerEntries');
    const pweInfo = ksVerifySheetSchema_(ss, 'ProductionWorkerEntries', ['worker_entry_id', 'employee_id', 'work_date', 'amount', 'status', 'updated_at', 'updated_by']);
    const headerMap = pweInfo.headerMap;
    const lastRow = pweSheet.getLastRow();
    if (lastRow < 2) {
      throw new Error('NO_VERIFIED_GIG_ENTRIES: No entries found in ProductionWorkerEntries.');
    }

    const rows = pweSheet.getRange(2, 1, lastRow - 1, pweSheet.getLastColumn()).getValues();
    const matchedRows = [];
    let totalGrossPaise = 0;

    rows.forEach(function (r, idx) {
      const emp = String(r[headerMap['employee_id'] - 1]).trim();
      const st = String(r[headerMap['status'] - 1]).trim().toUpperCase();
      const rawDate = r[headerMap['work_date'] - 1];
      const wDate = rawDate instanceof Date
        ? Utilities.formatDate(rawDate, KS_CONFIG.TIMEZONE, 'yyyy-MM-dd')
        : String(rawDate).slice(0, 10);

      // Strictly include ONLY supervisor-VERIFIED entries within the date window (REQ-023 & POL-011)
      if (emp === String(payload.employee_id).trim() && st === 'VERIFIED' && wDate >= payload.period_start && wDate <= payload.period_end) {
        const amt = Number(r[headerMap['amount'] - 1]) || 0;
        totalGrossPaise += Math.round(amt * 100);
        matchedRows.push({ rowNum: idx + 2, entryId: String(r[headerMap['worker_entry_id'] - 1]).trim() });
      }
    });

    if (matchedRows.length === 0 || totalGrossPaise <= 0) {
      throw new Error(
        'NO_VERIFIED_GIG_ENTRIES: No VERIFIED unpaid gig-worker entries found for ' + payload.employee_id +
        ' in period ' + payload.period_start + '..' + payload.period_end
      );
    }

    const rawRecovery = payload.advance_recovery !== undefined && payload.advance_recovery !== '' ? Number(payload.advance_recovery) : 0;
    if (!isFinite(rawRecovery) || rawRecovery < 0) {
      throw new Error('INVALID_ADVANCE_RECOVERY: advance_recovery cannot be negative.');
    }
    const advanceRecoveryPaise = Math.round(rawRecovery * 100);
    if (advanceRecoveryPaise > totalGrossPaise) {
      throw new Error('INVALID_ADVANCE_RECOVERY: Advance recovery cannot exceed gross gig earnings.');
    }

    const grossRupees = totalGrossPaise / 100;
    const recoveryRupees = advanceRecoveryPaise / 100;
    const netPayableRupees = (totalGrossPaise - advanceRecoveryPaise) / 100;

    const nowIso = ksNowIso_();
    const payDate = ksNormalizeStrictIsoDate_(payload.payment_date || nowIso.slice(0, 10), 'payment_date');
    const paymentAccount = String(payload.payment_account || '1110-PETTY-CASH').trim();
    const accountList = ['5120-DIRECT-PRODUCTION-LABOUR'];
    if (netPayableRupees > 0) accountList.push(paymentAccount);
    if (recoveryRupees > 0) accountList.push('1150-EMPLOYEE-ADVANCES');

    // Pre-validate period, ChartOfAccounts, and ALL target schemas BEFORE first write!
    ksAssertOpenFinancialPeriod_(payDate, o);
    ksValidateJournalAccountCodes_(ss, accountList);
    ksVerifySheetSchema_(ss, 'SalaryPayments', ['record_id', 'salary_payment_id', 'party_id', 'amount']);
    ksVerifySheetSchema_(ss, 'JournalEntries', ['record_id', 'journal_entrie_id', 'record_date', 'amount']);
    ksVerifySheetSchema_(ss, 'JournalEntryLines', ['record_id', 'journal_entry_line_id', 'parent_record_id', 'item_id', 'line_amount']);

    const cleanNonce = String(payload.nonce).trim();
    const salAlloc = tx.allocateId('SalaryPayments', cleanNonce + '_GIGPAY', {
      idFieldHint: 'salary_payment_id',
      role: 'PRIMARY'
    });
    const payId = salAlloc.allocated_id;

    const payRecord = {
      record_id: payId,
      salary_payment_id: payId,
      party_type: 'GIG_WORKER',
      party_id: String(payload.employee_id).trim(),
      reference_type: 'GIG_PERIOD_' + payload.period_start + '_TO_' + payload.period_end,
      reference_id: matchedRows.map(function (m) { return m.entryId; }).join(','),
      transaction_date: payDate,
      payment_method: payload.payment_method || 'CASH',
      amount: netPayableRupees,
      reference_number: payload.reference_number || payId,
      recorded_by: ctx.user_id,
      status: 'PAID',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: 'Gross=' + grossRupees + ', AdvRecovery=' + recoveryRupees + ', Entries=' + matchedRows.length
    };

    const payWrite = tx.appendAndVerify(
      ss,
      'SalaryPayments',
      payRecord,
      'salary_payment_id',
      ['salary_payment_id', 'party_id', 'amount'],
      null,
      'WRITE_SALARY_PAYMENT'
    );

    // Mark included ProductionWorkerEntries as PAID and read-back verify
    tx.markWriteStarted('MARK_ENTRIES_PAID');
    matchedRows.forEach(function (m) {
      pweSheet.getRange(m.rowNum, headerMap['status']).setValue('PAID');
      pweSheet.getRange(m.rowNum, headerMap['updated_at']).setValue(nowIso);
      pweSheet.getRange(m.rowNum, headerMap['updated_by']).setValue(ctx.user_id);
    });
    SpreadsheetApp.flush();
    matchedRows.forEach(function (m) {
      const stCheck = String(pweSheet.getRange(m.rowNum, headerMap['status']).getValue() || '').trim();
      if (stCheck !== 'PAID') {
        throw new Error('READBACK_VERIFICATION_FAILED: Worker entry "' + m.entryId + '" did not update to PAID.');
      }
      tx.recordMutationVerified('ProductionWorkerEntries', m.rowNum, m.entryId, { worker_entry_id: m.entryId, status: stCheck });
    });
    tx.completedSteps.push('MARK_ENTRIES_PAID');

    // Post balanced double-entry accounting lines under caller-held ScriptLock
    const jvLines = [
      { dr_cr: 'DEBIT', account_code: '5120-DIRECT-PRODUCTION-LABOUR', amount: grossRupees, description: 'Gig labour payout ' + payId }
    ];
    if (netPayableRupees > 0) {
      jvLines.push({ dr_cr: 'CREDIT', account_code: paymentAccount, amount: netPayableRupees, description: 'Net cash/bank paid ' + payId });
    }
    if (recoveryRupees > 0) {
      jvLines.push({ dr_cr: 'CREDIT', account_code: '1150-EMPLOYEE-ADVANCES', amount: recoveryRupees, description: 'Advance recovery ' + payId });
    }

    tx.setStep('POST_PAYOUT_JOURNAL');
    const jv = ksPostBalancedJournalVoucher({
      nonce: cleanNonce + '_JV',
      reference_type: 'GIG_WAGE_PAYOUT',
      reference_id: payId,
      record_date: payDate,
      description: 'Gig worker payout ' + payId + ' (' + matchedRows.length + ' verified entries)',
      lines: jvLines
    }, {
      callerHoldsLock: true,
      actorContext: ctx,
      correlationId: tx.correlationId,
      skipEngineAudit: true,
      allowUnconfiguredBootstrapPeriod: o.allowUnconfiguredBootstrapPeriod === true
    });
    tx.mergeChildResult(jv, 'SalaryPayments', payId);
    tx.completedSteps.push('POST_PAYOUT_JOURNAL');

    tx.writeAudit('GIG_WORKER_PAYOUT_POSTED', 'SalaryPayments', payId, {
      actor_user_id: ctx.user_id,
      field_changed: 'amount',
      new_value: 'INR ' + netPayableRupees.toFixed(2),
      related_record_id: jv.journal_voucher_id
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'PROCESS_GIG_WORKER_PAYOUT',
      primary_record_id: payId,
      primary_table: 'SalaryPayments',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: payWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Gig worker payout, entry settlement, and accounting journal verified.',
      extra: {
        salary_payment_id: payId,
        party_type: 'GIG_WORKER',
        entries_settled: matchedRows.length,
        gross_amount: grossRupees,
        advance_recovery: recoveryRupees,
        net_paid: netPayableRupees,
        journal_voucher_id: jv.journal_voucher_id
      }
    });
  });
}

/**
 * 6. Processes a Fixed-Salary Employee Payroll Payout (OWNER_ADMIN only per POL-012).
 * Pre-validates FinancialPeriods and accounting schemas BEFORE writing SalaryPayments!
 */
function ksProcessFixedEmployeeSalary(payload, opts) {
  const o = opts || {};
  return ksExecuteGovernedTx_({
    action: 'PROCESS_FIXED_EMPLOYEE_SALARY',
    primaryTable: 'SalaryPayments',
    sourceFunction: 'ksProcessFixedEmployeeSalary',
    nonce: payload && payload.nonce ? String(payload.nonce).trim() : '',
    expectedSteps: ['PRE_WRITE_VALIDATION', 'WRITE_SALARY_PAYMENT', 'POST_SALARY_JOURNAL', 'AUDIT_LOG'],
    opts: o
  }, function (tx) {
    const ctx = ksRequireRole_(
      [KS_ROLES.OWNER_ADMIN],
      'ksProcessFixedEmployeeSalary',
      { actorContext: tx.actorContext, callerHoldsLock: true }
    );
    if (!payload || !payload.nonce || !String(payload.nonce).trim()) {
      throw new Error('MISSING_NONCE: Idempotency nonce is required.');
    }
    if (!payload.employee_id || !payload.salary_month) {
      throw new Error('MISSING_REQUIRED_FIELDS: employee_id and salary_month (e.g., 2026-11) are required.');
    }

    const baseSalary = Number(payload.base_salary) || 0;
    const overtimeAmt = Number(payload.overtime_amount) || 0;
    const incentiveAmt = Number(payload.incentive_amount) || 0;
    const unpaidLeaveDed = Number(payload.unpaid_leave_deduction) || 0;
    const advanceRecovery = Number(payload.advance_recovery) || 0;

    if (!isFinite(baseSalary) || baseSalary <= 0) {
      throw new Error('INVALID_BASE_SALARY: base_salary must be > 0.');
    }
    if (!isFinite(overtimeAmt) || overtimeAmt < 0 || !isFinite(incentiveAmt) || incentiveAmt < 0 ||
        !isFinite(unpaidLeaveDed) || unpaidLeaveDed < 0 || !isFinite(advanceRecovery) || advanceRecovery < 0) {
      throw new Error('INVALID_PAYROLL_COMPONENTS: overtime, incentive, leave deduction, and advance recovery cannot be negative.');
    }

    const grossPaise = Math.round((baseSalary + overtimeAmt + incentiveAmt - unpaidLeaveDed) * 100);
    const recoveryPaise = Math.round(advanceRecovery * 100);
    if (grossPaise <= 0 || recoveryPaise > grossPaise) {
      throw new Error('INVALID_NET_SALARY: Invalid net salary calculation; verify deductions and advance recovery.');
    }

    const grossRupees = grossPaise / 100;
    const recoveryRupees = recoveryPaise / 100;
    const netPaidRupees = (grossPaise - recoveryPaise) / 100;

    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const nowIso = ksNowIso_();
    const payDate = ksNormalizeStrictIsoDate_(payload.payment_date || nowIso.slice(0, 10), 'payment_date');
    const expenseAcct = String(payload.department_expense_account || '5250-SALARIES-AND-WAGES').trim();
    const paymentAcct = String(payload.payment_account || '1120-BANK-MAIN').trim();
    const accountList = [expenseAcct];
    if (netPaidRupees > 0) accountList.push(paymentAcct);
    if (recoveryRupees > 0) accountList.push('1150-EMPLOYEE-ADVANCES');

    // Pre-validate FinancialPeriod, ChartOfAccounts, and ALL target schemas BEFORE first write!
    ksAssertOpenFinancialPeriod_(payDate, o);
    ksValidateJournalAccountCodes_(ss, accountList);
    ksVerifySheetSchema_(ss, 'SalaryPayments', ['record_id', 'salary_payment_id', 'party_id', 'amount']);
    ksVerifySheetSchema_(ss, 'JournalEntries', ['record_id', 'journal_entrie_id', 'record_date', 'amount']);
    ksVerifySheetSchema_(ss, 'JournalEntryLines', ['record_id', 'journal_entry_line_id', 'parent_record_id', 'item_id', 'line_amount']);

    const cleanNonce = String(payload.nonce).trim();
    const salAlloc = tx.allocateId('SalaryPayments', cleanNonce + '_FIXPAY', {
      idFieldHint: 'salary_payment_id',
      role: 'PRIMARY'
    });
    const payId = salAlloc.allocated_id;

    const payRecord = {
      record_id: payId,
      salary_payment_id: payId,
      party_type: 'FIXED_EMPLOYEE',
      party_id: String(payload.employee_id).trim(),
      reference_type: 'MONTHLY_SALARY_' + payload.salary_month,
      reference_id: payload.salary_month,
      transaction_date: payDate,
      payment_method: payload.payment_method || 'BANK_TRANSFER',
      amount: netPaidRupees,
      reference_number: payload.reference_number || payId,
      recorded_by: ctx.user_id,
      status: 'PAID',
      created_at: nowIso,
      created_by: ctx.user_id,
      notes: 'Base=' + baseSalary + ', OT=' + overtimeAmt + ', Inc=' + incentiveAmt + ', LeaveDed=' + unpaidLeaveDed + ', AdvRec=' + recoveryRupees
    };

    const payWrite = tx.appendAndVerify(
      ss,
      'SalaryPayments',
      payRecord,
      'salary_payment_id',
      ['salary_payment_id', 'party_id', 'amount'],
      null,
      'WRITE_SALARY_PAYMENT'
    );

    const jvLines = [
      { dr_cr: 'DEBIT', account_code: expenseAcct, amount: grossRupees, description: 'Monthly salary ' + payload.salary_month + ' (' + payId + ')' }
    ];
    if (netPaidRupees > 0) {
      jvLines.push({ dr_cr: 'CREDIT', account_code: paymentAcct, amount: netPaidRupees, description: 'Net salary transfer ' + payId });
    }
    if (recoveryRupees > 0) {
      jvLines.push({ dr_cr: 'CREDIT', account_code: '1150-EMPLOYEE-ADVANCES', amount: recoveryRupees, description: 'Advance recovery ' + payId });
    }

    tx.setStep('POST_SALARY_JOURNAL');
    const jv = ksPostBalancedJournalVoucher({
      nonce: cleanNonce + '_JV',
      reference_type: 'FIXED_SALARY_PAYOUT',
      reference_id: payId,
      record_date: payDate,
      description: 'Fixed employee salary ' + payload.salary_month + ' (' + payId + ')',
      lines: jvLines
    }, {
      callerHoldsLock: true,
      actorContext: ctx,
      correlationId: tx.correlationId,
      skipEngineAudit: true,
      allowUnconfiguredBootstrapPeriod: o.allowUnconfiguredBootstrapPeriod === true
    });
    tx.mergeChildResult(jv, 'SalaryPayments', payId);
    tx.completedSteps.push('POST_SALARY_JOURNAL');

    tx.writeAudit('FIXED_SALARY_PAYOUT_POSTED', 'SalaryPayments', payId, {
      actor_user_id: ctx.user_id,
      field_changed: 'amount',
      new_value: 'INR ' + netPaidRupees.toFixed(2),
      related_record_id: jv.journal_voucher_id
    });

    return ksBuildStandardTxResult_({
      status: 'CONFIRMED',
      action: 'PROCESS_FIXED_EMPLOYEE_SALARY',
      primary_record_id: payId,
      primary_table: 'SalaryPayments',
      allocated_records: tx.allocatedRecords,
      nonce: cleanNonce,
      correlation_id: tx.correlationId,
      record: payWrite.record,
      verified_records: tx.verifiedRecords,
      verification_status: 'VERIFIED',
      recovery_status: 'NONE',
      message: 'Fixed employee salary payout and accounting journal posted and verified.',
      extra: {
        salary_payment_id: payId,
        party_type: 'FIXED_EMPLOYEE',
        gross_salary: grossRupees,
        advance_recovery: recoveryRupees,
        net_paid: netPaidRupees,
        journal_voucher_id: jv.journal_voucher_id
      }
    });
  });
}

/**
 * End-to-End Phase G Verification Test for Both Gig Workers and Fixed Employees.
 */
function ksRunPhaseGWorkforceTest() {
  const today = ksNowIso_().slice(0, 10);

  // A. Test Gig Worker Flow: Register -> Log Piece-Rate Output -> Supervisor Verify -> Payout
  const gigEmp = ksRegisterWorkerOrEmployee({
    nonce: 'TEST_EMP_GIG_001',
    full_name: 'Ramesh Kumar (Rolling)',
    designation: 'Papad Roller',
    department: 'PRODUCTION',
    employment_type: 'GIG_WORKER'
  });

  const gigWork = ksRecordWorkerProductionEntry({
    nonce: 'TEST_PWE_001',
    production_batch_id: 'PO-20261118-00001',
    employee_id: gigEmp.employee_id,
    work_date: today,
    task_type: 'PAPAD_ROLLING',
    units_completed: 40,
    pay_basis: 'PIECE',
    rate: 15 // INR 15/kg -> INR 600
  });

  ksVerifyWorkerProductionEntry(gigWork.worker_entry_id);

  const gigPay = ksProcessGigWorkerPayout({
    nonce: 'TEST_GIGPAY_001',
    employee_id: gigEmp.employee_id,
    period_start: today,
    period_end: today,
    payment_method: 'CASH'
  });

  // B. Test Fixed Employee Flow: Register -> Advance -> Monthly Salary Payout with Advance Recovery
  const fixEmp = ksRegisterWorkerOrEmployee({
    nonce: 'TEST_EMP_FIX_001',
    full_name: 'Suresh Sharma',
    designation: 'Factory Supervisor',
    department: 'PRODUCTION',
    employment_type: 'FIXED_SALARIED'
  });

  ksRecordEmployeeAdvance({
    nonce: 'TEST_ADV_001',
    employee_id: fixEmp.employee_id,
    amount: 2000,
    notes: 'Mid-month cash advance'
  });

  const fixPay = ksProcessFixedEmployeeSalary({
    nonce: 'TEST_FIXPAY_001',
    employee_id: fixEmp.employee_id,
    salary_month: today.slice(0, 7),
    base_salary: 18000,
    overtime_amount: 1200,
    advance_recovery: 2000,
    payment_method: 'BANK_TRANSFER'
  });

  Logger.log('Phase G Workforce Test Passed (Gig + Fixed): ' + JSON.stringify({ gigPay: gigPay, fixPay: fixPay }));
}