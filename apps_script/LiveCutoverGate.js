/**
 * KAWAD SWAD ERP - PHASE H LIVE-CUTOVER VERIFICATION, TAB HYGIENE & OWNER SIGN-OFF GATE
 * Blueprint Version: 2.0 | Enforces POL-017, POL-018, Section 11.7, Section 16.1, Section 17
 */

const KS_TRANSACTION_TABLES_TO_VERIFY_CLEAN = Object.freeze([
  'ExceptionRegister',
  'PurchaseRequisitions', 'SupplierQuotations', 'IncomingQualityChecks',
  'InventoryLots', 'InventoryMovements', 'InventoryBalances', 'StockReservations',
  'StockTransfers', 'StockCounts', 'StockAdjustments', 'DamagedStock', 'ExpiredStock', 'QuarantineStock',
  'ProductionPlans', 'ProductionOrders', 'MaterialIssues', 'MaterialConsumption',
  'ProductionOutputs', 'ProcessLosses', 'ProductionWorkerEntries',
  'InProcessQualityChecks', 'FinishedGoodsQualityChecks', 'HoldReleaseRecords',
  'PackagingPlans', 'PackagingOutputs', 'PackagingLosses',
  'SalesOrders', 'SalesOrderItems', 'SalesInvoices', 'SalesInvoiceItems',
  'CustomerPayments', 'CustomerPaymentAllocations', 'SalesReturns', 'CreditNotes',
  'Shipments', 'ShipmentItems', 'DeliveryTracking',
  'JournalEntries', 'JournalEntryLines', 'GeneralLedger', 'BankTransactions',
  'LeaveRecords', 'OvertimeRecords', 'SalaryPayments', 'EmployeeAdvances'
]);

/**
 * Explicit business-transaction allocation denylist for clean pre-Go-Live baseline validation.
 * Deliberately excludes governance tables such as ExceptionRegister, AuditLog, IdAllocations,
 * and DocumentRegister (classified under DB-15 Governance in Config.js and SchemaRegistry.js).
 */
const KS_BUSINESS_TRANSACTION_ALLOCATION_DENYLIST = Object.freeze([
  // Procurement & Inventory transactions (DB-02, DB-03, DB-07)
  'PurchaseRequisitions', 'SupplierQuotations', 'IncomingQualityChecks',
  'InventoryLots', 'InventoryMovements', 'InventoryBalances', 'StockReservations',
  'StockTransfers', 'StockTransferItems', 'StockCounts', 'StockCountLines',
  'StockAdjustments', 'DamagedStock', 'ExpiredStock', 'QuarantineStock',
  // Manufacturing, Quality & Packaging transactions (DB-04, DB-05, DB-06)
  'ProductionPlans', 'ProductionOrders', 'ProductionBatches',
  'MaterialIssues', 'MaterialConsumption', 'ProductionOutputs', 'ProcessLosses',
  'ProductionWorkerEntries', 'InProcessQualityChecks', 'FinishedGoodsQualityChecks',
  'HoldReleaseRecords', 'PackagingPlans', 'PackagingBatches', 'PackagingOutputs', 'PackagingLosses',
  // Sales & Distribution transactions (DB-08, DB-09)
  'SalesOrders', 'SalesOrderItems', 'SalesInvoices', 'SalesInvoiceItems',
  'CustomerPayments', 'CustomerPaymentAllocations', 'OrderStatusHistory',
  'OrderCancellations', 'SalesReturns', 'SalesReturnItems', 'CreditNotes',
  'Shipments', 'ShipmentItems', 'DeliveryTracking', 'DeliveryProof',
  // Accounting, Payments & Payroll transactions (DB-10, DB-11, DB-12)
  'JournalEntries', 'JournalEntryLines', 'GeneralLedger', 'BankTransactions',
  'SupplierPayments', 'PaymentAllocations',
  'LeaveRecords', 'OvertimeRecords', 'SalaryPayments', 'EmployeeAdvances'
]);

const KS_PROTECTED_SYSTEM_AND_REPORT_TABS = Object.freeze([
  'START_HERE',
  'DBV5_FIELD_DICTIONARY_3074',
  'IdAllocations',
  'AuditLog',
  'ExceptionRegister',
  'SystemConfig',
  'DocumentRegister',
  'BackupRegister',
  'RPT_TrialBalance',
  'RPT_StockStatus',
  'RPT_SalesAndReceivables',
  'RPT_PhaseH_ReleaseGate',
  'RPT_Section17_OpenDecisions'
]);

// Temporary build-phase scratch tabs safe to remove before Go-Live (never deletes DBV5_FIELD_DICTIONARY_3074)
const KS_LEGACY_SCRATCH_PREFIXES = Object.freeze([
  'KS_P1_',
  'KS_P2_',
  'KS_P3_',
  'DBV5_',
  'DB_'
]);

const KS_LEGACY_SCRATCH_EXACT_TABS = Object.freeze([
  'KS_SCHEMA_AUDIT',
  'KS_FIELD_MAPPING',
  'KS_OPEN_DECISIONS',
  'KS_DEPLOYMENT_LOG',
  'KS_FULL_AUDIT_EXPORT',
  'KS_DEPLOYMENT_AUDIT'
]);

function ksGetProtectedOfficialTabSet_() {
  const protectedSet = new Set(KS_PROTECTED_SYSTEM_AND_REPORT_TABS);

  if (typeof KS_CORE_TABLES !== 'undefined') {
    Object.keys(KS_CORE_TABLES).forEach(group => {
      (KS_CORE_TABLES[group] || []).forEach(t => protectedSet.add(t));
    });
  }
  if (typeof KS_WORKFORCE_TABLES !== 'undefined') {
    KS_WORKFORCE_TABLES.forEach(t => protectedSet.add(t));
  }
  KS_TRANSACTION_TABLES_TO_VERIFY_CLEAN.forEach(t => protectedSet.add(t));

  return protectedSet;
}

function ksIsLegacyScratchTab_(tabName, protectedSet) {
  if (protectedSet.has(tabName)) return false;
  if (KS_LEGACY_SCRATCH_EXACT_TABS.includes(tabName)) return true;
  return KS_LEGACY_SCRATCH_PREFIXES.some(prefix => tabName.startsWith(prefix));
}

/**
 * 1. Read-Only Audit of Legacy Build/Migration Scratch Tabs:
 * Categorizes all tabs into:
 *   - Protected Core ERP & Report Tabs (108)
 *   - Legacy Build/Audit Scratch Tabs (~46 -> recommended to clean)
 *   - Blueprint Domain Tables (147 -> official 218-table dictionary tables)
 */
function ksAuditUnwantedTabs() {
  const ctx = ksRequireRole_([KS_ROLES.OWNER_ADMIN], 'ksAuditUnwantedTabs');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const protectedSet = ksGetProtectedOfficialTabSet_();

  const allSheets = ss.getSheets();
  const legacyScratchTabs = [];
  const blueprintDomainTabs = [];

  allSheets.forEach(sh => {
    const name = sh.getName();
    if (protectedSet.has(name)) return;
    if (ksIsLegacyScratchTab_(name, protectedSet)) {
      legacyScratchTabs.push(name);
    } else {
      blueprintDomainTabs.push(name);
    }
  });

  Logger.log('=== WORKBOOK TAB HYGIENE SUMMARY ===');
  Logger.log('Total tabs: ' + allSheets.length);
  Logger.log('1. Protected Active ERP & Report Tabs: ' + (allSheets.length - legacyScratchTabs.length - blueprintDomainTabs.length));
  Logger.log('2. Official Blueprint Domain Tables (218-table schema): ' + blueprintDomainTabs.length);
  Logger.log('3. Legacy Build/Audit Scratch Tabs to Clean (' + legacyScratchTabs.length + '): ' + JSON.stringify(legacyScratchTabs));

  return {
    checked_by: ctx.user_id,
    total_tabs: allSheets.length,
    legacy_scratch_count: legacyScratchTabs.length,
    legacy_scratch_tabs: legacyScratchTabs,
    blueprint_domain_count: blueprintDomainTabs.length
  };
}

/**
 * 2. One-Click Safe Cleaner for the 46 Legacy Build/Audit Scratch Tabs (POL-018).
 * Never touches any protected core tab, DBV5_FIELD_DICTIONARY_3074, or Blueprint domain table.
 */
function ksCleanAllLegacyScratchTabs() {
  const ctx = ksRequireRole_([KS_ROLES.OWNER_ADMIN], 'ksCleanAllLegacyScratchTabs');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const protectedSet = ksGetProtectedOfficialTabSet_();

  const deleted = [];
  ss.getSheets().forEach(sh => {
    const name = sh.getName();
    if (ksIsLegacyScratchTab_(name, protectedSet)) {
      ss.deleteSheet(sh);
      deleted.push(name);
    }
  });

  SpreadsheetApp.flush();

  if (deleted.length > 0) {
    ksLogAudit_('LEGACY_SCRATCH_TABS_CLEANED', 'WORKBOOK', ss.getId(), {
      actor_user_id: ctx.user_id,
      field_changed: 'sheet_tabs',
      old_value: deleted.length + ' scratch tabs',
      new_value: 'DELETED',
      reason: 'Removed legacy build/migration scratch tabs while preserving DBV5_FIELD_DICTIONARY_3074 and all Blueprint tables (POL-018)',
      approved_by_user_id: ctx.user_id
    });
  }

  Logger.log('Successfully cleaned ' + deleted.length + ' legacy scratch tabs: ' + JSON.stringify(deleted));
  Logger.log('Remaining tabs in workbook: ' + ss.getSheets().length);
  return { success: true, deleted_count: deleted.length, remaining_tabs: ss.getSheets().length };
}

/**
 * 3. Protected Arbitrary Tab Deletion (if you ever want to remove specific extra tabs by name).
 */
function ksDeleteUnwantedTabs(tabNamesToDelete, confirmationPhrase) {
  const ctx = ksRequireRole_([KS_ROLES.OWNER_ADMIN], 'ksDeleteUnwantedTabs');
  if (confirmationPhrase !== 'DELETE_APPROVED_UNWANTED_TABS') {
    throw new Error('Safety Lock: Pass exact phrase "DELETE_APPROVED_UNWANTED_TABS" to delete tabs.');
  }
  if (!Array.isArray(tabNamesToDelete) || tabNamesToDelete.length === 0) {
    throw new Error('Provide an array of exact tab names to delete.');
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const protectedSet = ksGetProtectedOfficialTabSet_();
  const deleted = [];
  const skipped = [];

  tabNamesToDelete.forEach(rawName => {
    const name = String(rawName || '').trim();
    if (!name) return;

    if (protectedSet.has(name)) {
      skipped.push({ tab: name, reason: 'BLOCKED_PROTECTED_OFFICIAL_TAB' });
      return;
    }

    const sh = ss.getSheetByName(name);
    if (!sh) {
      skipped.push({ tab: name, reason: 'TAB_NOT_FOUND' });
      return;
    }

    ss.deleteSheet(sh);
    deleted.push(name);
  });

  SpreadsheetApp.flush();

  if (deleted.length > 0) {
    ksLogAudit_('UNWANTED_TABS_DELETED', 'WORKBOOK', ss.getId(), {
      actor_user_id: ctx.user_id,
      field_changed: 'sheet_tabs',
      old_value: deleted.join(', '),
      new_value: 'DELETED (' + deleted.length + ' tabs)',
      reason: 'Cleaned unwanted tabs prior to Phase H cutover (POL-018)',
      approved_by_user_id: ctx.user_id
    });
  }

  Logger.log('Deleted tabs (' + deleted.length + '): ' + JSON.stringify(deleted));
  return { success: true, deleted: deleted, skipped: skipped };
}

function ksMaskAllocationIdentifier_(value) {
  const clean = String(value == null ? '' : value).trim();
  if (!clean) return '';
  const parts = clean.split('-');
  if (parts.length >= 2) {
    const tail = parts[parts.length - 1];
    const suffix = tail.length > 3 ? tail.slice(-3) : tail;
    return parts.slice(0, -1).join('-') + '-***' + suffix;
  }
  return '***' + (clean.length > 3 ? clean.slice(-3) : clean);
}

function ksIsValidAllocationTimestamp_(rawVal) {
  if (rawVal instanceof Date) {
    return !isNaN(rawVal.getTime());
  }
  if (typeof rawVal !== 'string') {
    return false;
  }
  const s = rawVal.trim();
  if (!s) return false;
  const isoMatch = s.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/
  );
  if (!isoMatch) return false;
  const year = parseInt(isoMatch[1], 10);
  const month = parseInt(isoMatch[2], 10);
  const day = parseInt(isoMatch[3], 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;

  // Guard against calendar rollover (e.g., 2026-02-31 rolling into March)
  const calCheck = new Date(Date.UTC(year, month - 1, day));
  if (
    calCheck.getUTCFullYear() !== year ||
    calCheck.getUTCMonth() + 1 !== month ||
    calCheck.getUTCDate() !== day
  ) {
    return false;
  }

  if (isoMatch[4] !== undefined) {
    const hour = parseInt(isoMatch[4], 10);
    const minute = parseInt(isoMatch[5], 10);
    const second = parseInt(isoMatch[6], 10);
    if (hour > 23 || minute > 59 || second > 59) return false;
  }
  if (isoMatch[9] !== undefined) {
    const tzHour = parseInt(isoMatch[9], 10);
    const tzMin = parseInt(isoMatch[10], 10);
    if (tzHour > 23 || tzMin > 59) return false;
  }

  return !isNaN(Date.parse(s));
}

/**
 * Extracts a single explicit primary-key header from a table contract's `idHeader` field
 * (e.g., KS_P3.TABLES[tab] in Phase3_Integrated_Master_Data_v1_0.js and KS_P2_TABLES[tab]
 * in Phase2_MasterData.js). Never reads `.unique` or `.required` arrays, and fails closed
 * on ambiguous (multi-key / comma-separated) or malformed definitions.
 */
function ksExtractContractIdHeader_(sourceName, tableContract) {
  if (!tableContract || tableContract.idHeader === undefined || tableContract.idHeader === null) {
    return { status: 'MISSING', pkHeader: null, reason: null };
  }
  if (Array.isArray(tableContract.idHeader)) {
    const cleaned = tableContract.idHeader.map(v => String(v == null ? '' : v).trim()).filter(Boolean);
    if (cleaned.length === 0) {
      return { status: 'MISSING', pkHeader: null, reason: null };
    }
    if (cleaned.length > 1 || /[,\s]/.test(cleaned[0])) {
      return {
        status: 'ERROR',
        pkHeader: null,
        reason: 'AMBIGUOUS_PRIMARY_KEY_DEFINITION(' + sourceName + ':' + cleaned.join(',') + ')'
      };
    }
    return { status: 'OK', pkHeader: cleaned[0], reason: null };
  }
  if (typeof tableContract.idHeader !== 'string') {
    return {
      status: 'ERROR',
      pkHeader: null,
      reason: 'INVALID_PRIMARY_KEY_DEFINITION(' + sourceName + ')'
    };
  }
  const trimmed = tableContract.idHeader.trim();
  if (!trimmed) {
    return { status: 'MISSING', pkHeader: null, reason: null };
  }
  if (/[,\s]/.test(trimmed)) {
    return {
      status: 'ERROR',
      pkHeader: null,
      reason: 'AMBIGUOUS_PRIMARY_KEY_DEFINITION(' + sourceName + ':' + trimmed + ')'
    };
  }
  return { status: 'OK', pkHeader: trimmed, reason: null };
}

/**
 * Extracts the explicit primary-key header from an approved required-header array contract
 * (KS_CONFIG.REQUIRED_HEADERS in Config.js and KS_*_REQUIRED_HEADERS in BootstrapOwnerHandler.js).
 * Fails closed on ambiguous or malformed definitions.
 */
function ksExtractRequiredHeaderPk_(sourceName, headersArr) {
  if (!Array.isArray(headersArr) || headersArr.length === 0) {
    return { status: 'MISSING', pkHeader: null, reason: null };
  }
  const first = headersArr[0];
  if (Array.isArray(first)) {
    return {
      status: 'ERROR',
      pkHeader: null,
      reason: 'AMBIGUOUS_PRIMARY_KEY_DEFINITION(' + sourceName + ')'
    };
  }
  if (typeof first !== 'string') {
    return {
      status: 'ERROR',
      pkHeader: null,
      reason: 'INVALID_PRIMARY_KEY_DEFINITION(' + sourceName + ')'
    };
  }
  const trimmed = first.trim();
  if (!trimmed) {
    return { status: 'MISSING', pkHeader: null, reason: null };
  }
  if (/[,\s]/.test(trimmed)) {
    return {
      status: 'ERROR',
      pkHeader: null,
      reason: 'AMBIGUOUS_PRIMARY_KEY_DEFINITION(' + sourceName + ':' + trimmed + ')'
    };
  }
  return { status: 'OK', pkHeader: trimmed, reason: null };
}

/**
 * Resolves the authoritative primary-key header for a target table strictly from
 * explicit, approved repository code contracts:
 *   1. KS_CONFIG.REQUIRED_HEADERS (apps_script/Config.js)
 *   2. BootstrapOwnerHandler required header arrays (apps_script/BootstrapOwnerHandler.js)
 *   3. KS_P3.TABLES[tab].idHeader (apps_script/Phase3_Integrated_Master_Data_v1_0.js)
 *   4. KS_P2_TABLES[tab].idHeader (apps_script/Phase2_MasterData.js)
 *
 * Never treats DBV5_FIELD_DICTIONARY_3074 `Uniqueness = UNIQUE` or `.unique` alternate-key
 * lists as proof of a primary key. Never invents mappings; fails closed if unresolved,
 * ambiguous, malformed, or conflicting across contracts.
 */
function ksResolveTargetPrimaryKeyHeader_(targetTab) {
  const candidates = new Set();

  // Source 1: KS_CONFIG.REQUIRED_HEADERS (apps_script/Config.js)
  if (
    typeof KS_CONFIG !== 'undefined' &&
    KS_CONFIG &&
    KS_CONFIG.REQUIRED_HEADERS &&
    Object.prototype.hasOwnProperty.call(KS_CONFIG.REQUIRED_HEADERS, targetTab)
  ) {
    const res = ksExtractRequiredHeaderPk_('KS_CONFIG.REQUIRED_HEADERS.' + targetTab, KS_CONFIG.REQUIRED_HEADERS[targetTab]);
    if (res.status === 'ERROR') {
      return { ok: false, pkHeader: null, reason: res.reason };
    }
    if (res.status === 'OK') {
      candidates.add(res.pkHeader);
    }
  }

  // Source 2: BootstrapOwnerHandler.js authoritative required header arrays
  if (targetTab === 'Users' && typeof KS_USERS_REQUIRED_HEADERS !== 'undefined') {
    const res = ksExtractRequiredHeaderPk_('KS_USERS_REQUIRED_HEADERS', KS_USERS_REQUIRED_HEADERS);
    if (res.status === 'ERROR') return { ok: false, pkHeader: null, reason: res.reason };
    if (res.status === 'OK') candidates.add(res.pkHeader);
  } else if (targetTab === 'AuthUsers' && typeof KS_AUTH_USERS_REQUIRED_HEADERS !== 'undefined') {
    const res = ksExtractRequiredHeaderPk_('KS_AUTH_USERS_REQUIRED_HEADERS', KS_AUTH_USERS_REQUIRED_HEADERS);
    if (res.status === 'ERROR') return { ok: false, pkHeader: null, reason: res.reason };
    if (res.status === 'OK') candidates.add(res.pkHeader);
  } else if (targetTab === 'IdAllocations' && typeof KS_ID_ALLOCATIONS_REQUIRED_HEADERS !== 'undefined') {
    const res = ksExtractRequiredHeaderPk_('KS_ID_ALLOCATIONS_REQUIRED_HEADERS', KS_ID_ALLOCATIONS_REQUIRED_HEADERS);
    if (res.status === 'ERROR') return { ok: false, pkHeader: null, reason: res.reason };
    if (res.status === 'OK') candidates.add(res.pkHeader);
  } else if (targetTab === 'AuditLog' && typeof KS_AUDIT_LOG_REQUIRED_HEADERS !== 'undefined') {
    const res = ksExtractRequiredHeaderPk_('KS_AUDIT_LOG_REQUIRED_HEADERS', KS_AUDIT_LOG_REQUIRED_HEADERS);
    if (res.status === 'ERROR') return { ok: false, pkHeader: null, reason: res.reason };
    if (res.status === 'OK') candidates.add(res.pkHeader);
  }

  // Source 3: KS_P3.TABLES[targetTab].idHeader (apps_script/Phase3_Integrated_Master_Data_v1_0.js)
  if (
    typeof KS_P3 !== 'undefined' &&
    KS_P3 &&
    KS_P3.TABLES &&
    Object.prototype.hasOwnProperty.call(KS_P3.TABLES, targetTab)
  ) {
    const res = ksExtractContractIdHeader_('KS_P3.TABLES.' + targetTab, KS_P3.TABLES[targetTab]);
    if (res.status === 'ERROR') return { ok: false, pkHeader: null, reason: res.reason };
    if (res.status === 'OK') candidates.add(res.pkHeader);
  }

  // Source 4: KS_P2_TABLES[targetTab].idHeader (apps_script/Phase2_MasterData.js)
  if (
    typeof KS_P2_TABLES !== 'undefined' &&
    KS_P2_TABLES &&
    Object.prototype.hasOwnProperty.call(KS_P2_TABLES, targetTab)
  ) {
    const res = ksExtractContractIdHeader_('KS_P2_TABLES.' + targetTab, KS_P2_TABLES[targetTab]);
    if (res.status === 'ERROR') return { ok: false, pkHeader: null, reason: res.reason };
    if (res.status === 'OK') candidates.add(res.pkHeader);
  }

  if (candidates.size === 0) {
    return { ok: false, pkHeader: null, reason: 'NO_AUTHORITATIVE_PRIMARY_KEY_DEFINITION' };
  }
  if (candidates.size > 1) {
    return {
      ok: false,
      pkHeader: null,
      reason: 'CONFLICTING_PRIMARY_KEY_SCHEMA(' + Array.from(candidates).join(',') + ')'
    };
  }

  return { ok: true, pkHeader: Array.from(candidates)[0], reason: null };
}

/**
 * Indexes ONLY the resolved primary-key column of targetSheet (never foreign-key or alternate unique columns).
 * Fails closed via ksGetHeaderMap_ if the primary-key header is missing or headers are malformed.
 */
function ksBuildTargetPrimaryKeyIndex_(targetSheet, pkHeader) {
  const { headerMap } = ksGetHeaderMap_(targetSheet, [pkHeader]);
  const pkCol = headerMap[pkHeader];
  const indexSet = new Set();
  const lastRow = targetSheet.getLastRow();
  if (lastRow <= 1) return indexSet;

  const pkValues = targetSheet.getRange(2, pkCol, lastRow - 1, 1).getValues();
  for (let r = 0; r < pkValues.length; r++) {
    const cell = String(pkValues[r][0] == null ? '' : pkValues[r][0]).trim();
    if (cell) indexSet.add(cell);
  }
  return indexSet;
}

/**
 * Strictly read-only, fail-closed integrity validator for the IdAllocations governance ledger.
 * Enforces Mission 29B-1B Owner Policy & POL-002 (preserve existing allocations, never mutate or recycle):
 *  - Missing sheet or invalid headers => BLOCKING ERROR
 *  - Canonical ALLOC-0000001 format (7-9 digits, >= 1) => accepted
 *  - Legacy 10-13 digit epoch ALLOC-<epoch> format => BLOCKING ERROR (preserved untouched)
 *  - Duplicate allocation_id, allocated_id, or nonce => BLOCKING ERROR (nonce values never disclosed)
 *  - Missing required fields or invalid timestamp => BLOCKING ERROR
 *  - Unknown target tab, missing target sheet, or ID prefix mismatch => BLOCKING ERROR
 *  - Allocation referencing a business transaction table in clean baseline => BLOCKING ERROR
 *  - Missing target record alone => Owner-review warning (does not invalidate reserved IDs)
 */
function ksValidateIdAllocationsIntegrity_(ss) {
  const baseResult = {
    valid: false,
    status: 'VERIFICATION_ERROR',
    tab_name: (typeof KS_CONFIG !== 'undefined' && KS_CONFIG.TABS && KS_CONFIG.TABS.ID_ALLOCATIONS)
      ? KS_CONFIG.TABS.ID_ALLOCATIONS
      : 'IdAllocations',
    row_count: 0,
    blocking_issue_count: 0,
    legacy_id_count: 0,
    duplicate_allocation_id_count: 0,
    duplicate_allocated_id_count: 0,
    duplicate_nonce_count: 0,
    missing_target_record_warning_count: 0,
    summary_by_tab: {},
    errors: [],
    warnings: [],
    write_operations_performed: false
  };

  try {
    if (!ss || typeof ss.getSheetByName !== 'function') {
      baseResult.errors.push('INVALID_SPREADSHEET_HANDLE');
      baseResult.blocking_issue_count = baseResult.errors.length;
      return baseResult;
    }

    const allocTabName = baseResult.tab_name;
    const sheet = ss.getSheetByName(allocTabName);
    if (!sheet) {
      baseResult.status = 'INVALID';
      baseResult.errors.push('MISSING_TAB:' + allocTabName);
      baseResult.blocking_issue_count = baseResult.errors.length;
      return baseResult;
    }

    const requiredHeaders = (
      typeof KS_CONFIG !== 'undefined' &&
      KS_CONFIG.REQUIRED_HEADERS &&
      Array.isArray(KS_CONFIG.REQUIRED_HEADERS.IdAllocations)
    )
      ? KS_CONFIG.REQUIRED_HEADERS.IdAllocations
      : ['allocation_id', 'tab_name', 'allocated_id', 'nonce', 'created_at'];

    let headerMap;
    let columnCount;
    try {
      const parsed = ksGetHeaderMap_(sheet, requiredHeaders);
      headerMap = parsed.headerMap;
      columnCount = parsed.columnCount;
    } catch (headerErr) {
      baseResult.status = 'INVALID';
      baseResult.errors.push('INVALID_HEADERS:' + String(headerErr && headerErr.message ? headerErr.message : headerErr));
      baseResult.blocking_issue_count = baseResult.errors.length;
      return baseResult;
    }

    const lastRow = sheet.getLastRow();
    if (lastRow <= 1) {
      baseResult.valid = true;
      baseResult.status = 'EMPTY_VALID';
      baseResult.row_count = 0;
      baseResult.blocking_issue_count = 0;
      return baseResult;
    }

    const rows = sheet.getRange(2, 1, lastRow - 1, columnCount).getValues();
    baseResult.row_count = rows.length;

    const idxAllocId = headerMap['allocation_id'] - 1;
    const idxTabName = headerMap['tab_name'] - 1;
    const idxAllocatedId = headerMap['allocated_id'] - 1;
    const idxNonce = headerMap['nonce'] - 1;
    const idxCreatedAt = headerMap['created_at'] - 1;

    const idPrefixes = (typeof KS_CONFIG !== 'undefined' && KS_CONFIG.ID_PREFIXES) ? KS_CONFIG.ID_PREFIXES : {};
    const businessTxSet = new Set(KS_BUSINESS_TRANSACTION_ALLOCATION_DENYLIST);

    // First pass: frequency counts (never expose raw nonce values in output)
    const allocIdCounts = Object.create(null);
    const allocatedIdCounts = Object.create(null);
    const nonceCounts = Object.create(null);

    for (let i = 0; i < rows.length; i++) {
      const allocId = String(rows[i][idxAllocId] == null ? '' : rows[i][idxAllocId]).trim();
      const allocatedId = String(rows[i][idxAllocatedId] == null ? '' : rows[i][idxAllocatedId]).trim();
      const nonce = String(rows[i][idxNonce] == null ? '' : rows[i][idxNonce]).trim();

      if (allocId) allocIdCounts[allocId] = (allocIdCounts[allocId] || 0) + 1;
      if (allocatedId) allocatedIdCounts[allocatedId] = (allocatedIdCounts[allocatedId] || 0) + 1;
      if (nonce) nonceCounts[nonce] = (nonceCounts[nonce] || 0) + 1;
    }

    Object.keys(allocIdCounts).forEach(k => {
      if (allocIdCounts[k] > 1) baseResult.duplicate_allocation_id_count++;
    });
    Object.keys(allocatedIdCounts).forEach(k => {
      if (allocatedIdCounts[k] > 1) baseResult.duplicate_allocated_id_count++;
    });
    Object.keys(nonceCounts).forEach(k => {
      if (nonceCounts[k] > 1) baseResult.duplicate_nonce_count++;
    });

    // Read-only caches for target sheets, schema primary-key resolution, and primary-key ID sets
    const targetSheetCache = Object.create(null);
    const targetPkCache = Object.create(null);
    const targetIdIndexCache = Object.create(null);

    for (let i = 0; i < rows.length; i++) {
      const rowNum = i + 2;
      const allocId = String(rows[i][idxAllocId] == null ? '' : rows[i][idxAllocId]).trim();
      const targetTab = String(rows[i][idxTabName] == null ? '' : rows[i][idxTabName]).trim();
      const allocatedId = String(rows[i][idxAllocatedId] == null ? '' : rows[i][idxAllocatedId]).trim();
      const nonce = String(rows[i][idxNonce] == null ? '' : rows[i][idxNonce]).trim();
      const createdAtRaw = rows[i][idxCreatedAt];
      const createdAtMissing = (
        createdAtRaw === null ||
        createdAtRaw === undefined ||
        (typeof createdAtRaw === 'string' && createdAtRaw.trim() === '')
      );

      if (targetTab) {
        baseResult.summary_by_tab[targetTab] = (baseResult.summary_by_tab[targetTab] || 0) + 1;
      }

      // 1. Required fields check
      const missingFields = [];
      if (!allocId) missingFields.push('allocation_id');
      if (!targetTab) missingFields.push('tab_name');
      if (!allocatedId) missingFields.push('allocated_id');
      if (!nonce) missingFields.push('nonce');
      if (createdAtMissing) missingFields.push('created_at');
      if (missingFields.length > 0) {
        baseResult.errors.push('ROW_' + rowNum + ':MISSING_REQUIRED_FIELDS:' + missingFields.join(','));
      }

      // 2. Allocation ID format check (Canonical ALLOC-0000001 vs Legacy 10-13 digit epoch)
      if (allocId) {
        const legacyMatch = allocId.match(/^ALLOC-(\d{10,13})$/);
        const canonicalMatch = allocId.match(/^ALLOC-(\d{7,9})$/);
        if (legacyMatch) {
          baseResult.legacy_id_count++;
          baseResult.errors.push(
            'ROW_' + rowNum + ':LEGACY_EPOCH_ALLOCATION_ID:' + ksMaskAllocationIdentifier_(allocId)
          );
        } else if (!canonicalMatch || parseInt(canonicalMatch[1], 10) < 1) {
          baseResult.errors.push(
            'ROW_' + rowNum + ':INVALID_ALLOCATION_ID_FORMAT:' + ksMaskAllocationIdentifier_(allocId)
          );
        }
      }

      // 3. Duplicate checks (never expose raw nonce)
      if (allocId && allocIdCounts[allocId] > 1) {
        baseResult.errors.push(
          'ROW_' + rowNum + ':DUPLICATE_ALLOCATION_ID:' + ksMaskAllocationIdentifier_(allocId)
        );
      }
      if (allocatedId && allocatedIdCounts[allocatedId] > 1) {
        baseResult.errors.push(
          'ROW_' + rowNum + ':DUPLICATE_ALLOCATED_ID:' + ksMaskAllocationIdentifier_(allocatedId)
        );
      }
      if (nonce && nonceCounts[nonce] > 1) {
        baseResult.errors.push('ROW_' + rowNum + ':DUPLICATE_NONCE');
      }

      // 4. Timestamp validity check
      if (!createdAtMissing && !ksIsValidAllocationTimestamp_(createdAtRaw)) {
        baseResult.errors.push('ROW_' + rowNum + ':INVALID_TIMESTAMP');
      }

      // 5. Target tab registration, prefix consistency, business tx gate, and sheet existence
      if (targetTab) {
        const isKnownTab = Object.prototype.hasOwnProperty.call(idPrefixes, targetTab);
        if (!isKnownTab) {
          baseResult.errors.push('ROW_' + rowNum + ':UNKNOWN_TARGET_TAB:' + targetTab);
        } else {
          const expectedPrefix = idPrefixes[targetTab];
          if (allocatedId && !allocatedId.startsWith(expectedPrefix + '-')) {
            baseResult.errors.push(
              'ROW_' + rowNum + ':PREFIX_MISMATCH(tab=' + targetTab + ',expected=' + expectedPrefix + '-)'
            );
          }
        }

        const isBusinessTx = businessTxSet.has(targetTab);
        if (isBusinessTx) {
          baseResult.errors.push(
            'ROW_' + rowNum + ':BUSINESS_TRANSACTION_ALLOCATION_IN_CLEAN_BASELINE:' + targetTab
          );
        }

        if (!Object.prototype.hasOwnProperty.call(targetSheetCache, targetTab)) {
          targetSheetCache[targetTab] = ss.getSheetByName(targetTab);
        }
        const targetSheet = targetSheetCache[targetTab];
        if (!targetSheet) {
          baseResult.errors.push('ROW_' + rowNum + ':MISSING_TARGET_SHEET:' + targetTab);
        } else if (allocatedId && isKnownTab && !isBusinessTx) {
          // 6. Authoritative code-contract primary-key resolution & verification (never treats FKs or bare UNIQUE fields as PKs)
          if (!Object.prototype.hasOwnProperty.call(targetPkCache, targetTab)) {
            targetPkCache[targetTab] = ksResolveTargetPrimaryKeyHeader_(targetTab);
          }
          const pkRes = targetPkCache[targetTab];
          if (!pkRes.ok) {
            baseResult.errors.push(
              'ROW_' + rowNum + ':UNRESOLVED_TARGET_PRIMARY_KEY(tab=' + targetTab + ',reason=' + pkRes.reason + ')'
            );
          } else {
            if (!Object.prototype.hasOwnProperty.call(targetIdIndexCache, targetTab)) {
              try {
                targetIdIndexCache[targetTab] = {
                  ok: true,
                  ids: ksBuildTargetPrimaryKeyIndex_(targetSheet, pkRes.pkHeader),
                  error: null
                };
              } catch (pkIndexErr) {
                targetIdIndexCache[targetTab] = {
                  ok: false,
                  ids: null,
                  error: String(pkIndexErr && pkIndexErr.message ? pkIndexErr.message : pkIndexErr)
                };
              }
            }
            const indexEntry = targetIdIndexCache[targetTab];
            if (!indexEntry.ok) {
              baseResult.errors.push(
                'ROW_' + rowNum + ':TARGET_PRIMARY_KEY_HEADER_INVALID(tab=' + targetTab +
                ',pk=' + pkRes.pkHeader + ',detail=' + indexEntry.error + ')'
              );
            } else if (!indexEntry.ids.has(allocatedId)) {
              // Missing target record alone => Owner-review warning (POL-002: reserved IDs never recycled)
              baseResult.missing_target_record_warning_count++;
              baseResult.warnings.push(
                'ROW_' + rowNum + ':MISSING_TARGET_RECORD_OWNER_REVIEW(tab=' + targetTab +
                ',pk=' + pkRes.pkHeader + ',allocated_id=' + ksMaskAllocationIdentifier_(allocatedId) + ')'
              );
            }
          }
        }
      }
    }

    baseResult.blocking_issue_count = baseResult.errors.length;
    baseResult.valid = (baseResult.errors.length === 0);
    baseResult.status = baseResult.valid ? 'VALID' : 'INVALID';
    return baseResult;
  } catch (err) {
    baseResult.valid = false;
    baseResult.status = 'VERIFICATION_ERROR';
    baseResult.errors.push('VERIFICATION_ERROR:' + String(err && err.message ? err.message : err));
    baseResult.blocking_issue_count = baseResult.errors.length;
    return baseResult;
  }
}

/**
 * Standalone Owner-only read-only IdAllocations integrity check.
 */
function ksVerifyIdAllocationsIntegrity() {
  ksRequireRole_([KS_ROLES.OWNER_ADMIN], 'ksVerifyIdAllocationsIntegrity');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const result = ksValidateIdAllocationsIntegrity_(ss);
  Logger.log('=== ID ALLOCATIONS INTEGRITY AUDIT ===');
  Logger.log(JSON.stringify(result, null, 2));
  return result;
}

/**
 * 4. Read-only Phase H Pre-Go-Live Audit (POL-017).
 * Separates 0-row business transaction table checks from IdAllocations governance integrity validation.
 */
function ksVerifyCleanLiveBaseline() {
  const ctx = ksRequireRole_([KS_ROLES.OWNER_ADMIN], 'ksVerifyCleanLiveBaseline');
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  const dirtyTables = [];
  KS_TRANSACTION_TABLES_TO_VERIFY_CLEAN.forEach(tabName => {
    const sh = ss.getSheetByName(tabName);
    if (!sh) {
      dirtyTables.push({ tab: tabName, issue: 'MISSING_TAB' });
      return;
    }
    const dataRows = Math.max(0, sh.getLastRow() - 1);
    if (dataRows > 0) {
      dirtyTables.push({ tab: tabName, issue: 'NON_EMPTY_ROWS=' + dataRows });
    }
  });

  const idAllocationsIntegrity = ksValidateIdAllocationsIntegrity_(ss);
  const businessTablesClean = (dirtyTables.length === 0);

  const userSheet = ss.getSheetByName(KS_CONFIG.TABS.USERS);
  const activeUserRows = userSheet ? Math.max(0, userSheet.getLastRow() - 1) : 0;

  const isClean = businessTablesClean && (idAllocationsIntegrity.valid === true);
  const report = {
    checked_at: ksNowIso_(),
    checked_by: ctx.user_id,
    clean_transaction_baseline: isClean,
    business_transaction_tables_clean: businessTablesClean,
    id_allocations_integrity: idAllocationsIntegrity,
    configured_users_count: activeUserRows,
    dirty_or_missing_tables: dirtyTables
  };

  Logger.log('=== PHASE H CLEAN BASELINE AUDIT ===');
  Logger.log(JSON.stringify(report, null, 2));
  return report;
}

/**
 * 5. Controlled Test-Data Purger for New Production Copy (POL-017 & POL-018).
 */
function ksPurgeTestRowsForCleanCutover(confirmationPhrase) {
  const ctx = ksRequireRole_([KS_ROLES.OWNER_ADMIN], 'ksPurgeTestRowsForCleanCutover');
  if (confirmationPhrase !== 'RESET_FOR_CLEAN_PRODUCTION_BASELINE') {
    throw new Error('Safety Lock: Pass exact phrase "RESET_FOR_CLEAN_PRODUCTION_BASELINE" to clear test rows.');
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let clearedTabs = 0;

  KS_TRANSACTION_TABLES_TO_VERIFY_CLEAN.forEach(tabName => {
    const sh = ss.getSheetByName(tabName);
    if (!sh) return;
    const lastRow = sh.getLastRow();
    if (lastRow > 1) {
      sh.getRange(2, 1, lastRow - 1, sh.getLastColumn()).clearContent();
      clearedTabs++;
    }
  });

  ['RPT_TrialBalance', 'RPT_StockStatus', 'RPT_SalesAndReceivables'].forEach(rpt => {
    const rSh = ss.getSheetByName(rpt);
    if (rSh && rSh.getLastRow() > 1) {
      rSh.getRange(2, 1, rSh.getLastRow() - 1, rSh.getLastColumn()).clearContent();
    }
  });

  SpreadsheetApp.flush();

  ksLogAudit_('TEST_ROWS_PURGED_FOR_CUTOVER', 'WORKBOOK', ss.getId(), {
    actor_user_id: ctx.user_id,
    field_changed: 'transactional_rows',
    old_value: 'TEST_DATA',
    new_value: '0_ROWS_CLEAN_BASELINE',
    reason: 'Purged ' + clearedTabs + ' tables in new production copy per POL-017',
    approved_by_user_id: ctx.user_id
  });

  Logger.log('Purged test rows across ' + clearedTabs + ' tables.');
  return { success: true, cleared_tables: clearedTabs };
}

/**
 * 6. Generates Section 17 Owner & CA Open-Decisions Sign-Off Register tab.
 */
function ksGenerateSection17DecisionRegister() {
  const ctx = ksRequireRole_([KS_ROLES.OWNER_ADMIN, KS_ROLES.PA], 'ksGenerateSection17DecisionRegister');
  const nowIso = ksNowIso_();

  const decisions = [
    ['DEC-01', 'Business & Legal', 'Confirm legal business name, address, and registration status (proprietorship/partnership/company)', 'OWNER_ADMIN', 'OPEN', ''],
    ['DEC-02', 'Business & Legal', 'Confirm active GST registration status, GSTIN, and GST filing scheme (Regular / Composition / Exempt)', 'OWNER_ADMIN / CA', 'OPEN', ''],
    ['DEC-03', 'Business & Legal', 'Confirm FSSAI license number(s), renewal dates, and factory/warehouse locations', 'OWNER_ADMIN', 'OPEN', ''],
    ['DEC-04', 'Locations & Warehouses', 'Confirm exact list of factories, warehouses, and storage locations', 'OWNER_ADMIN', 'OPEN', ''],
    ['DEC-05', 'Products & SKUs', 'Confirm complete product catalogue (Moong Master, Chana Masala, Jeera, etc.) & retail pack sizes (200g, 500g, 1000g)', 'OWNER_ADMIN', 'OPEN', ''],
    ['DEC-06', 'Products & SKUs', 'Confirm SKU barcodes/EAN codes, shelf-life days per SKU, and label version approval workflow', 'OWNER_ADMIN / QUALITY', 'OPEN', ''],
    ['DEC-07', 'Pricing & Channels', 'Confirm channel-wise price lists (Retail/Field, Distributor, Direct, Online) and credit limit rules', 'OWNER_ADMIN / SALES', 'OPEN', ''],
    ['DEC-08', 'Recipes & Manufacturing', 'Confirm approved recipe versions, standard input-output ratios, and acceptable process loss % thresholds', 'OWNER_ADMIN / PRODUCTION', 'OPEN', ''],
    ['DEC-09', 'Workforce & Payroll', 'Confirm Gig-Worker piece/hourly task rates and supervisor verification cutoff schedule', 'OWNER_ADMIN', 'OPEN', ''],
    ['DEC-10', 'Workforce & Payroll', 'Confirm Fixed-Employee monthly salary structures, overtime rates, and advance recovery rules', 'OWNER_ADMIN', 'OPEN', ''],
    ['DEC-11', 'Accounting & CA', 'Approve final Chart of Accounts codes and mapping for sales, purchases, labour, overheads, cash, and bank', 'CA / OWNER_ADMIN', 'OPEN', ''],
    ['DEC-12', 'Accounting & CA', 'Confirm HSN codes and exact CGST/SGST/IGST rates for each finished SKU and raw material', 'CA', 'OPEN', ''],
    ['DEC-13', 'Accounting & CA', 'Confirm inventory valuation method (FIFO vs Weighted Average) and monthly financial period closing cutoff', 'CA / OWNER_ADMIN', 'OPEN', ''],
    ['DEC-14', 'Opening Cutover', 'Approve verified Opening Stock lots (physical count) and Opening Cash/Bank/Receivable/Payable balances', 'OWNER_ADMIN / CA', 'OPEN', '']
  ];

  ksWriteReportView_(
    'RPT_Section17_OpenDecisions',
    'KAWAD SWAD ERP - SECTION 17 OWNER & CA SIGN-OFF REGISTER',
    [
      ['Blueprint Reference', 'Section 17 (47 Open Decisions Consolidated into 14 Sign-Off Gates)'],
      ['Generated At', nowIso + ' by ' + ctx.user_id],
      ['Rule (POL-016)', 'No tax rate, price, recipe ratio, or opening balance may be assumed without explicit Owner/CA sign-off here.']
    ],
    ['Decision ID', 'Domain', 'Decision / Confirmation Required', 'Sign-Off Authority', 'Status', 'Approved Value / Reference'],
    decisions
  );

  Logger.log('Generated RPT_Section17_OpenDecisions tab.');
}

/**
 * 7. Formal Phase H Owner Go-Live Sign-Off Recorder (GATE-08).
 */
function ksRecordOwnerGoLiveSignOff(backupFileId, caSignOffRef) {
  const ctx = ksRequireRole_([KS_ROLES.OWNER_ADMIN], 'ksRecordOwnerGoLiveSignOff');
  if (!backupFileId || !caSignOffRef) {
    throw new Error('Both backupFileId (from BackupRegister) and caSignOffRef are required before Go-Live sign-off (POL-018).');
  }

  const baseline = ksVerifyCleanLiveBaseline();
  if (!baseline.clean_transaction_baseline) {
    const failureDetails = [];
    if (baseline.dirty_or_missing_tables && baseline.dirty_or_missing_tables.length > 0) {
      failureDetails.push(
        'dirty/missing transaction tables (' +
        baseline.dirty_or_missing_tables.map(t => t.tab + ':' + t.issue).join(', ') +
        ')'
      );
    }
    if (baseline.id_allocations_integrity && !baseline.id_allocations_integrity.valid) {
      const allocErrors = baseline.id_allocations_integrity.errors || [];
      const preview = allocErrors.slice(0, 5).join('; ') + (allocErrors.length > 5 ? '; ...' : '');
      failureDetails.push(
        'IdAllocations integrity failures (' +
        allocErrors.length + ' blocking issue(s): ' + preview + ')'
      );
    }
    throw new Error(
      'GO-LIVE BLOCKED (POL-017): Baseline verification failed due to ' +
      (failureDetails.length > 0 ? failureDetails.join(' AND ') : 'baseline integrity check failure') +
      '. Resolve all blocking issues on a clean 0-row production copy before Go-Live.'
    );
  }

  if (baseline.configured_users_count < 1) {
    throw new Error('GO-LIVE BLOCKED: Populate at least 1 active user in the Users master tab before Go-Live.');
  }

  const auditId = ksLogAudit_('OWNER_GO_LIVE_APPROVED', 'WORKBOOK', 'PRODUCTION_RELEASE_V2', {
    actor_user_id: ctx.user_id,
    field_changed: 'release_status',
    old_value: 'PRE_RELEASE',
    new_value: 'LIVE_APPROVED',
    reason: 'BackupID=' + backupFileId + ' | CA_SignOff=' + caSignOffRef,
    approved_by_user_id: ctx.user_id
  });

  Logger.log('PHASE H GO-LIVE APPROVED! Audit ID: ' + auditId);
  return { success: true, status: 'LIVE_APPROVED', audit_id: auditId };
}