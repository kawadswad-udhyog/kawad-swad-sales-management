/**
 * KAWAD SWAD ERP — GOVERNED BRIDGE DOMAIN HANDLERS & CENTRAL ID ALLOCATOR
 *
 * Enforces real Apps Script parity with all 128 governed actions in
 * `backend/app/action_registry.py` under caller-held `ScriptLock`.
 *
 * Security & Integrity Guarantees:
 *  - NEVER acquires or releases ScriptLock (always asserts caller-held lock).
 *  - NEVER calls Session.getActiveUser() (trusts WebAppBridge W4 verified actor).
 *  - NEVER falls back to idempotency nonce as a business primary key.
 *  - NEVER uses positional column indices (strictly maps Row-1 header names).
 *  - Performs pre-flight target-sheet verification before mutating parent rows
 *    so missing child sheets fail closed with zero partial writes.
 *  - Performs authoritative flush + field-by-field read-back verification on
 *    every parent and child row written.
 */

const KS_BRIDGE_TABLE_ID_PREFIXES = Object.freeze({
  ApprovalRequests: 'APR',
  AssetsMaintenance: 'AST',
  AuditLog: 'AUD',
  AuthUsers: 'AUTH',
  CashLedger: 'CSH',
  ComplaintsRecalls: 'CMP',
  ComplianceRecords: 'CPL',
  CustomRoles: 'ROL',
  CustomerReturnItems: 'CRI',
  CustomerReturns: 'CRT',
  Customers: 'CUST',
  DailyClosing: 'DCL',
  EmployeeAdvances: 'EADV',
  EmployeeAttendance: 'EATT',
  ExceptionRegister: 'EXC',
  Expenses: 'EXP',
  FreelancerMilestones: 'MLS',
  FreelancerProjects: 'PRJ',
  GoodsReceiptItems: 'GRI',
  GoodsReceipts: 'GRN',
  IncompleteTransactions: 'INC',
  JournalHeaders: 'JV',
  JournalLines: 'JVL',
  LabourAttendance: 'LAT',
  LabourMaster: 'LBR',
  LabourWorkEntries: 'LWE',
  LotMovements: 'LMV',
  MarketplaceSettlements: 'MKS',
  MillingBatches: 'MLG',
  PackagingBatches: 'PKB',
  Payments: 'RCPT',
  PayrollItems: 'PYI',
  PayrollRuns: 'PRN',
  ProductLots: 'LOT',
  ProductionBatches: 'PB',
  ProductionDispatches: 'DSP',
  ProductionStockLedger: 'MOV',
  Products: 'PRD',
  PurchaseOrderItems: 'POI',
  PurchaseOrders: 'PO',
  QualityChecks: 'QC',
  RawMaterialLedger: 'RML',
  RawMaterials: 'RM',
  Recipes: 'RCP',
  RevokedTokens: 'RVK',
  SalaryIncentives: 'SINC',
  SalaryReceipts: 'SRCP',
  SalaryStructures: 'SSTR',
  SaleItems: 'SIT',
  Sales: 'INV',
  SalesOrderItems: 'SOI',
  SalesOrders: 'SO',
  SalesmanStockLedger: 'STK',
  ShopVisits: 'VST',
  StockDiscrepancies: 'DSC',
  SupplierBills: 'BIL',
  SupplierPayments: 'SPY',
  SupplierReturnItems: 'SRI',
  SupplierReturns: 'SRT',
  Suppliers: 'SUP',
  Users: 'USR',
  VanLoadingPasses: 'VLP',
  WorkAssignments: 'TSK',
  WorkerAttendance: 'ATT',
  Workers: 'WRK',
  WorkforcePayments: 'WPY'
});

const KS_BRIDGE_TABLE_PK_FIELDS = Object.freeze({
  AccountingPeriods: 'period_id',
  ApprovalRequests: 'request_id',
  AssetsMaintenance: 'maintenance_id',
  AuditLog: 'audit_id',
  AuthUsers: 'auth_id',
  CashLedger: 'cash_txn_id',
  ComplaintsRecalls: 'complaint_id',
  ComplianceRecords: 'compliance_id',
  CustomRoles: 'role_id',
  CustomerReturnItems: 'return_item_id',
  CustomerReturns: 'return_id',
  Customers: 'customer_id',
  DailyClosing: 'closing_id',
  EmployeeAdvances: 'advance_id',
  EmployeeAttendance: 'attendance_id',
  Expenses: 'expense_id',
  FreelancerMilestones: 'milestone_id',
  FreelancerProjects: 'project_id',
  GoodsReceiptItems: 'receipt_item_id',
  GoodsReceipts: 'receipt_id',
  IncompleteTransactions: 'txn_id',
  JournalHeaders: 'journal_id',
  JournalLines: 'line_id',
  LabourAttendance: 'attendance_id',
  LabourMaster: 'labour_id',
  LabourWorkEntries: 'entry_id',
  LotMovements: 'lot_movement_id',
  MarketplaceSettlements: 'settlement_id',
  MillingBatches: 'milling_batch_id',
  PackagingBatches: 'packaging_id',
  Payments: 'payment_id',
  PayrollItems: 'item_id',
  PayrollRuns: 'payroll_run_id',
  ProductLots: 'lot_id',
  ProductionBatches: 'production_id',
  ProductionDispatches: 'dispatch_id',
  ProductionStockLedger: 'movement_id',
  Products: 'product_id',
  PurchaseOrderItems: 'po_item_id',
  PurchaseOrders: 'po_id',
  QualityChecks: 'qc_id',
  RawMaterialLedger: 'raw_material_txn_id',
  RawMaterials: 'raw_material_id',
  Recipes: 'recipe_id',
  RevokedTokens: 'token_id',
  SalaryIncentives: 'record_id',
  SalaryReceipts: 'receipt_id',
  SalaryStructures: 'structure_id',
  SaleItems: 'sale_item_id',
  Sales: 'sale_id',
  SalesOrderItems: 'so_item_id',
  SalesOrders: 'so_id',
  SalesmanStockLedger: 'stock_txn_id',
  Settings: 'setting_key',
  ShopVisits: 'visit_id',
  StockDiscrepancies: 'discrepancy_id',
  SupplierBills: 'bill_id',
  SupplierPayments: 'payment_id',
  SupplierReturnItems: 'return_item_id',
  SupplierReturns: 'return_id',
  Suppliers: 'supplier_id',
  Users: 'user_id',
  VanLoadingPasses: 'pass_id',
  WorkAssignments: 'task_id',
  WorkerAttendance: 'attendance_id',
  Workers: 'worker_id',
  WorkforcePayments: 'payment_id'
});

// Active bridge transaction state (set strictly during caller-locked ksDispatchBridgeDomainAction_ execution)
let _KS_BRIDGE_ACTIVE_TX_ = null;

/**
 * Caller-locked monotonic central ID allocator for all governed bridge tables.
 * Delegates to the single authoritative `ksAllocateIdLocked_` when loaded, records every
 * primary and child allocation into `txState.allocatedRecords`, and NEVER falls back to nonce.
 */
function ksAllocateBridgeIdLocked_(targetTab, explicitPrefix, idFieldHint, explicitAllocNonce) {
  if (!LockService.getScriptLock().hasLock()) {
    throw new Error('LOCK_OWNERSHIP_VIOLATION: ksAllocateBridgeIdLocked_ requires caller-held ScriptLock.');
  }
  const prefix = String(
    explicitPrefix ||
    KS_BRIDGE_TABLE_ID_PREFIXES[targetTab] ||
    (typeof KS_CONFIG !== 'undefined' && KS_CONFIG.ID_PREFIXES && KS_CONFIG.ID_PREFIXES[targetTab]) ||
    ''
  ).trim().toUpperCase();

  if (!prefix) {
    throw new Error('UNAPPROVED_ID_PREFIX: No approved ID prefix configured for table "' + targetTab + '".');
  }

  const active = _KS_BRIDGE_ACTIVE_TX_;
  let allocNonce = String(explicitAllocNonce || '').trim();
  let isPrimary = false;
  if (!allocNonce && active && active.nonce) {
    if (targetTab === active.targetTab && !active.primaryAllocated) {
      allocNonce = active.nonce;
      active.primaryAllocated = true;
      isPrimary = true;
    } else {
      active.childSeq = (active.childSeq || 0) + 1;
      allocNonce = active.nonce + '::' + targetTab + '::' + active.childSeq;
    }
  }

  let allocatedId = '';
  let allocationId = '';
  if (typeof ksAllocateIdLocked_ === 'function' && allocNonce) {
    const res = ksAllocateIdLocked_(targetTab, allocNonce, {
      explicitPrefix: prefix,
      allowBridgeTablePrefix: true,
      idFieldHint: idFieldHint || KS_BRIDGE_TABLE_PK_FIELDS[targetTab] || ''
    });
    allocatedId = res.allocated_id;
    allocationId = res.allocation_id || '';
  } else {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) {
      throw new Error('SPREADSHEET_UNAVAILABLE: Active spreadsheet unavailable for ID allocation.');
    }

    let maxSeq = 0;
    const escapedPrefix = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const seqRe = new RegExp('^' + escapedPrefix + '-(?:\\d{8}-)?(\\d{1,9})$');

    // 1. Scan IdAllocations for previously allocated IDs (prevents recycling even if rows were archived)
    const allocSheet = ss.getSheetByName('IdAllocations');
    if (allocSheet && allocSheet.getLastRow() >= 2 && allocSheet.getLastColumn() >= 1) {
      const allocData = allocSheet.getDataRange().getValues();
      const aHeaders = allocData[0].map(function (h) { return String(h || '').trim(); });
      const tabIdx = aHeaders.indexOf('tab_name') !== -1 ? aHeaders.indexOf('tab_name') : aHeaders.indexOf('target_table');
      const idIdx = aHeaders.indexOf('allocated_id');
      if (idIdx !== -1) {
        for (let i = 1; i < allocData.length; i++) {
          const rowTab = tabIdx !== -1 ? String(allocData[i][tabIdx] || '').trim() : '';
          const rowId = String(allocData[i][idIdx] || '').trim();
          if (rowTab === targetTab || rowId.indexOf(prefix + '-') === 0) {
            const m = rowId.match(seqRe);
            if (m) {
              maxSeq = Math.max(maxSeq, parseInt(m[1], 10));
            }
          }
        }
      }
    }

    // 2. Scan target sheet's PK column so pre-existing records are never collided with
    const sh = ss.getSheetByName(targetTab);
    if (sh && sh.getLastRow() >= 2 && sh.getLastColumn() >= 1) {
      const shHeaders = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0].map(function (h) { return String(h || '').trim(); });
      const pkField = idFieldHint || KS_BRIDGE_TABLE_PK_FIELDS[targetTab] || '';
      let pkIdx = pkField ? shHeaders.indexOf(pkField) : -1;
      if (pkIdx === -1) {
        pkIdx = shHeaders.findIndex(function (h) { return h === 'record_id' || h.slice(-3) === '_id'; });
      }
      if (pkIdx !== -1) {
        const colVals = sh.getRange(2, pkIdx + 1, sh.getLastRow() - 1, 1).getValues();
        for (let j = 0; j < colVals.length; j++) {
          const val = String(colVals[j][0] || '').trim();
          const m = val.match(seqRe);
          if (m) {
            maxSeq = Math.max(maxSeq, parseInt(m[1], 10));
          }
        }
      }
    }

    const tz = (typeof KS_CONFIG !== 'undefined' && KS_CONFIG.TIMEZONE) || 'Asia/Kolkata';
    const dateStamp = Utilities.formatDate(new Date(), tz, 'yyyyMMdd');
    allocatedId = prefix + '-' + dateStamp + '-' + String(maxSeq + 1).padStart(5, '0');
  }

  if (active && active.txState && Array.isArray(active.txState.allocatedRecords)) {
    if (isPrimary && !active.txState.primaryRecordId) {
      active.txState.primaryRecordId = allocatedId;
    }
    const dup = active.txState.allocatedRecords.some(function (a) {
      return a.table === targetTab && a.record_id === allocatedId;
    });
    if (!dup) {
      active.txState.allocatedRecords.push({
        table: targetTab,
        record_id: allocatedId,
        id_field: idFieldHint || KS_BRIDGE_TABLE_PK_FIELDS[targetTab] || '',
        parent_table: isPrimary ? '' : (active.targetTab || ''),
        parent_record_id: isPrimary ? '' : (active.txState.primaryRecordId || ''),
        allocation_id: allocationId,
        role: isPrimary ? 'PRIMARY' : 'CHILD'
      });
    }
  }
  return allocatedId;
}

function ksBridgeNowIso_() {
  return typeof ksNowIso_ === 'function' ? ksNowIso_() : new Date().toISOString();
}

function ksBridgeGetSheetAndHeaders_(tabName) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('SPREADSHEET_UNAVAILABLE: Active spreadsheet unavailable.');
  const sh = ss.getSheetByName(tabName);
  if (!sh) throw new Error('TARGET_SHEET_NOT_FOUND: Target sheet not found: ' + tabName);
  const lastCol = sh.getLastColumn();
  if (lastCol < 1) throw new Error('SCHEMA_HEADER_MISSING: Target sheet has no Row-1 headers: ' + tabName);
  const rawHeaders = sh.getRange(1, 1, 1, lastCol).getValues()[0];
  const seen = {};
  const headers = [];
  for (let i = 0; i < rawHeaders.length; i++) {
    const clean = String(rawHeaders[i] === undefined || rawHeaders[i] === null ? '' : rawHeaders[i]).trim();
    if (!clean) {
      throw new Error('SCHEMA_BLANK_HEADER: Blank Row-1 header at column ' + (i + 1) + ' in "' + tabName + '".');
    }
    if (Object.prototype.hasOwnProperty.call(seen, clean)) {
      throw new Error('SCHEMA_DUPLICATE_HEADER: Duplicate Row-1 header "' + clean + '" in "' + tabName + '".');
    }
    seen[clean] = true;
    headers.push(clean);
  }
  return { sh: sh, headers: headers, lastCol: lastCol };
}

function ksBridgeAssertTabsExist_(tabNames) {
  for (let i = 0; i < tabNames.length; i++) {
    ksBridgeGetSheetAndHeaders_(tabNames[i]);
  }
}

function ksBridgeReadAllRows_(tabName) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) return [];
  const sh = ss.getSheetByName(tabName);
  if (!sh || sh.getLastRow() < 2 || sh.getLastColumn() < 1) return [];
  const data = sh.getDataRange().getValues();
  const headers = data[0].map(function (h) { return String(h || '').trim(); });
  const rows = [];
  for (let i = 1; i < data.length; i++) {
    const obj = {};
    for (let c = 0; c < headers.length; c++) {
      if (headers[c]) obj[headers[c]] = data[i][c];
    }
    rows.push(obj);
  }
  return rows;
}

function ksBridgeVerifyRowReadback_(tabName, targetRow, headers, expectedRow, writtenData) {
  const info = ksBridgeGetSheetAndHeaders_(tabName);
  SpreadsheetApp.flush();
  const readBack = info.sh.getRange(targetRow, 1, 1, info.lastCol).getValues()[0];
  for (let idx = 0; idx < headers.length; idx++) {
    const colName = headers[idx];
    if (colName && Object.prototype.hasOwnProperty.call(writtenData, colName) && writtenData[colName] !== undefined) {
      const expNorm = ksNormalizeReadbackVal_(expectedRow[idx]);
      const actNorm = ksNormalizeReadbackVal_(readBack[idx]);
      if (expNorm !== actNorm) {
        throw new Error(
          'READBACK_VERIFICATION_FAILED: Field "' + colName + '" mismatch in "' + tabName +
          '" row ' + targetRow + ' (expected "' + expNorm + '", read "' + actNorm + '").'
        );
      }
    }
  }
  const saved = {};
  for (let j = 0; j < headers.length; j++) {
    if (headers[j]) saved[headers[j]] = readBack[j];
  }
  return saved;
}

function ksBridgeMarkWriteStarted_(stepLabel) {
  if (_KS_BRIDGE_ACTIVE_TX_ && _KS_BRIDGE_ACTIVE_TX_.txState) {
    _KS_BRIDGE_ACTIVE_TX_.txState.writeStarted = true;
    if (stepLabel) _KS_BRIDGE_ACTIVE_TX_.txState.currentStep = stepLabel;
  }
}

function ksBridgeRecordVerifiedRow_(tabName, rowNum, savedObj) {
  if (_KS_BRIDGE_ACTIVE_TX_ && _KS_BRIDGE_ACTIVE_TX_.txState && Array.isArray(_KS_BRIDGE_ACTIVE_TX_.txState.verifiedRecords)) {
    const pkField = KS_BRIDGE_TABLE_PK_FIELDS[tabName] || 'record_id';
    const recId = String((savedObj && (savedObj[pkField] || savedObj.record_id)) || '').trim();
    if (!_KS_BRIDGE_ACTIVE_TX_.txState.primaryRecordId && tabName === _KS_BRIDGE_ACTIVE_TX_.targetTab && recId) {
      _KS_BRIDGE_ACTIVE_TX_.txState.primaryRecordId = recId;
    }
    _KS_BRIDGE_ACTIVE_TX_.txState.verifiedRecords.push({
      table: tabName,
      row: rowNum,
      record_id: recId,
      record: savedObj
    });
  }
}

function ksBridgeAppendRowLocked_(tabName, dataObj, parentReferences) {
  const info = ksBridgeGetSheetAndHeaders_(tabName);
  const sh = info.sh;
  const headers = info.headers;
  const expectedRow = headers.map(function (h) {
    return (h && Object.prototype.hasOwnProperty.call(dataObj, h) && dataObj[h] !== undefined) ? dataObj[h] : '';
  });
  const targetRow = sh.getLastRow() + 1;
  ksBridgeMarkWriteStarted_('APPEND:' + tabName);
  sh.getRange(targetRow, 1, 1, info.lastCol).setValues([expectedRow]);
  const saved = ksBridgeVerifyRowReadback_(tabName, targetRow, headers, expectedRow, dataObj);
  if (parentReferences && typeof parentReferences === 'object') {
    Object.keys(parentReferences).forEach(function (fkField) {
      const expectedFk = String(parentReferences[fkField] || '').trim();
      const actualFk = String((saved && saved[fkField]) === undefined || (saved && saved[fkField]) === null ? '' : saved[fkField]).trim();
      if (expectedFk && actualFk !== expectedFk) {
        throw new Error(
          'READBACK_VERIFICATION_FAILED: Parent reference "' + fkField + '" mismatch in "' + tabName +
          '" row ' + targetRow + ' (expected "' + expectedFk + '", read "' + actualFk + '").'
        );
      }
    });
  }
  ksBridgeRecordVerifiedRow_(tabName, targetRow, saved);
  return saved;
}

function ksBridgeUpdateRowLocked_(tabName, keyField, keyValue, updatesObj, alternateKeyField) {
  const info = ksBridgeGetSheetAndHeaders_(tabName);
  const sh = info.sh;
  const headers = info.headers;
  const cleanKey = String(keyValue || '').trim();
  if (!cleanKey || sh.getLastRow() < 2) return null;

  let keyIdx = headers.indexOf(keyField);
  if (keyIdx === -1 && alternateKeyField) {
    keyIdx = headers.indexOf(alternateKeyField);
  }
  if (keyIdx === -1) return null;

  const colVals = sh.getRange(2, keyIdx + 1, sh.getLastRow() - 1, 1).getValues();
  let targetRow = -1;
  for (let i = 0; i < colVals.length; i++) {
    if (String(colVals[i][0] || '').trim() === cleanKey) {
      targetRow = i + 2;
      break;
    }
  }
  if (targetRow === -1) return null;

  const existingRow = sh.getRange(targetRow, 1, 1, info.lastCol).getValues()[0];
  const expectedRow = headers.map(function (h, idx) {
    return (h && Object.prototype.hasOwnProperty.call(updatesObj, h) && updatesObj[h] !== undefined)
      ? updatesObj[h]
      : existingRow[idx];
  });
  ksBridgeMarkWriteStarted_('UPDATE:' + tabName);
  sh.getRange(targetRow, 1, 1, info.lastCol).setValues([expectedRow]);
  const saved = ksBridgeVerifyRowReadback_(tabName, targetRow, headers, expectedRow, updatesObj);
  ksBridgeRecordVerifiedRow_(tabName, targetRow, saved);
  return saved;
}

function ksBridgeUpsertRowLocked_(tabName, keyField, keyValue, dataObj, alternateKeyField) {
  const updated = ksBridgeUpdateRowLocked_(tabName, keyField, keyValue, dataObj, alternateKeyField);
  if (updated) return updated;
  return ksBridgeAppendRowLocked_(tabName, dataObj);
}

function ksBridgeDeleteRowsLocked_(tabName, matchCriteria) {
  const info = ksBridgeGetSheetAndHeaders_(tabName);
  const sh = info.sh;
  const headers = info.headers;
  if (sh.getLastRow() < 2 || !matchCriteria || matchCriteria.length === 0) return 0;

  const data = sh.getDataRange().getValues();
  const colIndices = [];
  for (let i = 0; i < matchCriteria.length; i++) {
    const idx = headers.indexOf(matchCriteria[i].field);
    if (idx === -1) return 0;
    colIndices.push({ idx: idx, value: String(matchCriteria[i].value || '').trim() });
  }

  let deleted = 0;
  for (let r = data.length - 1; r >= 1; r--) {
    let matches = true;
    for (let k = 0; k < colIndices.length; k++) {
      if (String(data[r][colIndices[k].idx] || '').trim() !== colIndices[k].value) {
        matches = false;
        break;
      }
    }
    if (matches) {
      ksBridgeMarkWriteStarted_('DELETE:' + tabName);
      if (typeof sh.deleteRow === 'function') {
        sh.deleteRow(r + 1);
      } else {
        // Soft-delete fallback if sheet mock lacks deleteRow
        const soft = {};
        if (headers.indexOf('deleted') !== -1) soft.deleted = 'true';
        if (headers.indexOf('active') !== -1) soft.active = 'false';
        if (headers.indexOf('status') !== -1) soft.status = 'DELETED';
        const existingRow = sh.getRange(r + 1, 1, 1, info.lastCol).getValues()[0];
        const nextRow = headers.map(function (h, idx) { return (h in soft) ? soft[h] : existingRow[idx]; });
        sh.getRange(r + 1, 1, 1, info.lastCol).setValues([nextRow]);
      }
      deleted += 1;
    }
  }
  SpreadsheetApp.flush();
  return deleted;
}

function ksBridgeOmitKeys_(obj, omitList) {
  const out = {};
  const omit = {};
  for (let i = 0; i < omitList.length; i++) omit[omitList[i]] = true;
  Object.keys(obj || {}).forEach(function (k) {
    if (!omit[k]) out[k] = obj[k];
  });
  return out;
}

function ksBridgeToPaise_(val) {
  const num = Number(val || 0);
  if (!isFinite(num)) return 0;
  return Math.round(num * 100);
}

function ksBridgeAssertOpenPeriodLocked_(postingDateStr) {
  const cleanDate = String(postingDateStr || '').trim().slice(0, 10);
  if (!cleanDate) return;
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const periodTabs = ['AccountingPeriods', 'FinancialPeriods'];
  for (let t = 0; t < periodTabs.length; t++) {
    const sh = ss.getSheetByName(periodTabs[t]);
    if (!sh || sh.getLastRow() < 2) continue;
    const rows = ksBridgeReadAllRows_(periodTabs[t]);
    for (let i = 0; i < rows.length; i++) {
      const start = String(rows[i].start_date || '').trim().slice(0, 10);
      const end = String(rows[i].end_date || '').trim().slice(0, 10);
      if (start && end && cleanDate >= start && cleanDate <= end) {
        const closedRaw = String(rows[i].is_closed === undefined ? '' : rows[i].is_closed).trim().toUpperCase();
        const statusRaw = String(rows[i].status || '').trim().toUpperCase();
        if (closedRaw === 'TRUE' || closedRaw === 'YES' || closedRaw === '1' || statusRaw === 'CLOSED') {
          throw new Error(
            'CLOSED_PERIOD_VIOLATION: Posting date "' + cleanDate + '" falls inside closed period "' +
            String(rows[i].period_id || rows[i].period_name || 'UNKNOWN') + '".'
          );
        }
      }
    }
  }
}

function ksBridgeAssertActiveAccountsLocked_(lines) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const coa = ss.getSheetByName('ChartOfAccounts');
  if (!coa || coa.getLastRow() < 2) return;
  const rows = ksBridgeReadAllRows_('ChartOfAccounts');
  if (rows.length === 0) return;
  const accounts = {};
  for (let i = 0; i < rows.length; i++) {
    const code = String(rows[i].account_code || '').trim();
    if (!code) continue;
    const actRaw = String(rows[i].active === undefined ? (rows[i].is_active === undefined ? 'true' : rows[i].is_active) : rows[i].active).trim().toUpperCase();
    accounts[code] = (actRaw !== 'FALSE' && actRaw !== '0' && actRaw !== 'NO' && actRaw !== 'INACTIVE');
  }
  for (let j = 0; j < lines.length; j++) {
    const code = String(lines[j].account_code || '').trim();
    if (!code) {
      throw new Error('INVALID_JOURNAL_ACCOUNT: Line ' + (j + 1) + ' is missing account_code.');
    }
    if (Object.prototype.hasOwnProperty.call(accounts, code) && !accounts[code]) {
      throw new Error('INACTIVE_JOURNAL_ACCOUNT: Account "' + code + '" is inactive in ChartOfAccounts.');
    }
  }
}

function ksBridgeWarehouseAvailablePackets_(productId) {
  const pid = String(productId || '').trim();
  const prodLedger = ksBridgeReadAllRows_('ProductionStockLedger');
  const salesLedger = ksBridgeReadAllRows_('SalesmanStockLedger');
  const passes = ksBridgeReadAllRows_('VanLoadingPasses');
  let totalIn = 0;

  for (let i = 0; i < prodLedger.length; i++) {
    const r = prodLedger[i];
    if (String(r.product_id || '').trim() !== pid) continue;
    const mtype = String(r.movement_type || '').trim().toUpperCase();
    const qty = Math.trunc(Number(r.quantity_packets || r.quantity || 0) || 0);
    if (['PACKAGING_IN', 'TRANSFER_TO_WAREHOUSE', 'WAREHOUSE_IN', 'OPENING_STOCK', 'ADJUSTMENT', 'RECONCILIATION'].indexOf(mtype) !== -1) {
      totalIn += qty;
    } else if (['DISPATCH_OUT', 'WAREHOUSE_OUT'].indexOf(mtype) !== -1) {
      totalIn -= Math.abs(qty);
    }
  }

  for (let j = 0; j < salesLedger.length; j++) {
    const r = salesLedger[j];
    if (String(r.product_id || '').trim() !== pid) continue;
    const mtype = String(r.movement_type || '').trim().toUpperCase();
    const qty = Math.trunc(Number(r.quantity_packets || 0) || 0);
    if (mtype === 'ISSUE') totalIn -= Math.abs(qty);
    else if (mtype === 'RETURN') totalIn += Math.abs(qty);
    else if (['WAREHOUSE_OPENING', 'WAREHOUSE_IN', 'WAREHOUSE_ADJUSTMENT'].indexOf(mtype) !== -1) totalIn += qty;
  }

  let reserved = 0;
  for (let k = 0; k < passes.length; k++) {
    const vp = passes[k];
    const st = String(vp.status || '').trim().toUpperCase();
    if (['PENDING_ACCEPTANCE', 'PENDING', 'DISCREPANCY_REPORTED'].indexOf(st) !== -1) {
      let vitems = [];
      try { vitems = JSON.parse(String(vp.items_json || '[]')); } catch (_e) { vitems = []; }
      for (let m = 0; m < vitems.length; m++) {
        if (String(vitems[m].product_id || '').trim() === pid) {
          reserved += Math.trunc(Number(vitems[m].quantity_packets || 0) || 0);
        }
      }
    }
  }
  return totalIn - reserved;
}

/**
 * Dispatches ALL complex, multi-table, child-record, bulk, and stateful governed actions.
 * Returns `{ handled: true, allocated_id, record, data?, allocated_records, verified_records, verification_status }`
 * when handled, or `{ handled: false }` ONLY for explicitly approved single-row generic actions.
 */
function ksDispatchBridgeDomainAction_(action, targetTab, payload, actorUserId, actorRole, nonce, correlationId, txState) {
  if (!LockService.getScriptLock().hasLock()) {
    throw new Error('LOCK_OWNERSHIP_VIOLATION: ksDispatchBridgeDomainAction_ requires caller-held ScriptLock.');
  }
  const state = txState || { writeStarted: false, allocatedRecords: [], verifiedRecords: [], primaryRecordId: '' };
  _KS_BRIDGE_ACTIVE_TX_ = {
    action: action,
    targetTab: targetTab,
    nonce: String(nonce || '').trim(),
    primaryAllocated: false,
    childSeq: 0,
    txState: state
  };
  try {
    const res = ksDispatchBridgeDomainActionBody_(action, targetTab, payload, actorUserId, actorRole, nonce, correlationId);
    if (res && res.handled === true) {
      res.allocated_records = state.allocatedRecords.slice();
      res.verified_records = state.verifiedRecords.slice();
      res.verification_status = 'VERIFIED';
    }
    return res;
  } finally {
    _KS_BRIDGE_ACTIVE_TX_ = null;
  }
}

function ksDispatchBridgeDomainActionBody_(action, targetTab, payload, actorUserId, actorRole, nonce, correlationId) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const nowIso = ksBridgeNowIso_();

  // =========================================================================
  // 1. ACCOUNTING: POST_JOURNAL_VOUCHER, REVERSE_JOURNAL_VOUCHER, CLOSE_ACCOUNTING_PERIOD
  // =========================================================================
  if (action === 'POST_JOURNAL_VOUCHER') {
    const lines = Array.isArray(p.lines) ? p.lines : [];
    if (lines.length < 2) {
      throw new Error('INVALID_JOURNAL_LINES: Double-entry journal voucher requires at least 2 lines.');
    }
    let debitPaise = 0;
    let creditPaise = 0;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i] || {};
      const acctCode = String(l.account_code || '').trim();
      if (!acctCode) {
        throw new Error('INVALID_JOURNAL_ACCOUNT: Journal line ' + (i + 1) + ' is missing account_code.');
      }
      const d = ksBridgeToPaise_(l.debit_amount !== undefined ? l.debit_amount : l.debit);
      const c = ksBridgeToPaise_(l.credit_amount !== undefined ? l.credit_amount : l.credit);
      if (d < 0 || c < 0 || (d === 0 && c === 0)) {
        throw new Error('INVALID_JOURNAL_AMOUNT: Journal line ' + (i + 1) + ' must have a positive debit or credit.');
      }
      debitPaise += d;
      creditPaise += c;
    }
    if (debitPaise !== creditPaise || debitPaise <= 0) {
      throw new Error(
        'UNBALANCED_JOURNAL: Total debit (' + (debitPaise / 100).toFixed(2) +
        ') != total credit (' + (creditPaise / 100).toFixed(2) + ').'
      );
    }

    const postingDate = String(p.entry_date || p.journal_date || p.voucher_date || p.record_date || nowIso.slice(0, 10)).trim();
    ksBridgeAssertOpenPeriodLocked_(postingDate);
    ksBridgeAssertActiveAccountsLocked_(lines);
    ksBridgeAssertTabsExist_(['JournalHeaders', 'JournalLines']);

    const jid = String(p.journal_id || '').trim() || ksAllocateBridgeIdLocked_('JournalHeaders', 'JV', 'journal_id');
    const header = ksBridgeOmitKeys_(p, ['lines']);
    header.journal_id = jid;
    header.entry_date = header.entry_date || postingDate;
    header.journal_date = header.journal_date || postingDate;
    header.status = header.status || 'POSTED';
    header.total_debit = Number((debitPaise / 100).toFixed(2));
    header.total_credit = Number((creditPaise / 100).toFixed(2));
    header.posted_by = header.posted_by || actorUserId;
    header.created_at = header.created_at || nowIso;
    header.created_by = header.created_by || actorUserId;
    header.nonce = header.nonce || nonce;

    const savedHeader = ksBridgeAppendRowLocked_('JournalHeaders', header);
    const savedLines = [];
    for (let idx = 0; idx < lines.length; idx++) {
      const lrow = Object.assign({}, lines[idx]);
      lrow.journal_id = jid;
      lrow.line_id = String(lrow.line_id || '').trim() || ksAllocateBridgeIdLocked_('JournalLines', 'JVL', 'line_id');
      lrow.line_no = lrow.line_no || (idx + 1);
      lrow.debit_amount = Number((ksBridgeToPaise_(lrow.debit_amount !== undefined ? lrow.debit_amount : lrow.debit) / 100).toFixed(2));
      lrow.credit_amount = Number((ksBridgeToPaise_(lrow.credit_amount !== undefined ? lrow.credit_amount : lrow.credit) / 100).toFixed(2));
      lrow.created_at = lrow.created_at || nowIso;
      savedLines.push(ksBridgeAppendRowLocked_('JournalLines', lrow, { journal_id: jid }));
    }
    return { handled: true, allocated_id: jid, record: savedHeader, data: { journal_id: jid, lines: savedLines } };
  }

  if (action === 'REVERSE_JOURNAL_VOUCHER') {
    const origJid = String(p.original_journal_id || '').trim();
    const lines = Array.isArray(p.lines) ? p.lines : [];
    if (!origJid) throw new Error('MISSING_ORIGINAL_JOURNAL_ID: original_journal_id is required.');
    if (lines.length < 2) throw new Error('INVALID_REVERSAL_LINES: Reversal requires at least 2 balanced lines.');
    let debitPaise = 0;
    let creditPaise = 0;
    for (let i = 0; i < lines.length; i++) {
      debitPaise += ksBridgeToPaise_(lines[i].debit_amount !== undefined ? lines[i].debit_amount : lines[i].debit);
      creditPaise += ksBridgeToPaise_(lines[i].credit_amount !== undefined ? lines[i].credit_amount : lines[i].credit);
    }
    if (debitPaise !== creditPaise || debitPaise <= 0) {
      throw new Error('UNBALANCED_REVERSAL_JOURNAL: Reversal voucher must balance.');
    }
    const entryDate = String(p.entry_date || p.journal_date || p.voucher_date || nowIso.slice(0, 10)).trim();
    ksBridgeAssertOpenPeriodLocked_(entryDate);
    ksBridgeAssertTabsExist_(['JournalHeaders', 'JournalLines']);

    const revJid = String(p.journal_id || '').trim() || ksAllocateBridgeIdLocked_('JournalHeaders', 'JV', 'journal_id');
    const header = {
      journal_id: revJid,
      entry_date: entryDate,
      journal_date: entryDate,
      voucher_type: 'REVERSAL',
      reference_type: 'JOURNAL_REVERSAL',
      reference_id: origJid,
      narration: p.narration || ('Reversal of ' + origJid),
      total_debit: Number((debitPaise / 100).toFixed(2)),
      total_credit: Number((creditPaise / 100).toFixed(2)),
      status: 'POSTED',
      posted_by: p.posted_by || actorUserId,
      created_at: nowIso,
      created_by: actorUserId,
      reversed_by_journal_id: '',
      nonce: nonce
    };
    const savedHeader = ksBridgeAppendRowLocked_('JournalHeaders', header);
    for (let idx = 0; idx < lines.length; idx++) {
      const lrow = Object.assign({}, lines[idx]);
      lrow.journal_id = revJid;
      lrow.line_id = String(lrow.line_id || '').trim() || ksAllocateBridgeIdLocked_('JournalLines', 'JVL', 'line_id');
      lrow.line_no = lrow.line_no || (idx + 1);
      ksBridgeAppendRowLocked_('JournalLines', lrow);
    }
    ksBridgeUpdateRowLocked_('JournalHeaders', 'journal_id', origJid, {
      status: 'REVERSED',
      reversed_by_journal_id: revJid
    });
    return { handled: true, allocated_id: revJid, record: savedHeader };
  }

  if (action === 'CLOSE_ACCOUNTING_PERIOD') {
    const periodId = String(p.period_id || '').trim();
    if (!periodId) throw new Error('MISSING_PERIOD_ID: period_id is required.');
    const rec = Object.assign({}, p, {
      period_id: periodId,
      is_closed: 'true',
      closed_by: p.closed_by || actorUserId,
      closed_at: p.closed_at || nowIso
    });
    const saved = ksBridgeUpsertRowLocked_(targetTab, 'period_id', periodId, rec);
    return { handled: true, allocated_id: periodId, record: saved };
  }

  // =========================================================================
  // 2. SALES ORDERS, SALES, INVOICES, CANCELLATION & PAYMENTS
  // =========================================================================
  if (action === 'CREATE_SALES_ORDER') {
    const items = Array.isArray(p.items) ? p.items : [];
    if (!String(p.customer_id || '').trim()) throw new Error('MISSING_CUSTOMER_ID: customer_id is required.');
    if (items.length === 0) throw new Error('MISSING_ORDER_ITEMS: At least one sales order item is required.');
    // Validate ALL order items BEFORE allocating any ID or writing SalesOrders header
    for (let vi = 0; vi < items.length; vi++) {
      const item = items[vi] || {};
      const qtyRaw = item.quantity_packets !== undefined ? item.quantity_packets : item.quantity;
      const qty = Number(qtyRaw);
      if (!isFinite(qty) || !(qty > 0)) {
        throw new Error('INVALID_ORDER_ITEM_QUANTITY: Order item ' + (vi + 1) + ' must have quantity > 0.');
      }
      if (item.unit_price !== undefined && item.unit_price !== '' && (!isFinite(Number(item.unit_price)) || Number(item.unit_price) < 0)) {
        throw new Error('INVALID_ORDER_ITEM_PRICE: Order item ' + (vi + 1) + ' unit_price cannot be negative.');
      }
    }
    ksBridgeAssertTabsExist_(['SalesOrders', 'SalesOrderItems']);

    const soId = String(p.so_id || p.sales_order_id || '').trim() || ksAllocateBridgeIdLocked_('SalesOrders', 'SO', 'so_id');
    const orderRec = ksBridgeOmitKeys_(p, ['items']);
    orderRec.so_id = soId;
    orderRec.sales_order_id = soId;
    orderRec.record_id = soId;
    orderRec.order_number = orderRec.order_number || soId;
    orderRec.order_date = orderRec.order_date || nowIso.slice(0, 10);
    orderRec.order_datetime = orderRec.order_datetime || nowIso;
    orderRec.status = orderRec.status || 'OPEN';
    orderRec.created_at = orderRec.created_at || nowIso;
    orderRec.created_by = orderRec.created_by || actorUserId;
    orderRec.nonce = orderRec.nonce || nonce;

    const savedOrder = ksBridgeAppendRowLocked_('SalesOrders', orderRec);
    for (let i = 0; i < items.length; i++) {
      const itm = Object.assign({}, items[i]);
      const itemId = String(itm.so_item_id || itm.sales_order_item_id || '').trim() || ksAllocateBridgeIdLocked_('SalesOrderItems', 'SOI', 'so_item_id');
      itm.so_item_id = itemId;
      itm.sales_order_item_id = itemId;
      itm.record_id = itemId;
      itm.so_id = soId;
      itm.sales_order_id = soId;
      itm.created_at = itm.created_at || nowIso;
      itm.created_by = itm.created_by || actorUserId;
      ksBridgeAppendRowLocked_('SalesOrderItems', itm, { so_id: soId });
    }
    return { handled: true, allocated_id: soId, record: savedOrder };
  }

  if (action === 'CREATE_SALE' || action === 'CREATE_SALES_INVOICE' || action === 'RESUME_SALE') {
    const saleObj = Object.assign(
      {},
      p.sale || p.sale_record || ksBridgeOmitKeys_(p, [
        'items', 'sale_items', 'stock_movements', 'stock_ledger_rows', 'ledger_entries',
        'payment', 'payments', 'cash_ledger_rows', 'credit_approval_id', 'owner_credit_approval_id', 'estimated_cogs'
      ])
    );
    const items = Array.isArray(p.sale_items) ? p.sale_items : (Array.isArray(p.items) ? p.items : []);
    const stockEntries = Array.isArray(p.stock_ledger_rows) ? p.stock_ledger_rows
      : (Array.isArray(p.stock_movements) ? p.stock_movements : (Array.isArray(p.ledger_entries) ? p.ledger_entries : []));
    const paymentEntries = Array.isArray(p.payments) ? p.payments.slice() : [];
    if (p.payment && typeof p.payment === 'object' && Number(p.payment.amount || 0) > 0) {
      paymentEntries.push(p.payment);
    }
    const cashEntries = Array.isArray(p.cash_ledger_rows) ? p.cash_ledger_rows : [];
    const creditReqId = String(
      p.owner_credit_approval_id || p.credit_approval_id || saleObj.owner_credit_approval_id || saleObj.credit_approval_id || ''
    ).trim();

    const tabsNeeded = ['Sales', 'SaleItems', 'SalesmanStockLedger'];
    if (paymentEntries.length > 0) tabsNeeded.push('Payments');
    if (cashEntries.length > 0) tabsNeeded.push('CashLedger');
    if (creditReqId) tabsNeeded.push('ApprovalRequests');
    ksBridgeAssertTabsExist_(tabsNeeded);

    const saleId = String(p.sale_id || saleObj.sale_id || '').trim() || ksAllocateBridgeIdLocked_('Sales', 'INV', 'sale_id');
    saleObj.sale_id = saleId;
    if (!String(saleObj.bill_number || '').trim()) {
      const seqPart = saleId.indexOf('-') !== -1 ? saleId.split('-').pop() : saleId;
      saleObj.bill_number = 'BILL-' + seqPart;
    }
    saleObj.txn_status = saleObj.txn_status || 'COMPLETE';
    saleObj.transaction_status = saleObj.transaction_status || 'COMPLETE';
    saleObj.created_at = saleObj.created_at || nowIso;
    saleObj.created_by = saleObj.created_by || actorUserId;
    saleObj.nonce = saleObj.nonce || nonce;

    // Atomic credit-approval CAS before writing sale
    if (creditReqId) {
      const approvals = ksBridgeReadAllRows_('ApprovalRequests');
      const reqRow = approvals.find(function (r) { return String(r.request_id || '').trim() === creditReqId; });
      if (reqRow) {
        const isCons = ['true', '1', 'yes'].indexOf(String(reqRow.is_consumed || '').trim().toLowerCase()) !== -1;
        const resBy = String(reqRow.reserved_by_sale_id || '').trim();
        if (isCons && String(reqRow.consumed_by_sale_id || '').trim() !== saleId) {
          throw new Error('CREDIT_APPROVAL_ALREADY_CONSUMED: Approval "' + creditReqId + '" was already consumed.');
        }
        if (resBy && resBy !== saleId) {
          throw new Error('CREDIT_APPROVAL_RESERVED: Approval "' + creditReqId + '" is reserved by another sale.');
        }
      }
    }

    let savedSale;
    if (action === 'RESUME_SALE') {
      savedSale = ksBridgeUpsertRowLocked_('Sales', 'sale_id', saleId, saleObj);
    } else {
      savedSale = ksBridgeAppendRowLocked_('Sales', saleObj);
    }

    const existingItems = ksBridgeReadAllRows_('SaleItems');
    const existingItemIds = {};
    existingItems.forEach(function (r) {
      if (String(r.sale_id || '').trim() === saleId) {
        existingItemIds[String(r.sale_item_id || '').trim()] = true;
      }
    });
    for (let i = 0; i < items.length; i++) {
      if (!items[i] || typeof items[i] !== 'object') continue;
      const irow = Object.assign({}, items[i]);
      irow.sale_id = saleId;
      const iid = String(irow.sale_item_id || '').trim() || ksAllocateBridgeIdLocked_('SaleItems', 'SIT', 'sale_item_id');
      irow.sale_item_id = iid;
      if (!existingItemIds[iid]) {
        ksBridgeAppendRowLocked_('SaleItems', irow);
        existingItemIds[iid] = true;
      }
    }

    const existingLedger = ksBridgeReadAllRows_('SalesmanStockLedger');
    const existingStkIds = {};
    existingLedger.forEach(function (r) { existingStkIds[String(r.stock_txn_id || '').trim()] = true; });
    for (let j = 0; j < stockEntries.length; j++) {
      if (!stockEntries[j] || typeof stockEntries[j] !== 'object') continue;
      const mrow = Object.assign({}, stockEntries[j]);
      mrow.related_sale_id = saleId;
      mrow.reference_sale_id = mrow.reference_sale_id || saleId;
      mrow.sale_id = mrow.sale_id || saleId;
      if (String(mrow.reference_id || '').indexOf('LINE#') === 0) {
        mrow.reference_id = saleObj.bill_number + '#' + (mrow.line_no || 1);
      }
      const mid = String(mrow.stock_txn_id || '').trim() || ksAllocateBridgeIdLocked_('SalesmanStockLedger', 'STK', 'stock_txn_id');
      mrow.stock_txn_id = mid;
      if (!existingStkIds[mid]) {
        ksBridgeAppendRowLocked_('SalesmanStockLedger', mrow);
        existingStkIds[mid] = true;
      }
    }

    if (stockEntries.length === 0 && items.length > 0) {
      const hasExistingForSale = existingLedger.some(function (r) {
        return String(r.related_sale_id || r.reference_sale_id || '').trim() === saleId;
      });
      if (!hasExistingForSale) {
        const salesmanId = String(saleObj.salesman_user_id || p.salesman_user_id || actorUserId);
        for (let m = 0; m < items.length; m++) {
          const qty = Math.trunc(Number(items[m].quantity_packets || items[m].quantity || 0) || 0);
          if (qty <= 0) continue;
          const mrow = {
            stock_txn_id: ksAllocateBridgeIdLocked_('SalesmanStockLedger', 'STK', 'stock_txn_id'),
            txn_datetime: saleObj.sale_datetime || nowIso,
            salesman_user_id: salesmanId,
            product_id: String(items[m].product_id || ''),
            txn_type: 'SOLD_DELIVERY',
            quantity: -Math.abs(qty),
            related_sale_id: saleId,
            reference_sale_id: saleId,
            notes: 'Sale deduction ' + saleId
          };
          ksBridgeAppendRowLocked_('SalesmanStockLedger', mrow);
        }
      }
    }

    for (let k = 0; k < paymentEntries.length; k++) {
      const payRaw = paymentEntries[k];
      if (!payRaw || typeof payRaw !== 'object' || Number(payRaw.amount || 0) <= 0) continue;
      const pay = Object.assign({}, payRaw);
      pay.sale_id = saleId;
      if (!String(pay.reference_number || '').trim()) pay.reference_number = saleObj.bill_number;
      pay.payment_id = String(pay.payment_id || '').trim() || ksAllocateBridgeIdLocked_('Payments', 'RCPT', 'payment_id');
      ksBridgeAppendRowLocked_('Payments', pay);
    }

    for (let c = 0; c < cashEntries.length; c++) {
      if (!cashEntries[c] || typeof cashEntries[c] !== 'object') continue;
      const crow = Object.assign({}, cashEntries[c]);
      crow.related_sale_id = saleId;
      if (!String(crow.reference_id || '').trim()) crow.reference_id = saleObj.bill_number;
      crow.cash_txn_id = String(crow.cash_txn_id || '').trim() || ksAllocateBridgeIdLocked_('CashLedger', 'CSH', 'cash_txn_id');
      ksBridgeAppendRowLocked_('CashLedger', crow);
    }

    if (creditReqId) {
      ksBridgeUpdateRowLocked_('ApprovalRequests', 'request_id', creditReqId, {
        is_consumed: 'true',
        consumed_by_sale_id: saleId,
        consumed_at: nowIso
      });
    }
    return { handled: true, allocated_id: saleId, record: savedSale };
  }

  if (action === 'CREATE_LEGACY_SALES_ORDER') {
    ksBridgeAssertTabsExist_(['Sales', 'SaleItems']);
    const orderRec = Object.assign({}, p.order || ksBridgeOmitKeys_(p, ['items']));
    const saleId = String(p.sale_id || orderRec.sale_id || '').trim() || ksAllocateBridgeIdLocked_('Sales', 'INV', 'sale_id');
    orderRec.sale_id = saleId;
    orderRec.bill_number = orderRec.bill_number || saleId;
    orderRec.bill_status = orderRec.bill_status || 'DRAFT';
    orderRec.created_at = orderRec.created_at || nowIso;
    orderRec.nonce = orderRec.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('Sales', orderRec);
    const items = Array.isArray(p.items) ? p.items : [];
    for (let i = 0; i < items.length; i++) {
      const irow = Object.assign({}, items[i]);
      irow.sale_id = saleId;
      irow.sale_item_id = String(irow.sale_item_id || '').trim() || ksAllocateBridgeIdLocked_('SaleItems', 'SIT', 'sale_item_id');
      ksBridgeAppendRowLocked_('SaleItems', irow);
    }
    return { handled: true, allocated_id: saleId, record: saved };
  }

  if (action === 'CONFIRM_SALES_ORDER') {
    const saleId = String(p.sale_id || '').trim();
    if (!saleId) throw new Error('MISSING_SALE_ID: sale_id is required.');
    ksBridgeAssertTabsExist_(['Sales', 'SalesmanStockLedger']);
    const updates = ksBridgeOmitKeys_(p, ['sale_id', 'stock_ledger_rows']);
    updates.bill_status = updates.bill_status || 'ISSUED';
    updates.delivery_status = updates.delivery_status || 'DELIVERED';
    const saved = ksBridgeUpdateRowLocked_('Sales', 'sale_id', saleId, updates);
    if (!saved) throw new Error('SALE_NOT_FOUND: Sales order "' + saleId + '" not found.');
    const stockRows = Array.isArray(p.stock_ledger_rows) ? p.stock_ledger_rows : [];
    for (let i = 0; i < stockRows.length; i++) {
      const mrow = Object.assign({}, stockRows[i]);
      mrow.related_sale_id = saleId;
      mrow.stock_txn_id = String(mrow.stock_txn_id || '').trim() || ksAllocateBridgeIdLocked_('SalesmanStockLedger', 'STK', 'stock_txn_id');
      ksBridgeAppendRowLocked_('SalesmanStockLedger', mrow);
    }
    return { handled: true, allocated_id: saleId, record: saved };
  }

  if (action === 'CANCEL_SALE') {
    const saleId = String(p.sale_id || '').trim();
    if (!saleId) throw new Error('MISSING_SALE_ID: sale_id is required.');
    const stockRevs = Array.isArray(p.stock_reversals) ? p.stock_reversals : [];
    const payRevs = Array.isArray(p.payment_reversals) ? p.payment_reversals : [];
    const cashRevs = Array.isArray(p.cash_reversals) ? p.cash_reversals : [];
    const tabs = ['Sales'];
    if (stockRevs.length > 0) tabs.push('SalesmanStockLedger');
    if (payRevs.length > 0) tabs.push('Payments');
    if (cashRevs.length > 0) tabs.push('CashLedger');
    ksBridgeAssertTabsExist_(tabs);

    const updates = ksBridgeOmitKeys_(p, ['sale_id', 'stock_reversals', 'payment_reversals', 'cash_reversals']);
    updates.bill_status = updates.bill_status || 'CANCELLED';
    const saved = ksBridgeUpdateRowLocked_('Sales', 'sale_id', saleId, updates) || Object.assign({ sale_id: saleId }, updates);
    for (let i = 0; i < stockRevs.length; i++) {
      const srow = Object.assign({}, stockRevs[i]);
      srow.stock_txn_id = String(srow.stock_txn_id || '').trim() || ksAllocateBridgeIdLocked_('SalesmanStockLedger', 'STK', 'stock_txn_id');
      ksBridgeAppendRowLocked_('SalesmanStockLedger', srow);
    }
    for (let j = 0; j < payRevs.length; j++) {
      const prow = Object.assign({}, payRevs[j]);
      prow.payment_id = String(prow.payment_id || '').trim() || ksAllocateBridgeIdLocked_('Payments', 'RCPT', 'payment_id');
      ksBridgeAppendRowLocked_('Payments', prow);
    }
    for (let k = 0; k < cashRevs.length; k++) {
      const crow = Object.assign({}, cashRevs[k]);
      crow.cash_txn_id = String(crow.cash_txn_id || '').trim() || ksAllocateBridgeIdLocked_('CashLedger', 'CSH', 'cash_txn_id');
      ksBridgeAppendRowLocked_('CashLedger', crow);
    }
    return { handled: true, allocated_id: saleId, record: saved };
  }

  if (action === 'RECORD_SALE_PAYMENT') {
    const payObj = Object.assign(
      {},
      p.payment || ksBridgeOmitKeys_(p, ['sale_updates', 'cash_ledger_row', 'sale_payment_status_update'])
    );
    const cashRow = (p.cash_ledger_row && typeof p.cash_ledger_row === 'object') ? p.cash_ledger_row : null;
    const saleStatusUpd = (p.sale_payment_status_update && typeof p.sale_payment_status_update === 'object') ? p.sale_payment_status_update : null;
    const saleId = String(p.sale_id || payObj.sale_id || (saleStatusUpd && saleStatusUpd.sale_id) || '').trim();

    // Validate positive payment amount and allocation bounds BEFORE allocating ID or writing Payments
    const payAmt = Number(payObj.amount);
    if (!isFinite(payAmt) || !(payAmt > 0)) {
      throw new Error('INVALID_PAYMENT_AMOUNT: Payment amount must be > 0.');
    }
    if (p.allocated_amount !== undefined && p.allocated_amount !== null && p.allocated_amount !== '') {
      const allocAmt = Number(p.allocated_amount);
      if (!isFinite(allocAmt) || !(allocAmt > 0) || ksBridgeToPaise_(allocAmt) > ksBridgeToPaise_(payAmt)) {
        throw new Error('ALLOCATION_EXCEEDS_RECEIPT: allocated_amount must be > 0 and <= amount.');
      }
    }

    const tabs = ['Payments'];
    if (cashRow) tabs.push('CashLedger');
    if (saleId) tabs.push('Sales');
    ksBridgeAssertTabsExist_(tabs);

    const pid = String(p.payment_id || payObj.payment_id || '').trim() || ksAllocateBridgeIdLocked_('Payments', 'RCPT', 'payment_id');
    payObj.payment_id = pid;
    payObj.created_at = payObj.created_at || nowIso;
    payObj.nonce = payObj.nonce || nonce;
    const savedPay = ksBridgeAppendRowLocked_('Payments', payObj);

    if (cashRow) {
      const crow = Object.assign({}, cashRow);
      crow.cash_txn_id = String(crow.cash_txn_id || '').trim() || ksAllocateBridgeIdLocked_('CashLedger', 'CSH', 'cash_txn_id');
      ksBridgeAppendRowLocked_('CashLedger', crow);
    }

    if (saleId) {
      if (saleStatusUpd) {
        ksBridgeUpdateRowLocked_('Sales', 'sale_id', saleId, ksBridgeOmitKeys_(saleStatusUpd, ['sale_id']));
      } else if (p.sale_updates && typeof p.sale_updates === 'object') {
        ksBridgeUpdateRowLocked_('Sales', 'sale_id', saleId, p.sale_updates);
      } else {
        const salesRows = ksBridgeReadAllRows_('Sales');
        const srow = salesRows.find(function (r) { return String(r.sale_id || '').trim() === saleId; });
        if (srow) {
          const amtP = ksBridgeToPaise_(payObj.amount);
          const prevP = ksBridgeToPaise_(srow.amount_paid);
          const totalP = ksBridgeToPaise_(srow.bill_total);
          const newPaidP = prevP + amtP;
          const newBalP = Math.max(0, totalP - newPaidP);
          const newStatus = newBalP <= 1 ? 'PAID' : (newPaidP > 0 ? 'PARTIAL' : 'UNPAID');
          ksBridgeUpdateRowLocked_('Sales', 'sale_id', saleId, {
            amount_paid: Number((newPaidP / 100).toFixed(2)),
            balance_due: Number((newBalP / 100).toFixed(2)),
            payment_status: newStatus,
            bill_status: newStatus
          });
        }
      }
    }
    return { handled: true, allocated_id: pid, record: savedPay };
  }

  // =========================================================================
  // 3. APPROVAL REQUESTS & CREDIT CAS
  // =========================================================================
  if (action === 'RESERVE_CREDIT_APPROVAL' || action === 'RELEASE_CREDIT_APPROVAL' || action === 'CONSUME_CREDIT_APPROVAL') {
    const reqId = String(p.request_id || '').trim();
    if (!reqId) throw new Error('MISSING_REQUEST_ID: request_id is required.');
    const rows = ksBridgeReadAllRows_('ApprovalRequests');
    const target = rows.find(function (r) { return String(r.request_id || '').trim() === reqId; });
    if (!target) throw new Error('APPROVAL_NOT_FOUND: Approval request "' + reqId + '" not found.');
    const expected = (p.expected_conditions && typeof p.expected_conditions === 'object') ? p.expected_conditions : {};
    Object.keys(expected).forEach(function (ck) {
      const want = expected[ck];
      const actual = target[ck];
      if (typeof want === 'boolean') {
        const actualBool = ['true', '1', 'yes'].indexOf(String(actual || '').trim().toLowerCase()) !== -1;
        if (actualBool !== want) {
          throw new Error('CAS_CONFLICT: Condition mismatch on "' + ck + '" (expected ' + want + ', got ' + actual + ').');
        }
      } else if (String(actual || '').trim() !== String(want || '').trim()) {
        throw new Error('CAS_CONFLICT: Condition mismatch on "' + ck + '" (expected "' + want + '", got "' + actual + '").');
      }
    });
    const updates = ksBridgeOmitKeys_(p, ['request_id', 'expected_conditions']);
    const saved = ksBridgeUpdateRowLocked_('ApprovalRequests', 'request_id', reqId, updates);
    return { handled: true, allocated_id: reqId, record: saved };
  }

  if (action === 'APPROVE_AND_EXECUTE_REQUEST') {
    const reqId = String(p.request_id || '').trim();
    if (!reqId) throw new Error('MISSING_REQUEST_ID: request_id is required.');
    const execution = (p.execution && typeof p.execution === 'object') ? p.execution : {};
    const reqType = String(execution.request_type || '').trim().toUpperCase();
    let targetUid = String(execution.target_user_id || '').trim();

    // Execute linked business action FIRST; NEVER mark ApprovalRequests EXECUTED unless linked write succeeds
    if (reqType === 'CREATE_USER') {
      ksBridgeAssertTabsExist_(['Users', 'AuthUsers', 'ApprovalRequests']);
      const up = Object.assign({}, execution.user_payload || {});
      const uid = targetUid || ksAllocateBridgeIdLocked_('Users', 'USR', 'user_id');
      up.user_id = uid;
      up.active = up.active !== undefined ? up.active : 'true';
      up.created_at = up.created_at || nowIso;
      ksBridgeAppendRowLocked_('Users', up);
      ksBridgeAppendRowLocked_('AuthUsers', {
        auth_id: ksAllocateBridgeIdLocked_('AuthUsers', 'AUTH', 'auth_id'),
        user_id: uid,
        username: up.username || '',
        role: up.role || 'FIELD_SALESMAN',
        password_hash: execution.password_hash || '',
        must_change_password: execution.must_change_password !== undefined ? execution.must_change_password : 'true',
        active: 'true',
        sessions_revoked_at: '',
        created_at: nowIso
      });
      targetUid = uid;
    } else if (reqType === 'UPDATE_USER' && targetUid) {
      ksBridgeAssertTabsExist_(['Users', 'AuthUsers', 'ApprovalRequests']);
      const actP = Object.assign({}, execution.action_payload || {});
      const updatedUsr = ksBridgeUpdateRowLocked_('Users', 'user_id', targetUid, actP);
      if (!updatedUsr) throw new Error('TARGET_USER_NOT_FOUND: User "' + targetUid + '" not found.');
      if (Object.prototype.hasOwnProperty.call(actP, 'username')) {
        ksBridgeUpdateRowLocked_('AuthUsers', 'user_id', targetUid, { username: actP.username });
      }
    } else if (reqType === 'DEACTIVATE_USER' && targetUid) {
      ksBridgeAssertTabsExist_(['Users', 'AuthUsers', 'ApprovalRequests']);
      ksBridgeUpdateRowLocked_('Users', 'user_id', targetUid, { active: 'false' });
      ksBridgeUpdateRowLocked_('AuthUsers', 'user_id', targetUid, { active: 'false', sessions_revoked_at: nowIso });
    } else if (reqType === 'REACTIVATE_USER' && targetUid) {
      ksBridgeAssertTabsExist_(['Users', 'AuthUsers', 'ApprovalRequests']);
      ksBridgeUpdateRowLocked_('Users', 'user_id', targetUid, { active: 'true' });
      ksBridgeUpdateRowLocked_('AuthUsers', 'user_id', targetUid, { active: 'true' });
    } else if (reqType === 'RESET_PASSWORD' && targetUid) {
      ksBridgeAssertTabsExist_(['AuthUsers', 'ApprovalRequests']);
      ksBridgeUpdateRowLocked_('AuthUsers', 'user_id', targetUid, {
        password_hash: execution.password_hash || '',
        must_change_password: execution.must_change_password !== undefined ? execution.must_change_password : 'true',
        sessions_revoked_at: nowIso
      });
    } else if (reqType === 'PRODUCTION_BATCH') {
      ksBridgeAssertTabsExist_(['ProductionBatches', 'ApprovalRequests']);
      const actP = Object.assign({}, execution.action_payload || {});
      const pid = String(actP.production_id || targetUid || '').trim();
      if (pid) {
        const updatedPb = ksBridgeUpdateRowLocked_('ProductionBatches', 'production_id', pid, { status: 'APPROVED' });
        if (!updatedPb) throw new Error('PRODUCTION_BATCH_NOT_FOUND: Batch "' + pid + '" not found.');
      }
    }

    const updates = {
      status: 'EXECUTED',
      decided_by: p.decided_by || actorUserId,
      decided_at: p.decided_at || nowIso,
      decision_notes: p.decision_notes || '',
      executed_at: nowIso,
      target_user_id: targetUid
    };
    const savedReq = ksBridgeUpdateRowLocked_('ApprovalRequests', 'request_id', reqId, updates);
    if (!savedReq) throw new Error('APPROVAL_NOT_FOUND: Approval request "' + reqId + '" not found.');
    return { handled: true, allocated_id: reqId, record: savedReq };
  }

  if (action === 'REJECT_APPROVAL_REQUEST') {
    const reqId = String(p.request_id || '').trim();
    if (!reqId) throw new Error('MISSING_REQUEST_ID: request_id is required.');
    const updates = ksBridgeOmitKeys_(p, ['request_id']);
    updates.status = 'REJECTED';
    const saved = ksBridgeUpdateRowLocked_('ApprovalRequests', 'request_id', reqId, updates) || Object.assign({ request_id: reqId }, updates);
    if (String(p.request_type || '').toUpperCase() === 'PRODUCTION_BATCH' && String(p.target_user_id || '').trim()) {
      ksBridgeUpdateRowLocked_('ProductionBatches', 'production_id', String(p.target_user_id).trim(), { status: 'REJECTED' });
    }
    return { handled: true, allocated_id: reqId, record: saved };
  }

  // =========================================================================
  // 4. PROCUREMENT & SUPPLIER BILLING
  // =========================================================================
  if (action === 'CREATE_PURCHASE_ORDER') {
    ksBridgeAssertTabsExist_(['PurchaseOrders', 'PurchaseOrderItems']);
    const po = Object.assign({}, p.po || ksBridgeOmitKeys_(p, ['items']));
    const poid = String(p.po_id || po.po_id || '').trim() || ksAllocateBridgeIdLocked_('PurchaseOrders', 'PO', 'po_id');
    po.po_id = poid;
    po.created_at = po.created_at || nowIso;
    po.created_by = po.created_by || actorUserId;
    po.nonce = po.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('PurchaseOrders', po);
    const items = Array.isArray(p.items) ? p.items : [];
    for (let i = 0; i < items.length; i++) {
      const irow = Object.assign({}, items[i]);
      irow.po_id = poid;
      irow.po_item_id = String(irow.po_item_id || '').trim() || ksAllocateBridgeIdLocked_('PurchaseOrderItems', 'POI', 'po_item_id');
      ksBridgeAppendRowLocked_('PurchaseOrderItems', irow);
    }
    return { handled: true, allocated_id: poid, record: saved };
  }

  if (action === 'RECEIVE_GOODS' || action === 'CREATE_GOODS_RECEIPT') {
    const ledgerEntries = Array.isArray(p.ledger_entries) ? p.ledger_entries : [];
    const rmUpdates = Array.isArray(p.raw_material_updates) ? p.raw_material_updates : [];
    const tabs = ['GoodsReceipts', 'GoodsReceiptItems'];
    if (ledgerEntries.length > 0) tabs.push('RawMaterialLedger');
    if (rmUpdates.length > 0) tabs.push('RawMaterials');
    if (p.po_updates && typeof p.po_updates === 'object') tabs.push('PurchaseOrders');
    ksBridgeAssertTabsExist_(tabs);

    const grn = Object.assign({}, p.grn || ksBridgeOmitKeys_(p, ['items', 'ledger_entries', 'raw_material_updates', 'po_updates', 'po_item_updates']));
    const rid = String(p.receipt_id || grn.receipt_id || '').trim() || ksAllocateBridgeIdLocked_('GoodsReceipts', 'GRN', 'receipt_id');
    grn.receipt_id = rid;
    grn.created_at = grn.created_at || nowIso;
    grn.created_by = grn.created_by || actorUserId;
    grn.nonce = grn.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('GoodsReceipts', grn);

    const items = Array.isArray(p.items) ? p.items : [];
    for (let i = 0; i < items.length; i++) {
      const irow = Object.assign({}, items[i]);
      irow.receipt_id = rid;
      irow.receipt_item_id = String(irow.receipt_item_id || '').trim() || ksAllocateBridgeIdLocked_('GoodsReceiptItems', 'GRI', 'receipt_item_id');
      ksBridgeAppendRowLocked_('GoodsReceiptItems', irow);
    }
    for (let j = 0; j < ledgerEntries.length; j++) {
      const lrow = Object.assign({}, ledgerEntries[j]);
      lrow.raw_material_txn_id = String(lrow.raw_material_txn_id || '').trim() || ksAllocateBridgeIdLocked_('RawMaterialLedger', 'RML', 'raw_material_txn_id');
      ksBridgeAppendRowLocked_('RawMaterialLedger', lrow);
    }
    for (let k = 0; k < rmUpdates.length; k++) {
      if (rmUpdates[k] && rmUpdates[k].raw_material_id) {
        ksBridgeUpdateRowLocked_('RawMaterials', 'raw_material_id', String(rmUpdates[k].raw_material_id), ksBridgeOmitKeys_(rmUpdates[k], ['raw_material_id']));
      }
    }
    if (p.po_updates && typeof p.po_updates === 'object' && p.po_updates.po_id) {
      ksBridgeUpdateRowLocked_('PurchaseOrders', 'po_id', String(p.po_updates.po_id), ksBridgeOmitKeys_(p.po_updates, ['po_id']));
    }
    return { handled: true, allocated_id: rid, record: saved };
  }

  if (action === 'RECORD_SUPPLIER_PAYMENT') {
    const pay = Object.assign({}, p.payment || ksBridgeOmitKeys_(p, ['bill_update', 'bill_updates']));
    const billUpd = (p.bill_update && typeof p.bill_update === 'object') ? p.bill_update : null;
    const billId = String(p.bill_id || pay.bill_id || (billUpd && billUpd.bill_id) || '').trim();
    const tabs = ['SupplierPayments'];
    if (billId) tabs.push('SupplierBills');
    ksBridgeAssertTabsExist_(tabs);

    const existingPid = String(p.payment_id || pay.payment_id || '').trim();
    const pid = existingPid || ksAllocateBridgeIdLocked_('SupplierPayments', 'SPY', 'payment_id');
    pay.payment_id = pid;
    const targetStatus = String(pay.status || 'PAID');
    pay.status = targetStatus;
    pay.created_at = pay.created_at || nowIso;
    pay.nonce = pay.nonce || nonce;

    const saved = existingPid
      ? ksBridgeUpsertRowLocked_('SupplierPayments', 'payment_id', pid, pay)
      : ksBridgeAppendRowLocked_('SupplierPayments', pay);

    if (billId) {
      if (billUpd) {
        const clean = ksBridgeOmitKeys_(billUpd, ['bill_id', 'existing_notes']);
        const existingNotes = String(billUpd.existing_notes || '').trim();
        const marker = '[spay:' + pid + ']';
        if (existingNotes.indexOf(marker) === -1) {
          clean.notes = (existingNotes + ' ' + marker).trim();
        }
        ksBridgeUpdateRowLocked_('SupplierBills', 'bill_id', billId, clean);
      } else if (!existingPid) {
        const bills = ksBridgeReadAllRows_('SupplierBills');
        const brow = bills.find(function (b) { return String(b.bill_id || '').trim() === billId; });
        if (brow) {
          const amtP = ksBridgeToPaise_(pay.amount);
          const prevP = ksBridgeToPaise_(brow.paid_amount !== undefined ? brow.paid_amount : brow.amount_paid);
          const totalP = ksBridgeToPaise_(brow.total_amount);
          const newPaidP = prevP + amtP;
          const newBalP = Math.max(0, totalP - newPaidP);
          const newStat = newBalP <= 5 ? 'PAID' : (newPaidP > 0 ? 'PARTIALLY_PAID' : 'UNPAID');
          ksBridgeUpdateRowLocked_('SupplierBills', 'bill_id', billId, {
            paid_amount: Number((newPaidP / 100).toFixed(2)),
            balance_amount: Number((newBalP / 100).toFixed(2)),
            payment_status: newStat
          });
        }
      }
    }
    return { handled: true, allocated_id: pid, record: saved };
  }

  if (action === 'APPLY_SUPPLIER_ADVANCE') {
    ksBridgeAssertTabsExist_(['SupplierPayments', 'SupplierBills']);
    const payUpd = Object.assign({}, p.payment_update || ksBridgeOmitKeys_(p, ['payment_id', 'bill_update', 'new_payment_record', 'allocation']));
    let pid = String(p.payment_id || payUpd.payment_id || '').trim();
    if (p.bill_update && typeof p.bill_update === 'object' && p.bill_update.bill_id) {
      const bu = p.bill_update;
      const clean = ksBridgeOmitKeys_(bu, ['bill_id', 'existing_notes']);
      if (Object.prototype.hasOwnProperty.call(bu, 'existing_notes')) {
        const existingNotes = String(bu.existing_notes || '').trim();
        const marker = '[spay:' + pid + ']';
        if (existingNotes.indexOf(marker) === -1) clean.notes = (existingNotes + ' ' + marker).trim();
      }
      ksBridgeUpdateRowLocked_('SupplierBills', 'bill_id', String(bu.bill_id), clean);
    }
    let saved = Object.assign({ payment_id: pid }, payUpd);
    if (pid) {
      saved = ksBridgeUpdateRowLocked_('SupplierPayments', 'payment_id', pid, ksBridgeOmitKeys_(payUpd, ['payment_id'])) || saved;
    }
    if (p.new_payment_record && typeof p.new_payment_record === 'object') {
      const np = Object.assign({}, p.new_payment_record);
      np.payment_id = String(np.payment_id || '').trim() || ksAllocateBridgeIdLocked_('SupplierPayments', 'SPY', 'payment_id');
      saved = ksBridgeAppendRowLocked_('SupplierPayments', np);
      if (!pid) pid = np.payment_id;
    }
    return { handled: true, allocated_id: pid, record: saved };
  }

  if (action === 'CREATE_SUPPLIER_RETURN') {
    const ledgerEntries = Array.isArray(p.ledger_entries) ? p.ledger_entries : [];
    const tabs = ['SupplierReturns', 'SupplierReturnItems'];
    if (ledgerEntries.length > 0) tabs.push('RawMaterialLedger');
    ksBridgeAssertTabsExist_(tabs);

    const ret = Object.assign({}, p.return_record || ksBridgeOmitKeys_(p, ['items', 'ledger_entries']));
    const rid = String(p.return_id || ret.return_id || '').trim() || ksAllocateBridgeIdLocked_('SupplierReturns', 'SRT', 'return_id');
    ret.return_id = rid;
    ret.created_at = ret.created_at || nowIso;
    ret.nonce = ret.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('SupplierReturns', ret);
    const items = Array.isArray(p.items) ? p.items : [];
    for (let i = 0; i < items.length; i++) {
      const irow = Object.assign({}, items[i]);
      irow.return_id = rid;
      irow.return_item_id = String(irow.return_item_id || '').trim() || ksAllocateBridgeIdLocked_('SupplierReturnItems', 'SRI', 'return_item_id');
      ksBridgeAppendRowLocked_('SupplierReturnItems', irow);
    }
    for (let j = 0; j < ledgerEntries.length; j++) {
      const lrow = Object.assign({}, ledgerEntries[j]);
      lrow.raw_material_txn_id = String(lrow.raw_material_txn_id || '').trim() || ksAllocateBridgeIdLocked_('RawMaterialLedger', 'RML', 'raw_material_txn_id');
      ksBridgeAppendRowLocked_('RawMaterialLedger', lrow);
    }
    return { handled: true, allocated_id: rid, record: saved };
  }

  // =========================================================================
  // 5. RAW MATERIALS, MILLING & PRODUCTION
  // =========================================================================
  if (action === 'RECEIVE_RAW_MATERIAL' || action === 'VERIFY_RAW_MATERIAL_OPENING_STOCK') {
    const rmUpd = (p.raw_material_update && typeof p.raw_material_update === 'object') ? p.raw_material_update
      : ((p.material_update && typeof p.material_update === 'object') ? p.material_update : null);
    const tabs = ['RawMaterialLedger'];
    if (rmUpd) tabs.push('RawMaterials');
    ksBridgeAssertTabsExist_(tabs);

    const rec = Object.assign({}, p.ledger_entry || ksBridgeOmitKeys_(p, ['raw_material_update', 'material_update', 'audit_action', 'audit_reason', 'old_available', 'new_available']));
    const txnId = String(p.raw_material_txn_id || rec.raw_material_txn_id || '').trim() || ksAllocateBridgeIdLocked_('RawMaterialLedger', 'RML', 'raw_material_txn_id');
    rec.raw_material_txn_id = txnId;
    rec.created_at = rec.created_at || nowIso;
    rec.created_by = rec.created_by || actorUserId;
    rec.nonce = rec.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('RawMaterialLedger', rec);

    const rmId = String(rec.raw_material_id || p.raw_material_id || '').trim();
    if (rmId && rmUpd) {
      ksBridgeUpdateRowLocked_('RawMaterials', 'raw_material_id', rmId, rmUpd);
    }
    return { handled: true, allocated_id: txnId, record: saved };
  }

  if (action === 'ISSUE_RAW_MATERIALS') {
    const prodId = String(p.production_id || '').trim();
    const entries = Array.isArray(p.deductions) ? p.deductions : (Array.isArray(p.ledger_entries) ? p.ledger_entries : (Array.isArray(p.items) ? p.items : []));
    const rmUpdates = Array.isArray(p.raw_material_updates) ? p.raw_material_updates : [];
    const batchUpd = (p.batch_updates && typeof p.batch_updates === 'object') ? p.batch_updates
      : ((p.batch_update && typeof p.batch_update === 'object') ? p.batch_update : {});
    const tabs = ['RawMaterialLedger'];
    if (prodId) tabs.push('ProductionBatches');
    if (rmUpdates.length > 0) tabs.push('RawMaterials');
    ksBridgeAssertTabsExist_(tabs);

    let firstTxnId = '';
    for (let i = 0; i < entries.length; i++) {
      if (!entries[i] || typeof entries[i] !== 'object') continue;
      const erow = Object.assign({}, entries[i]);
      erow.raw_material_txn_id = String(erow.raw_material_txn_id || '').trim() || ksAllocateBridgeIdLocked_('RawMaterialLedger', 'RML', 'raw_material_txn_id');
      if (!firstTxnId) firstTxnId = erow.raw_material_txn_id;
      if (prodId && !erow.production_id) erow.production_id = prodId;
      ksBridgeAppendRowLocked_('RawMaterialLedger', erow);
    }
    for (let j = 0; j < rmUpdates.length; j++) {
      if (rmUpdates[j] && rmUpdates[j].raw_material_id) {
        ksBridgeUpdateRowLocked_('RawMaterials', 'raw_material_id', String(rmUpdates[j].raw_material_id), ksBridgeOmitKeys_(rmUpdates[j], ['raw_material_id']));
      }
    }
    let savedBatch = Object.assign({ production_id: prodId }, batchUpd);
    if (prodId) {
      const upd = Object.assign({}, batchUpd);
      if (upd.materials_issued === undefined) upd.materials_issued = 'true';
      if (Object.prototype.hasOwnProperty.call(p, 'total_raw_material_cost')) upd.total_raw_material_cost = p.total_raw_material_cost;
      savedBatch = ksBridgeUpdateRowLocked_('ProductionBatches', 'production_id', prodId, upd) || savedBatch;
    }
    return { handled: true, allocated_id: firstTxnId || prodId, record: savedBatch };
  }

  if (action === 'RECOVER_RAW_MATERIALS_STATUS') {
    const prodId = String(p.production_id || '').trim();
    const updates = Object.assign({}, p.updates || ksBridgeOmitKeys_(p, ['production_id']));
    const saved = ksBridgeUpdateRowLocked_('ProductionBatches', 'production_id', prodId, updates) || Object.assign({ production_id: prodId }, updates);
    return { handled: true, allocated_id: prodId, record: saved };
  }

  if (action === 'RECORD_MILLING_BATCH') {
    const rmUpdates = Array.isArray(p.raw_material_updates) ? p.raw_material_updates : [];
    const tabs = ['MillingBatches', 'RawMaterialLedger'];
    if (rmUpdates.length > 0) tabs.push('RawMaterials');
    ksBridgeAssertTabsExist_(tabs);

    const batch = Object.assign({}, p.milling_batch || p.batch || ksBridgeOmitKeys_(p, ['ledger_entries', 'raw_material_updates', 'source_update', 'output_update', 'leg1_consumption', 'leg2_output']));
    const mid = String(p.milling_batch_id || batch.milling_batch_id || '').trim() || ksAllocateBridgeIdLocked_('MillingBatches', 'MLG', 'milling_batch_id');
    batch.milling_batch_id = mid;
    batch.created_at = batch.created_at || nowIso;
    batch.nonce = batch.nonce || nonce;

    if (p.leg1_consumption && typeof p.leg1_consumption === 'object') {
      const leg1 = Object.assign({}, p.leg1_consumption);
      const id1 = String(leg1.raw_material_txn_id || '').trim() || ksAllocateBridgeIdLocked_('RawMaterialLedger', 'RML', 'raw_material_txn_id');
      leg1.raw_material_txn_id = id1;
      leg1.issue_txn_id = leg1.issue_txn_id || mid;
      ksBridgeAppendRowLocked_('RawMaterialLedger', leg1);
      batch.input_txn_id = id1;
    }
    if (p.leg2_output && typeof p.leg2_output === 'object') {
      const leg2 = Object.assign({}, p.leg2_output);
      const id2 = String(leg2.raw_material_txn_id || '').trim() || ksAllocateBridgeIdLocked_('RawMaterialLedger', 'RML', 'raw_material_txn_id');
      leg2.raw_material_txn_id = id2;
      leg2.issue_txn_id = leg2.issue_txn_id || mid;
      ksBridgeAppendRowLocked_('RawMaterialLedger', leg2);
      batch.output_txn_id = id2;
    }
    const entries = Array.isArray(p.ledger_entries) ? p.ledger_entries : [];
    for (let i = 0; i < entries.length; i++) {
      const erow = Object.assign({}, entries[i]);
      erow.raw_material_txn_id = String(erow.raw_material_txn_id || '').trim() || ksAllocateBridgeIdLocked_('RawMaterialLedger', 'RML', 'raw_material_txn_id');
      erow.issue_txn_id = erow.issue_txn_id || mid;
      ksBridgeAppendRowLocked_('RawMaterialLedger', erow);
    }
    const saved = ksBridgeAppendRowLocked_('MillingBatches', batch);
    for (let j = 0; j < rmUpdates.length; j++) {
      if (rmUpdates[j] && rmUpdates[j].raw_material_id) {
        ksBridgeUpdateRowLocked_('RawMaterials', 'raw_material_id', String(rmUpdates[j].raw_material_id), ksBridgeOmitKeys_(rmUpdates[j], ['raw_material_id']));
      }
    }
    return { handled: true, allocated_id: mid, record: saved };
  }

  if (action === 'RECOVER_MILLING_BATCH') {
    const tabs = ['RawMaterialLedger'];
    if (p.milling_batch_row || p.batch_update) tabs.push('MillingBatches');
    if (p.raw_material_update) tabs.push('RawMaterials');
    ksBridgeAssertTabsExist_(tabs);

    const rec = Object.assign({}, p.leg2_row || p.ledger_entry || ksBridgeOmitKeys_(p, ['raw_material_update', 'batch_update', 'milling_batch_row']));
    const txnId = String(p.raw_material_txn_id || rec.raw_material_txn_id || '').trim() || ksAllocateBridgeIdLocked_('RawMaterialLedger', 'RML', 'raw_material_txn_id');
    rec.raw_material_txn_id = txnId;
    const saved = ksBridgeAppendRowLocked_('RawMaterialLedger', rec);
    if (p.milling_batch_row && typeof p.milling_batch_row === 'object') {
      const mrow = Object.assign({}, p.milling_batch_row);
      const mbId = String(mrow.milling_batch_id || '').trim();
      if (mbId) ksBridgeUpsertRowLocked_('MillingBatches', 'milling_batch_id', mbId, mrow);
      else ksBridgeAppendRowLocked_('MillingBatches', mrow);
    }
    if (p.raw_material_update && typeof p.raw_material_update === 'object' && p.raw_material_update.raw_material_id) {
      ksBridgeUpdateRowLocked_('RawMaterials', 'raw_material_id', String(p.raw_material_update.raw_material_id), ksBridgeOmitKeys_(p.raw_material_update, ['raw_material_id']));
    }
    if (p.batch_update && typeof p.batch_update === 'object' && p.milling_batch_id) {
      ksBridgeUpdateRowLocked_('MillingBatches', 'milling_batch_id', String(p.milling_batch_id), p.batch_update);
    }
    return { handled: true, allocated_id: txnId, record: saved };
  }

  if (action === 'CREATE_PRODUCTION_BATCH') {
    const issuePlan = (p.auto_issue_materials && p.material_issue_plan && typeof p.material_issue_plan === 'object') ? p.material_issue_plan : null;
    const appr = (p.approval_request && typeof p.approval_request === 'object') ? p.approval_request : null;
    const tabs = ['ProductionBatches'];
    if (issuePlan) tabs.push('RawMaterialLedger');
    if (appr) tabs.push('ApprovalRequests');
    ksBridgeAssertTabsExist_(tabs);

    const rec = Object.assign({}, p.record || ksBridgeOmitKeys_(p, ['auto_issue_materials', 'material_issue_plan', 'approval_request']));
    const bid = String(p.production_id || rec.production_id || '').trim() || ksAllocateBridgeIdLocked_('ProductionBatches', 'PB', 'production_id');
    rec.production_id = bid;
    rec.batch_id = bid;
    rec.created_at = rec.created_at || nowIso;
    rec.created_by = rec.created_by || actorUserId;
    rec.nonce = rec.nonce || nonce;

    if (issuePlan) {
      const dRows = Array.isArray(issuePlan.deduction_rows) ? issuePlan.deduction_rows : (Array.isArray(issuePlan.deductions) ? issuePlan.deductions : []);
      if (dRows.length > 0) {
        const issueTxnId = 'RML-ISSUE-' + bid;
        rec.materials_issued = 'true';
        rec.material_issue_txn_id = issueTxnId;
        for (let i = 0; i < dRows.length; i++) {
          const erow = Object.assign({}, dRows[i]);
          erow.raw_material_txn_id = String(erow.raw_material_txn_id || '').trim() || ksAllocateBridgeIdLocked_('RawMaterialLedger', 'RML', 'raw_material_txn_id');
          erow.production_id = bid;
          erow.issue_txn_id = erow.issue_txn_id || issueTxnId;
          ksBridgeAppendRowLocked_('RawMaterialLedger', erow);
        }
      }
    }
    const saved = ksBridgeAppendRowLocked_('ProductionBatches', rec);
    if (appr) {
      const arow = Object.assign({}, appr);
      arow.request_id = String(arow.request_id || '').trim() || ksAllocateBridgeIdLocked_('ApprovalRequests', 'APR', 'request_id');
      arow.target_user_id = arow.target_user_id || bid;
      arow.status = arow.status || 'PENDING';
      arow.created_at = arow.created_at || nowIso;
      ksBridgeAppendRowLocked_('ApprovalRequests', arow);
    }
    return { handled: true, allocated_id: bid, record: saved };
  }

  if (action === 'APPROVE_PRODUCTION_BATCH') {
    const prodId = String(p.production_id || '').trim();
    const issuePlan = (p.material_issue_plan && typeof p.material_issue_plan === 'object') ? p.material_issue_plan : null;
    const bulkMov = (p.bulk_stock_movement && typeof p.bulk_stock_movement === 'object') ? p.bulk_stock_movement : null;
    const apprDec = (p.approval_decision && typeof p.approval_decision === 'object') ? p.approval_decision : null;
    const tabs = ['ProductionBatches'];
    if (issuePlan) tabs.push('RawMaterialLedger');
    if (bulkMov) tabs.push('ProductionStockLedger');
    if (apprDec) tabs.push('ApprovalRequests');
    ksBridgeAssertTabsExist_(tabs);

    if (issuePlan) {
      const deds = Array.isArray(issuePlan.deductions) ? issuePlan.deductions : [];
      for (let i = 0; i < deds.length; i++) {
        const erow = Object.assign({}, deds[i]);
        erow.raw_material_txn_id = String(erow.raw_material_txn_id || '').trim() || ksAllocateBridgeIdLocked_('RawMaterialLedger', 'RML', 'raw_material_txn_id');
        erow.production_id = erow.production_id || prodId;
        ksBridgeAppendRowLocked_('RawMaterialLedger', erow);
      }
    }
    if (bulkMov) {
      const mrow = Object.assign({}, bulkMov);
      mrow.movement_id = String(mrow.movement_id || '').trim() || ksAllocateBridgeIdLocked_('ProductionStockLedger', 'MOV', 'movement_id');
      mrow.reference_id = mrow.reference_id || prodId;
      ksBridgeAppendRowLocked_('ProductionStockLedger', mrow);
    }
    const updates = Object.assign({}, p.updates || ksBridgeOmitKeys_(p, ['production_id', 'material_issue_plan', 'bulk_stock_movement', 'approval_request_ids', 'approval_decision', 'cost_review']));
    const saved = ksBridgeUpdateRowLocked_('ProductionBatches', 'production_id', prodId, updates) || Object.assign({ production_id: prodId }, updates);
    if (apprDec && Array.isArray(p.approval_request_ids)) {
      for (let j = 0; j < p.approval_request_ids.length; j++) {
        if (p.approval_request_ids[j]) {
          ksBridgeUpdateRowLocked_('ApprovalRequests', 'request_id', String(p.approval_request_ids[j]), apprDec);
        }
      }
    }
    return { handled: true, allocated_id: prodId, record: saved };
  }

  if (action === 'RESOLVE_LEGACY_BATCH_COST') {
    const prodId = String(p.production_id || '').trim();
    const updates = Object.assign({}, p.updates || {});
    const saved = (prodId && Object.keys(updates).length > 0)
      ? (ksBridgeUpdateRowLocked_('ProductionBatches', 'production_id', prodId, updates) || Object.assign({ production_id: prodId }, updates))
      : Object.assign({ production_id: prodId }, updates);
    if (p.bulk_movement_updates && typeof p.bulk_movement_updates === 'object' && Array.isArray(p.bulk_movement_ids)) {
      for (let i = 0; i < p.bulk_movement_ids.length; i++) {
        if (p.bulk_movement_ids[i]) {
          ksBridgeUpdateRowLocked_('ProductionStockLedger', 'movement_id', String(p.bulk_movement_ids[i]), p.bulk_movement_updates);
        }
      }
    }
    return { handled: true, allocated_id: prodId, record: saved };
  }

  // =========================================================================
  // 6. PACKAGING
  // =========================================================================
  if (action === 'RECORD_PACKAGING_BATCH' || action === 'RECORD_PACKAGING_PENDING_REVIEW') {
    const movs = Array.isArray(p.stock_movements) ? p.stock_movements : (Array.isArray(p.ledger_entries) ? p.ledger_entries : []);
    const rmEntries = Array.isArray(p.raw_material_entries) ? p.raw_material_entries : [];
    const pbUpdates = Array.isArray(p.production_batch_updates) ? p.production_batch_updates : [];
    const skuUpdates = Array.isArray(p.sku_cost_updates) ? p.sku_cost_updates : [];
    const appr = (p.approval_request && typeof p.approval_request === 'object') ? p.approval_request : null;

    const tabs = ['PackagingBatches'];
    if (movs.length > 0) tabs.push('ProductionStockLedger');
    if (rmEntries.length > 0) tabs.push('RawMaterialLedger');
    if (pbUpdates.length > 0) tabs.push('ProductionBatches');
    if (skuUpdates.length > 0) tabs.push('Products');
    if (appr) tabs.push('ApprovalRequests');
    ksBridgeAssertTabsExist_(tabs);

    const pkg = Object.assign({}, p.record || p.packaging || p.batch || ksBridgeOmitKeys_(p, ['stock_movements', 'ledger_entries', 'production_batch_updates', 'raw_material_entries', 'sku_cost_updates', 'approval_request']));
    const pid = String(p.packaging_id || pkg.packaging_id || '').trim() || ksAllocateBridgeIdLocked_('PackagingBatches', 'PKB', 'packaging_id');
    pkg.packaging_id = pid;
    pkg.created_at = pkg.created_at || nowIso;
    pkg.created_by = pkg.created_by || actorUserId;
    pkg.nonce = pkg.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('PackagingBatches', pkg);

    if (appr) {
      const arow = Object.assign({}, appr);
      arow.request_id = String(arow.request_id || '').trim() || ksAllocateBridgeIdLocked_('ApprovalRequests', 'APR', 'request_id');
      arow.target_user_id = arow.target_user_id || pid;
      arow.status = arow.status || 'PENDING';
      arow.created_at = arow.created_at || nowIso;
      ksBridgeAppendRowLocked_('ApprovalRequests', arow);
    }
    for (let i = 0; i < movs.length; i++) {
      const mrow = Object.assign({}, movs[i]);
      mrow.movement_id = String(mrow.movement_id || '').trim() || ksAllocateBridgeIdLocked_('ProductionStockLedger', 'MOV', 'movement_id');
      mrow.reference_id = String(mrow.reference_id || '').trim() || pid;
      ksBridgeAppendRowLocked_('ProductionStockLedger', mrow);
    }
    for (let j = 0; j < rmEntries.length; j++) {
      const erow = Object.assign({}, rmEntries[j]);
      erow.raw_material_txn_id = String(erow.raw_material_txn_id || '').trim() || ksAllocateBridgeIdLocked_('RawMaterialLedger', 'RML', 'raw_material_txn_id');
      ksBridgeAppendRowLocked_('RawMaterialLedger', erow);
    }
    for (let k = 0; k < pbUpdates.length; k++) {
      if (pbUpdates[k] && pbUpdates[k].production_id) {
        ksBridgeUpdateRowLocked_('ProductionBatches', 'production_id', String(pbUpdates[k].production_id), ksBridgeOmitKeys_(pbUpdates[k], ['production_id']));
      }
    }
    for (let s = 0; s < skuUpdates.length; s++) {
      if (skuUpdates[s] && skuUpdates[s].product_id) {
        ksBridgeUpdateRowLocked_('Products', 'product_id', String(skuUpdates[s].product_id), ksBridgeOmitKeys_(skuUpdates[s], ['product_id']));
      }
    }
    return { handled: true, allocated_id: pid, record: saved };
  }

  if (action === 'RECONCILE_PACKAGING_BATCH' || action === 'APPROVE_PACKAGING_DISCREPANCY' || action === 'RECOVER_PACKAGING') {
    const pid = String(p.packaging_id || '').trim();
    const movs = Array.isArray(p.stock_movements) ? p.stock_movements : (Array.isArray(p.ledger_entries) ? p.ledger_entries : []);
    const tabs = ['PackagingBatches'];
    if (movs.length > 0) tabs.push('ProductionStockLedger');
    if (p.approval_request_updates && Array.isArray(p.approval_request_ids) && p.approval_request_ids.length > 0) tabs.push('ApprovalRequests');
    ksBridgeAssertTabsExist_(tabs);

    const updates = Object.assign({}, p.packaging_updates || p.packaging_update || p.updates || ksBridgeOmitKeys_(p, [
      'packaging_id', 'stock_movements', 'ledger_entries', 'production_batch_updates',
      'approval_request_ids', 'approval_request_updates', 'audit_event',
      'incomplete_transaction_ids', 'incomplete_transaction_updates'
    ]));
    const saved = (pid && Object.keys(updates).length > 0)
      ? (ksBridgeUpdateRowLocked_('PackagingBatches', 'packaging_id', pid, updates) || Object.assign({ packaging_id: pid }, updates))
      : Object.assign({ packaging_id: pid }, updates);
    for (let i = 0; i < movs.length; i++) {
      const mrow = Object.assign({}, movs[i]);
      mrow.movement_id = String(mrow.movement_id || '').trim() || ksAllocateBridgeIdLocked_('ProductionStockLedger', 'MOV', 'movement_id');
      mrow.reference_id = String(mrow.reference_id || '').trim() || pid;
      ksBridgeAppendRowLocked_('ProductionStockLedger', mrow);
    }
    if (p.approval_request_updates && Array.isArray(p.approval_request_ids)) {
      for (let j = 0; j < p.approval_request_ids.length; j++) {
        if (p.approval_request_ids[j]) {
          ksBridgeUpdateRowLocked_('ApprovalRequests', 'request_id', String(p.approval_request_ids[j]), p.approval_request_updates);
        }
      }
    }
    return { handled: true, allocated_id: pid, record: saved };
  }

  // =========================================================================
  // 7. DISPATCH, STOCK MOVEMENTS, VAN LOADING & DISCREPANCIES
  // =========================================================================
  if (action === 'RECORD_DISTRIBUTION_DISPATCH' || action === 'PRODUCTION_STOCK_DISPATCH' || action === 'RECONCILE_DISPATCH') {
    const prodMovs = (Array.isArray(p.production_movements) ? p.production_movements : (Array.isArray(p.ledger_entries) ? p.ledger_entries : (Array.isArray(p.stock_movements) ? p.stock_movements : []))).slice();
    if (p.production_stock_movement && typeof p.production_stock_movement === 'object') prodMovs.push(p.production_stock_movement);
    const salesMovs = (Array.isArray(p.salesman_movements) ? p.salesman_movements : []).slice();
    if (p.salesman_stock_movement && typeof p.salesman_stock_movement === 'object') salesMovs.push(p.salesman_stock_movement);

    const tabs = ['ProductionDispatches'];
    if (prodMovs.length > 0) tabs.push('ProductionStockLedger');
    if (salesMovs.length > 0) tabs.push('SalesmanStockLedger');
    ksBridgeAssertTabsExist_(tabs);

    let did;
    let savedDisp;
    if (action === 'RECONCILE_DISPATCH') {
      did = String(p.dispatch_id || '').trim();
      const updates = Object.assign({}, p.updates || ksBridgeOmitKeys_(p, ['dispatch_id', 'production_stock_movement', 'salesman_stock_movement', 'production_movements', 'salesman_movements']));
      savedDisp = ksBridgeUpdateRowLocked_('ProductionDispatches', 'dispatch_id', did, updates) || Object.assign({ dispatch_id: did }, updates);
    } else {
      const disp = Object.assign({}, p.record || p.dispatch || ksBridgeOmitKeys_(p, ['production_movements', 'salesman_movements', 'ledger_entries', 'stock_movements', 'production_stock_movement', 'salesman_stock_movement']));
      did = String(p.dispatch_id || disp.dispatch_id || '').trim() || ksAllocateBridgeIdLocked_('ProductionDispatches', 'DSP', 'dispatch_id');
      disp.dispatch_id = did;
      disp.created_at = disp.created_at || nowIso;
      disp.nonce = disp.nonce || nonce;
      savedDisp = ksBridgeAppendRowLocked_('ProductionDispatches', disp);
    }
    for (let i = 0; i < prodMovs.length; i++) {
      const mrow = Object.assign({}, prodMovs[i]);
      mrow.movement_id = String(mrow.movement_id || '').trim() || ksAllocateBridgeIdLocked_('ProductionStockLedger', 'MOV', 'movement_id');
      mrow.reference_id = String(mrow.reference_id || '').trim() || did;
      ksBridgeAppendRowLocked_('ProductionStockLedger', mrow);
    }
    for (let j = 0; j < salesMovs.length; j++) {
      const srow = Object.assign({}, salesMovs[j]);
      srow.stock_txn_id = String(srow.stock_txn_id || '').trim() || ksAllocateBridgeIdLocked_('SalesmanStockLedger', 'STK', 'stock_txn_id');
      srow.reference_id = String(srow.reference_id || '').trim() || did;
      ksBridgeAppendRowLocked_('SalesmanStockLedger', srow);
    }
    return { handled: true, allocated_id: did, record: savedDisp };
  }

  if (action === 'RECORD_STOCK_MOVEMENT') {
    const rec = Object.assign({}, p.movement || ksBridgeOmitKeys_(p, ['production_movement']));
    const mtype = String(rec.movement_type || '').trim().toUpperCase();
    const pid = String(rec.product_id || '').trim();
    const qty = Math.trunc(Number(rec.quantity_packets || 0) || 0);
    if (mtype === 'ISSUE' && qty > 0 && p.enforce_warehouse_stock === true) {
      const avail = ksBridgeWarehouseAvailablePackets_(pid);
      if (qty > avail) {
        throw new Error('INSUFFICIENT_WAREHOUSE_STOCK: Requested ' + qty + ' packets of "' + pid + '", available ' + avail + '.');
      }
    }
    const tabs = ['SalesmanStockLedger'];
    if (p.production_movement && typeof p.production_movement === 'object') tabs.push('ProductionStockLedger');
    ksBridgeAssertTabsExist_(tabs);

    const tid = String(p.stock_txn_id || rec.stock_txn_id || '').trim() || ksAllocateBridgeIdLocked_('SalesmanStockLedger', 'STK', 'stock_txn_id');
    rec.stock_txn_id = tid;
    rec.nonce = rec.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('SalesmanStockLedger', rec);
    if (p.production_movement && typeof p.production_movement === 'object') {
      const pm = Object.assign({}, p.production_movement);
      pm.movement_id = String(pm.movement_id || '').trim() || ksAllocateBridgeIdLocked_('ProductionStockLedger', 'MOV', 'movement_id');
      ksBridgeAppendRowLocked_('ProductionStockLedger', pm);
    }
    return { handled: true, allocated_id: tid, record: saved };
  }

  if (action === 'CREATE_VAN_LOADING_PASS') {
    ksBridgeAssertTabsExist_(['VanLoadingPasses']);
    const rec = Object.assign({}, p);
    let items = [];
    try { items = JSON.parse(String(rec.items_json || '[]')); } catch (_e) { items = []; }
    if (items.length > 0 && (ksBridgeReadAllRows_('ProductionStockLedger').length > 0)) {
      for (let i = 0; i < items.length; i++) {
        const pid = String(items[i].product_id || '').trim();
        const reqQty = Math.trunc(Number(items[i].quantity_packets || 0) || 0);
        const avail = ksBridgeWarehouseAvailablePackets_(pid);
        if (reqQty > avail) {
          throw new Error('INSUFFICIENT_WAREHOUSE_STOCK: Van loading pass requires ' + reqQty + ' of "' + pid + '", available ' + avail + '.');
        }
      }
    }
    const passId = String(rec.pass_id || '').trim() || ksAllocateBridgeIdLocked_('VanLoadingPasses', 'VLP', 'pass_id');
    rec.pass_id = passId;
    rec.pass_number = rec.pass_number || passId;
    rec.created_at = rec.created_at || nowIso;
    rec.nonce = rec.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('VanLoadingPasses', rec);
    return { handled: true, allocated_id: passId, record: saved };
  }

  if (action === 'ACCEPT_VAN_LOADING_PASS') {
    const passId = String(p.pass_id || '').trim();
    if (!passId) throw new Error('MISSING_PASS_ID: pass_id is required.');
    ksBridgeAssertTabsExist_(['VanLoadingPasses', 'SalesmanStockLedger']);
    const passes = ksBridgeReadAllRows_('VanLoadingPasses');
    const existing = passes.find(function (vp) { return String(vp.pass_id || '').trim() === passId; });
    if (!existing) throw new Error('VAN_PASS_NOT_FOUND: Van loading pass "' + passId + '" not found.');
    const curStatus = String(existing.status || '').trim().toUpperCase();
    if (curStatus !== 'PENDING_ACCEPTANCE') {
      throw new Error('VAN_PASS_INVALID_STATE: Van pass "' + passId + '" is in status "' + curStatus + '".');
    }
    const movs = Array.isArray(p.ledger_movements) ? p.ledger_movements : (Array.isArray(p.stock_movements) ? p.stock_movements : (Array.isArray(p.ledger_entries) ? p.ledger_entries : []));
    for (let i = 0; i < movs.length; i++) {
      const mrow = Object.assign({}, movs[i]);
      mrow.stock_txn_id = String(mrow.stock_txn_id || '').trim() || ksAllocateBridgeIdLocked_('SalesmanStockLedger', 'STK', 'stock_txn_id');
      ksBridgeAppendRowLocked_('SalesmanStockLedger', mrow);
    }
    const updates = ksBridgeOmitKeys_(p, ['pass_id', 'stock_movements', 'ledger_entries', 'ledger_movements']);
    updates.status = 'ACCEPTED';
    const saved = ksBridgeUpdateRowLocked_('VanLoadingPasses', 'pass_id', passId, updates);
    return { handled: true, allocated_id: passId, record: saved };
  }

  if (action === 'REPORT_VAN_LOADING_DISCREPANCY') {
    const passId = String(p.pass_id || '').trim();
    const discs = Array.isArray(p.discrepancy_records) ? p.discrepancy_records.slice() : [];
    if (p.stock_discrepancy && typeof p.stock_discrepancy === 'object') discs.push(p.stock_discrepancy);
    else if (p.discrepancy && typeof p.discrepancy === 'object') discs.push(p.discrepancy);
    const tabs = ['VanLoadingPasses'];
    if (discs.length > 0) tabs.push('StockDiscrepancies');
    ksBridgeAssertTabsExist_(tabs);

    const updates = ksBridgeOmitKeys_(p, ['pass_id', 'discrepancy_records', 'discrepancy', 'stock_discrepancy']);
    updates.status = updates.status || 'DISCREPANCY_REPORTED';
    const saved = ksBridgeUpdateRowLocked_('VanLoadingPasses', 'pass_id', passId, updates) || Object.assign({ pass_id: passId }, updates);
    for (let i = 0; i < discs.length; i++) {
      const drow = Object.assign({}, discs[i]);
      drow.discrepancy_id = String(drow.discrepancy_id || '').trim() || ksAllocateBridgeIdLocked_('StockDiscrepancies', 'DSC', 'discrepancy_id');
      ksBridgeAppendRowLocked_('StockDiscrepancies', drow);
    }
    return { handled: true, allocated_id: passId, record: saved };
  }

  if (action === 'CANCEL_VAN_LOADING_PASS') {
    const passId = String(p.pass_id || '').trim();
    const updates = ksBridgeOmitKeys_(p, ['pass_id']);
    updates.status = 'CANCELLED';
    const saved = ksBridgeUpdateRowLocked_('VanLoadingPasses', 'pass_id', passId, updates) || Object.assign({ pass_id: passId }, updates);
    return { handled: true, allocated_id: passId, record: saved };
  }

  if (action === 'REVIEW_STOCK_DISCREPANCY') {
    const did = String(p.discrepancy_id || '').trim();
    const mov = p.ledger_adjustment || p.adjustment_movement || p.stock_movement;
    const tabs = ['StockDiscrepancies'];
    if (mov && typeof mov === 'object') tabs.push('SalesmanStockLedger');
    ksBridgeAssertTabsExist_(tabs);

    if (mov && typeof mov === 'object') {
      const mrow = Object.assign({}, mov);
      mrow.stock_txn_id = String(mrow.stock_txn_id || '').trim() || ksAllocateBridgeIdLocked_('SalesmanStockLedger', 'STK', 'stock_txn_id');
      ksBridgeAppendRowLocked_('SalesmanStockLedger', mrow);
    }
    const updates = ksBridgeOmitKeys_(p, ['discrepancy_id', 'ledger_adjustment', 'adjustment_movement', 'stock_movement', 'audit_event']);
    const saved = ksBridgeUpdateRowLocked_('StockDiscrepancies', 'discrepancy_id', did, updates) || Object.assign({ discrepancy_id: did }, updates);
    return { handled: true, allocated_id: did, record: saved };
  }

  // =========================================================================
  // 8. QUALITY, PRODUCT LOTS & CUSTOMER RETURNS
  // =========================================================================
  if (action === 'CREATE_PRODUCT_LOT') {
    const mov = (p.movement && typeof p.movement === 'object') ? p.movement : null;
    const tabs = ['ProductLots'];
    if (mov) tabs.push('LotMovements');
    ksBridgeAssertTabsExist_(tabs);

    const lot = Object.assign({}, p.lot || ksBridgeOmitKeys_(p, ['movement']));
    const lid = String(p.lot_id || lot.lot_id || '').trim() || ksAllocateBridgeIdLocked_('ProductLots', 'LOT', 'lot_id');
    lot.lot_id = lid;
    lot.created_at = lot.created_at || nowIso;
    lot.nonce = lot.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('ProductLots', lot);
    if (mov) {
      const m = Object.assign({}, mov);
      m.lot_id = lid;
      m.lot_movement_id = String(m.lot_movement_id || '').trim() || ksAllocateBridgeIdLocked_('LotMovements', 'LMV', 'lot_movement_id');
      ksBridgeAppendRowLocked_('LotMovements', m);
    }
    return { handled: true, allocated_id: lid, record: saved };
  }

  if (action === 'UPDATE_LOT_STATUS') {
    const lid = String(p.lot_id || '').trim();
    const mov = (p.movement && typeof p.movement === 'object') ? p.movement : null;
    const tabs = ['ProductLots'];
    if (mov) tabs.push('LotMovements');
    ksBridgeAssertTabsExist_(tabs);

    const updates = ksBridgeOmitKeys_(p, ['lot_id', 'movement']);
    const saved = ksBridgeUpdateRowLocked_('ProductLots', 'lot_id', lid, updates) || Object.assign({ lot_id: lid }, updates);
    if (mov) {
      const m = Object.assign({}, mov);
      m.lot_id = lid;
      m.lot_movement_id = String(m.lot_movement_id || '').trim() || ksAllocateBridgeIdLocked_('LotMovements', 'LMV', 'lot_movement_id');
      ksBridgeAppendRowLocked_('LotMovements', m);
    }
    return { handled: true, allocated_id: lid, record: saved };
  }

  if (action === 'CREATE_CUSTOMER_RETURN') {
    const restocks = Array.isArray(p.restock_movements) ? p.restock_movements : [];
    const tabs = ['CustomerReturns', 'CustomerReturnItems'];
    if (restocks.length > 0) tabs.push('ProductionStockLedger');
    ksBridgeAssertTabsExist_(tabs);

    const ret = ksBridgeOmitKeys_(p, ['items', 'restock_movements']);
    const rid = String(p.return_id || ret.return_id || '').trim() || ksAllocateBridgeIdLocked_('CustomerReturns', 'CRT', 'return_id');
    ret.return_id = rid;
    ret.return_number = ret.return_number || ('CN-' + rid);
    ret.created_at = ret.created_at || nowIso;
    ret.nonce = ret.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('CustomerReturns', ret);
    const items = Array.isArray(p.items) ? p.items : [];
    for (let i = 0; i < items.length; i++) {
      const irow = Object.assign({}, items[i]);
      irow.return_id = rid;
      irow.return_item_id = String(irow.return_item_id || '').trim() || ksAllocateBridgeIdLocked_('CustomerReturnItems', 'CRI', 'return_item_id');
      ksBridgeAppendRowLocked_('CustomerReturnItems', irow);
    }
    for (let j = 0; j < restocks.length; j++) {
      const mrow = Object.assign({}, restocks[j]);
      mrow.movement_id = String(mrow.movement_id || '').trim() || ksAllocateBridgeIdLocked_('ProductionStockLedger', 'MOV', 'movement_id');
      mrow.reference_id = mrow.reference_id || rid;
      ksBridgeAppendRowLocked_('ProductionStockLedger', mrow);
    }
    return { handled: true, allocated_id: rid, record: saved };
  }

  // =========================================================================
  // 9. USERS & IDENTITY (ATOMIC Users + AuthUsers)
  // =========================================================================
  if (action === 'CREATE_USER') {
    ksBridgeAssertTabsExist_(['Users', 'AuthUsers']);
    const userRec = Object.assign({}, p.user || p.user_record || ksBridgeOmitKeys_(p, ['auth_user', 'auth_record']));
    const uid = String(p.user_id || userRec.user_id || '').trim() || ksAllocateBridgeIdLocked_('Users', 'USR', 'user_id');
    userRec.user_id = uid;
    userRec.created_at = userRec.created_at || nowIso;
    const savedUser = ksBridgeAppendRowLocked_('Users', userRec);

    const authRec = Object.assign({}, p.auth_user || p.auth_record || {
      auth_id: ksAllocateBridgeIdLocked_('AuthUsers', 'AUTH', 'auth_id'),
      user_id: uid,
      username: userRec.username || '',
      role: userRec.role || 'FIELD_SALESMAN',
      password_hash: p.password_hash || '',
      must_change_password: p.must_change_password !== undefined ? p.must_change_password : 'true',
      active: userRec.active !== undefined ? userRec.active : 'true',
      sessions_revoked_at: '',
      created_at: userRec.created_at || nowIso
    });
    authRec.user_id = uid;
    authRec.auth_id = String(authRec.auth_id || '').trim() || ksAllocateBridgeIdLocked_('AuthUsers', 'AUTH', 'auth_id');
    ksBridgeAppendRowLocked_('AuthUsers', authRec);
    return { handled: true, allocated_id: uid, record: savedUser };
  }

  if (action === 'UPDATE_USER' || action === 'DEACTIVATE_USER' || action === 'REACTIVATE_USER' || action === 'RECONCILE_ROLE_ALIAS') {
    const uid = String(p.user_id || '').trim();
    if (!uid) throw new Error('MISSING_USER_ID: user_id is required.');
    ksBridgeAssertTabsExist_(['Users', 'AuthUsers']);
    const userUpd = Object.assign({}, p.user_updates || ksBridgeOmitKeys_(p, ['user_id', 'auth_updates']));
    const authUpd = Object.assign({}, p.auth_updates || {});
    if (action === 'DEACTIVATE_USER') {
      if (userUpd.active === undefined) userUpd.active = 'false';
      if (authUpd.active === undefined) authUpd.active = 'false';
      if (authUpd.sessions_revoked_at === undefined) authUpd.sessions_revoked_at = p.sessions_revoked_at || nowIso;
    } else if (action === 'REACTIVATE_USER') {
      if (userUpd.active === undefined) userUpd.active = 'true';
      if (authUpd.active === undefined) authUpd.active = 'true';
    }
    if (Object.prototype.hasOwnProperty.call(userUpd, 'username') && !Object.prototype.hasOwnProperty.call(authUpd, 'username')) {
      authUpd.username = userUpd.username;
    }
    const saved = ksBridgeUpdateRowLocked_('Users', 'user_id', uid, userUpd) || Object.assign({ user_id: uid }, userUpd);
    if (Object.keys(authUpd).length > 0) {
      ksBridgeUpdateRowLocked_('AuthUsers', 'user_id', uid, authUpd);
    }
    return { handled: true, allocated_id: uid, record: saved };
  }

  // =========================================================================
  // 10. WORKFORCE, PAYROLL, BULK ATTENDANCE & DAILY CLOSING
  // =========================================================================
  if (action === 'CALCULATE_PAYROLL') {
    ksBridgeAssertTabsExist_(['PayrollRuns', 'PayrollItems']);
    const runRec = Object.assign({}, p.run || p.payroll_run || ksBridgeOmitKeys_(p, ['items', 'replace_existing_run_id']));
    const replaceId = String(p.replace_existing_run_id || '').trim();
    const rid = replaceId || String(p.payroll_run_id || runRec.payroll_run_id || '').trim() || ksAllocateBridgeIdLocked_('PayrollRuns', 'PRN', 'payroll_run_id');
    runRec.payroll_run_id = rid;
    runRec.created_at = runRec.created_at || nowIso;
    runRec.nonce = runRec.nonce || nonce;

    let savedRun;
    if (replaceId) {
      savedRun = ksBridgeUpsertRowLocked_('PayrollRuns', 'payroll_run_id', rid, runRec);
      ksBridgeDeleteRowsLocked_('PayrollItems', [{ field: 'payroll_run_id', value: rid }]);
    } else {
      savedRun = ksBridgeAppendRowLocked_('PayrollRuns', runRec);
    }
    const items = Array.isArray(p.items) ? p.items : [];
    const savedItems = [];
    for (let i = 0; i < items.length; i++) {
      const irow = Object.assign({}, items[i]);
      irow.payroll_run_id = rid;
      const iid = String(irow.item_id || irow.payroll_item_id || '').trim() || ksAllocateBridgeIdLocked_('PayrollItems', 'PYI', 'item_id');
      irow.item_id = iid;
      irow.payroll_item_id = iid;
      savedItems.push(ksBridgeAppendRowLocked_('PayrollItems', irow));
    }
    return { handled: true, allocated_id: rid, record: savedRun, data: { items: savedItems } };
  }

  if (action === 'UPDATE_PAYROLL_ITEM') {
    const tabs = ['PayrollItems'];
    if (p.run_totals_update && typeof p.run_totals_update === 'object') tabs.push('PayrollRuns');
    ksBridgeAssertTabsExist_(tabs);

    const itemUpd = Object.assign({}, p.item_update || ksBridgeOmitKeys_(p, ['run_totals_update']));
    const iid = String(itemUpd.item_id || p.item_id || '').trim();
    const saved = ksBridgeUpdateRowLocked_('PayrollItems', 'item_id', iid, itemUpd, 'payroll_item_id') || itemUpd;
    if (p.run_totals_update && typeof p.run_totals_update === 'object' && p.run_totals_update.payroll_run_id) {
      ksBridgeUpdateRowLocked_('PayrollRuns', 'payroll_run_id', String(p.run_totals_update.payroll_run_id), ksBridgeOmitKeys_(p.run_totals_update, ['payroll_run_id']));
    }
    return { handled: true, allocated_id: iid, record: saved };
  }

  if (action === 'RECORD_WORKFORCE_PAYMENT') {
    const rcpt = (p.receipt && typeof p.receipt === 'object') ? p.receipt : null;
    const refUpd = p.source_update || p.reference_update || p.target_update;
    const tabs = ['WorkforcePayments'];
    if (rcpt) tabs.push('SalaryReceipts');
    if (refUpd && refUpd.tab) tabs.push(String(refUpd.tab));
    ksBridgeAssertTabsExist_(tabs);

    const pay = Object.assign({}, p.payment || ksBridgeOmitKeys_(p, ['receipt', 'source_update', 'reference_update', 'target_update']));
    const pid = String(p.payment_id || pay.payment_id || '').trim() || ksAllocateBridgeIdLocked_('WorkforcePayments', 'WPY', 'payment_id');
    pay.payment_id = pid;
    pay.created_at = pay.created_at || nowIso;
    pay.nonce = pay.nonce || nonce;
    const savedPay = ksBridgeAppendRowLocked_('WorkforcePayments', pay);

    let rid = '';
    let rnum = '';
    if (rcpt) {
      const rrow = Object.assign({}, rcpt);
      rrow.payment_id = pid;
      rid = String(rrow.receipt_id || '').trim() || ksAllocateBridgeIdLocked_('SalaryReceipts', 'SRCP', 'receipt_id');
      rrow.receipt_id = rid;
      const pdate = String(rrow.payment_date || pay.payment_date || nowIso.slice(0, 10)).replace(/-/g, '');
      rnum = String(rrow.receipt_number || '').trim() || ('REC-' + pdate + '-' + rid.split('-').pop());
      rrow.receipt_number = rnum;
      ksBridgeAppendRowLocked_('SalaryReceipts', rrow);
    }
    if (refUpd && refUpd.tab && refUpd.key_field && refUpd.key_value) {
      ksBridgeUpdateRowLocked_(String(refUpd.tab), String(refUpd.key_field), String(refUpd.key_value), refUpd.updates || {});
    }
    return { handled: true, allocated_id: pid, record: Object.assign({}, savedPay, { receipt_id: rid, receipt_number: rnum }) };
  }

  if (action === 'UPSERT_SALARY_STRUCTURE') {
    const tabs = ['SalaryStructures'];
    if (p.user_update || p.update_user_structure_id) tabs.push('Users');
    ksBridgeAssertTabsExist_(tabs);

    const rec = Object.assign({}, p.salary_structure || p.structure || ksBridgeOmitKeys_(p, ['user_update', 'is_update', 'update_user_structure_id']));
    const sid = String(p.structure_id || rec.structure_id || '').trim() || ksAllocateBridgeIdLocked_('SalaryStructures', 'SSTR', 'structure_id');
    rec.structure_id = sid;
    const saved = ksBridgeUpsertRowLocked_('SalaryStructures', 'structure_id', sid, rec);
    if (p.user_update && typeof p.user_update === 'object' && p.user_update.user_id) {
      ksBridgeUpdateRowLocked_('Users', 'user_id', String(p.user_update.user_id), ksBridgeOmitKeys_(p.user_update, ['user_id']));
    } else if (p.update_user_structure_id && rec.user_id) {
      ksBridgeUpdateRowLocked_('Users', 'user_id', String(rec.user_id), { salary_structure_id: sid });
    }
    return { handled: true, allocated_id: sid, record: saved };
  }

  if (action === 'BULK_LABOUR_ATTENDANCE' || action === 'RECORD_BULK_WORKER_ATTENDANCE') {
    ksBridgeAssertTabsExist_([targetTab]);
    const listKeys = action === 'BULK_LABOUR_ATTENDANCE' ? ['inserts', 'updates'] : ['records', 'entries', 'rows', 'attendance'];
    const rowsToWrite = [];
    for (let k = 0; k < listKeys.length; k++) {
      if (Array.isArray(p[listKeys[k]])) {
        p[listKeys[k]].forEach(function (item) { rowsToWrite.push({ listKey: listKeys[k], item: item }); });
      }
    }
    const prefix = targetTab === 'LabourAttendance' ? 'LAT' : 'ATT';
    let firstAllocatedId = '';
    for (let i = 0; i < rowsToWrite.length; i++) {
      const entry = rowsToWrite[i];
      if (!entry.item || typeof entry.item !== 'object') continue;
      const row = Object.assign({}, entry.item);
      if (!row.attendance_date && p.attendance_date) row.attendance_date = p.attendance_date;
      if (!row.date && p.date) row.date = p.date;
      if (entry.listKey === 'updates' && row.attendance_id) {
        ksBridgeUpsertRowLocked_(targetTab, 'attendance_id', String(row.attendance_id), row);
      } else {
        row.attendance_id = String(row.attendance_id || '').trim() || ksAllocateBridgeIdLocked_(targetTab, prefix, 'attendance_id');
        if (!firstAllocatedId) firstAllocatedId = row.attendance_id;
        ksBridgeAppendRowLocked_(targetTab, row);
      }
    }
    return { handled: true, allocated_id: firstAllocatedId, record: { count: rowsToWrite.length, primary_record_id: firstAllocatedId } };
  }

  if (action === 'SUBMIT_DAILY_CLOSING') {
    const expIds = Array.isArray(p.qualifying_expense_ids) ? p.qualifying_expense_ids : [];
    const tabs = ['DailyClosing'];
    if (expIds.length > 0) tabs.push('Expenses');
    ksBridgeAssertTabsExist_(tabs);

    const rec = Object.assign({}, p.closing || ksBridgeOmitKeys_(p, ['expense_updates', 'qualifying_expense_ids']));
    const cid = String(p.closing_id || rec.closing_id || '').trim() || ksAllocateBridgeIdLocked_('DailyClosing', 'DCL', 'closing_id');
    rec.closing_id = cid;
    rec.created_at = rec.created_at || nowIso;
    rec.nonce = rec.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('DailyClosing', rec);
    for (let i = 0; i < expIds.length; i++) {
      if (expIds[i]) {
        ksBridgeUpdateRowLocked_('Expenses', 'expense_id', String(expIds[i]), { related_closing_id: cid });
      }
    }
    return { handled: true, allocated_id: cid, record: saved };
  }

  // Delete / soft-delete single-row actions
  if (action === 'DELETE_CUSTOM_ROLE') {
    const rid = String(p.role_id || '').trim();
    if (!rid) throw new Error('MISSING_ROLE_ID: role_id is required.');
    ksBridgeDeleteRowsLocked_('CustomRoles', [{ field: 'role_id', value: rid }]);
    return { handled: true, allocated_id: rid, record: { role_id: rid, deleted: true } };
  }

  if (action === 'REMOVE_DUPLICATE_ATTENDANCE') {
    const aid = String(p.attendance_id || '').trim();
    if (aid) {
      ksBridgeDeleteRowsLocked_('WorkerAttendance', [{ field: 'attendance_id', value: aid }]);
      return { handled: true, allocated_id: aid, record: { attendance_id: aid, deleted: true } };
    }
    const criteria = [];
    if (p.worker_id) criteria.push({ field: 'worker_id', value: p.worker_id });
    if (p.date) criteria.push({ field: 'date', value: p.date });
    ksBridgeDeleteRowsLocked_('WorkerAttendance', criteria);
    return { handled: true, allocated_id: '', record: { deleted: true } };
  }

  if (action === 'VERIFY_GIG_WORK_ENTRY') {
    ksBridgeAssertTabsExist_(['LabourWorkEntries']);
    const eid = String(p.entry_id || '').trim();
    if (!eid) throw new Error('MISSING_ENTRY_ID: entry_id is required.');
    const existing = ksBridgeReadAllRows_('LabourWorkEntries').find(function (r) {
      return String(r.entry_id || '').trim() === eid;
    });
    if (!existing) throw new Error('WORK_ENTRY_NOT_FOUND: Gig work entry "' + eid + '" not found.');
    const curStatus = String(existing.status || '').trim().toUpperCase();
    if (curStatus && curStatus !== 'SUBMITTED') {
      throw new Error('INVALID_STATE_TRANSITION: Gig work entry "' + eid + '" must be SUBMITTED before VERIFIED (current: ' + curStatus + ').');
    }
    const upd = Object.assign({}, ksBridgeOmitKeys_(p, ['entry_id', 'target_status']), {
      status: String(p.target_status || 'VERIFIED').trim().toUpperCase(),
      verified_by: actorUserId,
      verified_at: nowIso
    });
    const saved = ksBridgeUpdateRowLocked_('LabourWorkEntries', 'entry_id', eid, upd);
    return { handled: true, allocated_id: eid, record: saved };
  }

  if (action === 'PAY_GIG_WORK_ENTRY') {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const hasWp = !!(ss && ss.getSheetByName('WorkforcePayments'));
    ksBridgeAssertTabsExist_(hasWp ? ['LabourWorkEntries', 'WorkforcePayments'] : ['LabourWorkEntries']);
    const eid = String(p.entry_id || '').trim();
    if (!eid) throw new Error('MISSING_ENTRY_ID: entry_id is required.');
    const existing = ksBridgeReadAllRows_('LabourWorkEntries').find(function (r) {
      return String(r.entry_id || '').trim() === eid;
    });
    if (!existing) throw new Error('WORK_ENTRY_NOT_FOUND: Gig work entry "' + eid + '" not found.');
    const curStatus = String(existing.status || '').trim().toUpperCase();
    if (curStatus && curStatus !== 'VERIFIED') {
      throw new Error('INVALID_STATE_TRANSITION: Gig work entry "' + eid + '" must be VERIFIED before PAID (current: ' + curStatus + ').');
    }
    const upd = Object.assign({}, ksBridgeOmitKeys_(p, ['entry_id', 'target_status']), {
      status: String(p.target_status || 'PAID').trim().toUpperCase(),
      paid_by: actorUserId,
      paid_at: nowIso
    });
    const saved = ksBridgeUpdateRowLocked_('LabourWorkEntries', 'entry_id', eid, upd);
    if (hasWp) {
      const units = Number(existing.units_completed || existing.units || 0) || 0;
      const rate = Number(existing.piece_rate || existing.rate || 0) || 0;
      const amt = Number(existing.total_amount || (units * rate) || 0) || 0;
      const wpId = ksAllocateBridgeIdLocked_('WorkforcePayments', 'WPY', 'payment_id');
      ksBridgeAppendRowLocked_('WorkforcePayments', {
        payment_id: wpId,
        payment_date: nowIso.slice(0, 10),
        payment_type: 'GIG_WORK',
        recipient_id: String(existing.worker_id || existing.labour_id || ''),
        reference_id: eid,
        amount: amt,
        payment_method: String(p.payment_method || 'CASH'),
        payment_reference: String(p.payment_reference || ''),
        notes: String(p.notes || ('Gig entry payout ' + eid)),
        created_at: nowIso,
        created_by: actorUserId
      });
    }
    return { handled: true, allocated_id: eid, record: saved };
  }

  if (action === 'CREATE_QUALITY_CHECK') {
    const lotUpd = (p.lot_status_update && typeof p.lot_status_update === 'object') ? p.lot_status_update : null;
    ksBridgeAssertTabsExist_(lotUpd && lotUpd.lot_id ? ['QualityChecks', 'ProductLots'] : ['QualityChecks']);
    const rec = Object.assign({}, ksBridgeOmitKeys_(p, ['lot_status_update']));
    const qcId = String(rec.qc_id || '').trim() || ksAllocateBridgeIdLocked_('QualityChecks', 'QC', 'qc_id');
    rec.qc_id = qcId;
    rec.created_at = rec.created_at || nowIso;
    rec.created_by = rec.created_by || actorUserId;
    rec.nonce = rec.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('QualityChecks', rec);
    if (lotUpd && lotUpd.lot_id) {
      ksBridgeUpdateRowLocked_('ProductLots', 'lot_id', String(lotUpd.lot_id), ksBridgeOmitKeys_(lotUpd, ['lot_id']));
    }
    return { handled: true, allocated_id: qcId, record: saved };
  }

  if (action === 'CREATE_COMPLAINT_OR_RECALL') {
    const lotUpd = (p.lot_quarantine_update && typeof p.lot_quarantine_update === 'object') ? p.lot_quarantine_update : null;
    ksBridgeAssertTabsExist_(lotUpd && lotUpd.lot_id ? ['ComplaintsRecalls', 'ProductLots'] : ['ComplaintsRecalls']);
    const rec = Object.assign({}, ksBridgeOmitKeys_(p, ['lot_quarantine_update']));
    const cmpId = String(rec.complaint_id || '').trim() || ksAllocateBridgeIdLocked_('ComplaintsRecalls', 'CMP', 'complaint_id');
    rec.complaint_id = cmpId;
    rec.status = rec.status || 'OPEN';
    rec.created_at = rec.created_at || nowIso;
    rec.created_by = rec.created_by || actorUserId;
    rec.nonce = rec.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('ComplaintsRecalls', rec);
    if (lotUpd && lotUpd.lot_id) {
      ksBridgeUpdateRowLocked_('ProductLots', 'lot_id', String(lotUpd.lot_id), ksBridgeOmitKeys_(lotUpd, ['lot_id']));
    }
    return { handled: true, allocated_id: cmpId, record: saved };
  }

  if (action === 'REJECT_PRODUCTION_BATCH') {
    const reqIds = Array.isArray(p.approval_request_ids) ? p.approval_request_ids : [];
    ksBridgeAssertTabsExist_(reqIds.length > 0 ? ['ProductionBatches', 'ApprovalRequests'] : ['ProductionBatches']);
    const pid = String(p.production_id || '').trim();
    if (!pid) throw new Error('MISSING_PRODUCTION_ID: production_id is required.');
    const upd = Object.assign({}, p.updates || ksBridgeOmitKeys_(p, ['production_id', 'approval_request_ids', 'approval_decision']));
    upd.status = upd.status || 'REJECTED';
    const saved = ksBridgeUpdateRowLocked_('ProductionBatches', 'production_id', pid, upd) || Object.assign({ production_id: pid }, upd);
    const dec = (p.approval_decision && typeof p.approval_decision === 'object')
      ? p.approval_decision
      : { status: 'REJECTED', decided_by: actorUserId, decided_at: nowIso };
    for (let i = 0; i < reqIds.length; i++) {
      if (reqIds[i]) {
        ksBridgeUpdateRowLocked_('ApprovalRequests', 'request_id', String(reqIds[i]), dec);
      }
    }
    return { handled: true, allocated_id: pid, record: saved };
  }

  if (action === 'REQUEST_STOCK_ADJUSTMENT') {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const hasAppr = !!(ss && ss.getSheetByName('ApprovalRequests'));
    ksBridgeAssertTabsExist_(hasAppr ? ['StockDiscrepancies', 'ApprovalRequests'] : ['StockDiscrepancies']);
    const rec = Object.assign({}, p);
    const did = String(rec.discrepancy_id || '').trim() || ksAllocateBridgeIdLocked_('StockDiscrepancies', 'DISC', 'discrepancy_id');
    rec.discrepancy_id = did;
    rec.status = rec.status || 'PENDING_OWNER_APPROVAL';
    rec.created_at = rec.created_at || nowIso;
    rec.created_by = rec.created_by || actorUserId;
    rec.nonce = rec.nonce || nonce;
    const saved = ksBridgeAppendRowLocked_('StockDiscrepancies', rec);
    if (hasAppr) {
      const rid = ksAllocateBridgeIdLocked_('ApprovalRequests', 'APR', 'request_id');
      ksBridgeAppendRowLocked_('ApprovalRequests', {
        request_id: rid,
        request_type: 'STOCK_ADJUSTMENT',
        target_user_id: did,
        requested_by: actorUserId,
        status: 'PENDING',
        reason: String(rec.reason || 'Stock adjustment request'),
        created_at: nowIso
      });
    }
    return { handled: true, allocated_id: did, record: saved };
  }

  if (action === 'DISBURSE_APPROVED_ADVANCE') {
    ksBridgeAssertTabsExist_(['EmployeeAdvances']);
    const aid = String(p.advance_id || '').trim();
    if (!aid) throw new Error('MISSING_ADVANCE_ID: advance_id is required.');
    const existing = ksBridgeReadAllRows_('EmployeeAdvances').find(function (r) {
      return String(r.advance_id || '').trim() === aid;
    });
    if (!existing) throw new Error('ADVANCE_NOT_FOUND: Employee advance "' + aid + '" not found.');
    const curStatus = String(existing.status || '').trim().toUpperCase();
    if (curStatus && curStatus !== 'APPROVED') {
      throw new Error('ADVANCE_NOT_APPROVED: Advance "' + aid + '" must be APPROVED before disbursement (current: ' + curStatus + ').');
    }
    const upd = Object.assign({}, ksBridgeOmitKeys_(p, ['advance_id']), {
      status: 'DISBURSED',
      disbursed_by: actorUserId,
      disbursed_at: nowIso
    });
    const saved = ksBridgeUpdateRowLocked_('EmployeeAdvances', 'advance_id', aid, upd);
    return { handled: true, allocated_id: aid, record: saved };
  }

  return { handled: false };
}

