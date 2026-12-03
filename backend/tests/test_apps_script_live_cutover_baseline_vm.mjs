/**
 * Kawad Swad ERP — Mission 29B-1B / 29B-1C Apps Script VM Verification Suite
 *
 * Executes ACTUAL repository Apps Script source files inside Node vm.runInContext():
 *   1. apps_script/Config.js
 *   2. apps_script/SafeWriter.js
 *   3. apps_script/IdAllocator.js
 *   4. apps_script/AuthAndMenu.js
 *   5. apps_script/BootstrapOwnerHandler.js
 *   6. apps_script/Phase2_MasterData.js
 *   7. apps_script/Phase3_Integrated_Master_Data_v1_0.js
 *   8. apps_script/LiveCutoverGate.js
 *
 * Verifies Mission 29B-1B & 29B-1C Owner Policies:
 *   - IdAllocations removed from KS_TRANSACTION_TABLES_TO_VERIFY_CLEAN (46 tables)
 *   - IdAllocations preserved in KS_PROTECTED_SYSTEM_AND_REPORT_TABS & protected tab set
 *   - Explicit KS_BUSINESS_TRANSACTION_ALLOCATION_DENYLIST (excluding ExceptionRegister)
 *   - Authoritative repository code-contract PK resolution (9 approved tables, 11 unresolved blocked)
 *   - DBV5_FIELD_DICTIONARY_3074 Uniqueness=UNIQUE & alternate unique keys never treated as PK
 *   - ksValidateIdAllocationsIntegrity_(ss) read-only fail-closed rules
 *   - ksVerifyCleanLiveBaseline() integration
 *   - ksRecordOwnerGoLiveSignOff() fail-closed behavior & diagnostics
 *   - ksPurgeTestRowsForCleanCutover() & ksDeleteUnwantedTabs() preservation of IdAllocations
 *   - Strict zero-write assertions and zero nonce disclosure
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(process.cwd());
const APPS_SCRIPT_DIR = path.join(ROOT, 'apps_script');

const SOURCE_FILES = [
  ['Config.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'Config.js'), 'utf8')],
  ['SafeWriter.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'SafeWriter.js'), 'utf8')],
  ['IdAllocator.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'IdAllocator.js'), 'utf8')],
  ['AuthAndMenu.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'AuthAndMenu.js'), 'utf8')],
  ['BootstrapOwnerHandler.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'BootstrapOwnerHandler.js'), 'utf8')],
  ['Phase2_MasterData.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'Phase2_MasterData.js'), 'utf8')],
  ['Phase3_Integrated_Master_Data_v1_0.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'Phase3_Integrated_Master_Data_v1_0.js'), 'utf8')],
  ['LiveCutoverGate.js', fs.readFileSync(path.join(APPS_SCRIPT_DIR, 'LiveCutoverGate.js'), 'utf8')],
];

const ALL_46_TX_TABLES = [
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
  'LeaveRecords', 'OvertimeRecords', 'SalaryPayments', 'EmployeeAdvances',
];

const ID_ALLOC_HEADERS = ['allocation_id', 'tab_name', 'allocated_id', 'nonce', 'created_at'];

function makeValidTenAllocationFixture() {
  const usersRows = [
    ['user_id', 'email', 'role', 'active', 'full_name', 'reporting_manager_id', 'salary_structure_id'],
    ['USR-20261128-00001', 'owner@kawadswad.in', 'OWNER_ADMIN', 'TRUE', 'Kawad Swad Owner', '', ''],
  ];
  const authUsersRows = [
    ['auth_id', 'user_id', 'username', 'password_hash', 'role', 'active', 'created_at', 'must_change_password', 'sessions_revoked_at'],
    ['AUTH-20261128-00001', 'USR-20261128-00001', 'owner', 'hash_redacted', 'OWNER_ADMIN', 'TRUE', '2026-11-28T10:00:01+05:30', 'FALSE', ''],
  ];
  const auditLogRows = [
    ['audit_id', 'event_datetime', 'actor_user_id', 'action', 'entity_type', 'entity_id', 'field_changed', 'old_value', 'new_value', 'reason', 'approved_by_user_id', 'related_record_id'],
    ['AUD-20261128-00001', '2026-11-28T10:00:01+05:30', 'USR-20261128-00001', 'OWNER_BOOTSTRAPPED', 'Users', 'USR-20261128-00001', '', '', '', '', 'USR-20261128-00001', ''],
    ['AUD-20261128-00002', '2026-11-28T10:01:02+05:30', 'USR-20261128-00001', 'SYSTEM_CONFIG_INIT', 'SystemConfig', 'SYS-1', '', '', '', '', 'USR-20261128-00001', ''],
    ['AUD-20261128-00003', '2026-11-28T10:02:03+05:30', 'USR-20261128-00001', 'SCHEMA_VERIFIED', 'WORKBOOK', 'WB-1', '', '', '', '', 'USR-20261128-00001', ''],
    ['AUD-20261128-00004', '2026-11-28T10:03:04+05:30', 'USR-20261128-00001', 'BACKUP_REGISTERED', 'BackupRegister', 'BKP-1', '', '', '', '', 'USR-20261128-00001', ''],
    ['AUD-20261128-00005', '2026-11-28T10:04:05+05:30', 'USR-20261128-00001', 'ROLE_POLICY_VERIFIED', 'Users', 'USR-20261128-00001', '', '', '', '', 'USR-20261128-00001', ''],
    ['AUD-20261128-00006', '2026-11-28T10:05:06+05:30', 'USR-20261128-00001', 'BRIDGE_READY', 'WORKBOOK', 'WB-1', '', '', '', '', 'USR-20261128-00001', ''],
    ['AUD-20261128-00007', '2026-11-28T10:06:07+05:30', 'USR-20261128-00001', 'PREFLIGHT_COMPLETE', 'WORKBOOK', 'WB-1', '', '', '', '', 'USR-20261128-00001', ''],
    ['AUD-20261128-00008', '2026-11-28T10:07:08+05:30', 'USR-20261128-00001', 'CUTOVER_READY', 'WORKBOOK', 'WB-1', '', '', '', '', 'USR-20261128-00001', ''],
  ];

  const dictionaryRows = [
    ['Table', 'Position', 'Field', 'Data type', 'Required rule', 'Uniqueness', 'Relationship note'],
    ['Users', 1, 'user_id', 'TEXT', 'YES', 'UNIQUE', ''],
    ['Users', 2, 'reporting_manager_id', 'TEXT', 'NO', '', 'See Relationships sheet; validate parent existence'],
    ['AuthUsers', 1, 'auth_id', 'TEXT', 'YES', 'UNIQUE', ''],
    ['AuthUsers', 2, 'user_id', 'TEXT', 'YES', '', 'See Relationships sheet; validate parent existence'],
    ['AuditLog', 1, 'audit_id', 'TEXT', 'YES', 'UNIQUE', ''],
    ['AuditLog', 3, 'actor_user_id', 'TEXT', 'YES', '', 'See Relationships sheet; validate parent existence'],
    ['AuditLog', 12, 'related_record_id', 'TEXT', 'NO', '', 'See Relationships sheet; validate parent existence'],
    ['IdAllocations', 1, 'allocation_id', 'TEXT', 'YES', 'UNIQUE', ''],
    ['DocumentRegister', 1, 'document_id', 'TEXT', 'YES', 'UNIQUE', ''],
    ['SalesOrders', 1, 'sales_order_id', 'TEXT', 'YES', 'UNIQUE', ''],
  ];

  const idAllocRows = [
    ID_ALLOC_HEADERS,
    ['ALLOC-0000001', 'Users', 'USR-20261128-00001', 'nonce-secret-001', '2026-11-28T10:00:00+05:30'],
    ['ALLOC-0000002', 'AuthUsers', 'AUTH-20261128-00001', 'nonce-secret-002', '2026-11-28T10:00:01+05:30'],
    ['ALLOC-0000003', 'AuditLog', 'AUD-20261128-00001', 'nonce-secret-003', '2026-11-28T10:00:02+05:30'],
    ['ALLOC-0000004', 'AuditLog', 'AUD-20261128-00002', 'nonce-secret-004', '2026-11-28T10:01:02+05:30'],
    ['ALLOC-0000005', 'AuditLog', 'AUD-20261128-00003', 'nonce-secret-005', '2026-11-28T10:02:03+05:30'],
    ['ALLOC-0000006', 'AuditLog', 'AUD-20261128-00004', 'nonce-secret-006', '2026-11-28T10:03:04+05:30'],
    ['ALLOC-0000007', 'AuditLog', 'AUD-20261128-00005', 'nonce-secret-007', '2026-11-28T10:04:05+05:30'],
    ['ALLOC-0000008', 'AuditLog', 'AUD-20261128-00006', 'nonce-secret-008', '2026-11-28T10:05:06+05:30'],
    ['ALLOC-0000009', 'AuditLog', 'AUD-20261128-00007', 'nonce-secret-009', '2026-11-28T10:06:07Z'],
    ['ALLOC-0000010', 'AuditLog', 'AUD-20261128-00008', 'nonce-secret-010', new Date('2026-11-28T04:37:08.000Z')],
  ];

  const sheets = {
    Users: usersRows,
    AuthUsers: authUsersRows,
    AuditLog: auditLogRows,
    IdAllocations: idAllocRows,
    DBV5_FIELD_DICTIONARY_3074: dictionaryRows,
  };

  for (const txTab of ALL_46_TX_TABLES) {
    if (txTab === 'ExceptionRegister') {
      sheets[txTab] = [[
        'exception_id', 'created_at', 'severity', 'source_function', 'tab_name',
        'reference_id', 'error_message', 'payload_json', 'assigned_owner',
        'due_date', 'status', 'resolution_notes', 'resolved_by', 'resolved_at',
      ]];
    } else {
      sheets[txTab] = [['record_id', 'created_at']];
    }
  }

  return sheets;
}

function createCutoverVm(sheetDataMap, opts = {}) {
  const spies = {
    setValueCalls: [],
    setValuesCalls: [],
    clearContentCalls: [],
    appendRowCalls: [],
    deleteRowCalls: [],
    insertSheetCalls: [],
    deleteSheetCalls: [],
    flushCalls: 0,
    propertiesWrites: 0,
    auditLogCalls: [],
    exceptionLogCalls: [],
    loggerLines: [],
  };

  const sheets = new Map();

  function makeSheet(name, initialRows) {
    // Deep copy rows while preserving Date instances
    const data = initialRows.map((row) => row.map((cell) => (cell instanceof Date ? new Date(cell.getTime()) : cell)));

    const sheetObj = {
      getName() {
        return name;
      },
      getLastRow() {
        for (let r = data.length - 1; r >= 0; r--) {
          const hasNonEmpty = data[r].some((v) => v !== '' && v !== null && v !== undefined);
          if (hasNonEmpty) return r + 1;
        }
        return 0;
      },
      getLastColumn() {
        let maxCol = 0;
        for (let r = 0; r < data.length; r++) {
          for (let c = data[r].length - 1; c >= 0; c--) {
            if (data[r][c] !== '' && data[r][c] !== null && data[r][c] !== undefined) {
              if (c + 1 > maxCol) maxCol = c + 1;
              break;
            }
          }
        }
        return maxCol;
      },
      getRange(row, col, numRows = 1, numCols = 1) {
        if (opts.throwOnReadTab === name) {
          throw new Error('Simulated Spreadsheet read outage on ' + name);
        }
        return {
          getValues() {
            const out = [];
            for (let r = 0; r < numRows; r++) {
              const srcRow = data[row - 1 + r] || [];
              const outRow = [];
              for (let c = 0; c < numCols; c++) {
                const v = srcRow[col - 1 + c];
                outRow.push(v === undefined ? '' : v);
              }
              out.push(outRow);
            }
            return out;
          },
          setValue(val) {
            spies.setValueCalls.push({ sheet: name, row, col, val });
            while (data.length < row) data.push([]);
            data[row - 1][col - 1] = val;
          },
          setValues(vals) {
            spies.setValuesCalls.push({ sheet: name, row, col, numRows, numCols });
            for (let r = 0; r < vals.length; r++) {
              while (data.length < row + r) data.push([]);
              for (let c = 0; c < vals[r].length; c++) {
                data[row - 1 + r][col - 1 + c] = vals[r][c];
              }
            }
          },
          clearContent() {
            spies.clearContentCalls.push({ sheet: name, row, col, numRows, numCols });
            for (let r = 0; r < numRows; r++) {
              if (!data[row - 1 + r]) continue;
              for (let c = 0; c < numCols; c++) {
                data[row - 1 + r][col - 1 + c] = '';
              }
            }
          },
        };
      },
      appendRow(rowVals) {
        spies.appendRowCalls.push({ sheet: name, rowVals });
        data.push(rowVals.slice());
      },
      deleteRow(rowIdx) {
        spies.deleteRowCalls.push({ sheet: name, rowIdx });
        data.splice(rowIdx - 1, 1);
      },
      _rawData() {
        return data;
      },
    };
    return sheetObj;
  }

  for (const [tabName, rows] of Object.entries(sheetDataMap)) {
    if (rows !== null) {
      sheets.set(tabName, makeSheet(tabName, rows));
    }
  }

  const activeEmail = opts.actorEmail || 'owner@kawadswad.in';

  const spreadsheet = {
    getId() {
      return 'SPREADSHEET_LIVE_TEST_ID';
    },
    getOwner() {
      return { getEmail: () => activeEmail };
    },
    getSheetByName(name) {
      return sheets.has(name) ? sheets.get(name) : null;
    },
    getSheets() {
      return Array.from(sheets.values());
    },
    insertSheet(name) {
      spies.insertSheetCalls.push(name);
      const s = makeSheet(name, []);
      sheets.set(name, s);
      return s;
    },
    deleteSheet(sh) {
      const name = sh.getName();
      spies.deleteSheetCalls.push(name);
      sheets.delete(name);
    },
  };

  const sandbox = {
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Set,
    Map,
    parseInt,
    isNaN,
    Logger: {
      log(msg) {
        spies.loggerLines.push(String(msg));
      },
    },
    Session: {
      getActiveUser() {
        return { getEmail: () => activeEmail };
      },
    },
    Utilities: {
      formatDate(d) {
        return d.toISOString();
      },
    },
    SpreadsheetApp: {
      getActiveSpreadsheet() {
        return spreadsheet;
      },
      flush() {
        spies.flushCalls++;
      },
    },
    PropertiesService: {
      getScriptProperties() {
        return {
          getProperty() { return null; },
          setProperty() { spies.propertiesWrites++; },
          setProperties() { spies.propertiesWrites++; },
          deleteProperty() { spies.propertiesWrites++; },
        };
      },
    },
    ksLogAudit_(action, entityType, entityId, details) {
      spies.auditLogCalls.push({ action, entityType, entityId, details });
      return 'AUD-20261202-00099';
    },
    ksLogException_(severity, fn, tab, ref, msg, payload) {
      spies.exceptionLogCalls.push({ severity, fn, tab, ref, msg, payload });
      return 'EXC-20261202-00001';
    },
  };

  const ctx = vm.createContext(sandbox);
  for (const [filename, code] of SOURCE_FILES) {
    if (Array.isArray(opts.excludeFiles) && opts.excludeFiles.includes(filename)) continue;
    vm.runInContext(code, ctx, { filename });
  }
  if (typeof opts.postLoadScript === 'string' && opts.postLoadScript.trim()) {
    vm.runInContext(opts.postLoadScript, ctx, { filename: 'vm_test_override.js' });
  }

  function assertZeroWrites(label) {
    assert.equal(spies.setValueCalls.length, 0, `${label}: expected 0 setValue calls`);
    assert.equal(spies.setValuesCalls.length, 0, `${label}: expected 0 setValues calls`);
    assert.equal(spies.clearContentCalls.length, 0, `${label}: expected 0 clearContent calls`);
    assert.equal(spies.appendRowCalls.length, 0, `${label}: expected 0 appendRow calls`);
    assert.equal(spies.deleteRowCalls.length, 0, `${label}: expected 0 deleteRow calls`);
    assert.equal(spies.insertSheetCalls.length, 0, `${label}: expected 0 insertSheet calls`);
    assert.equal(spies.deleteSheetCalls.length, 0, `${label}: expected 0 deleteSheet calls`);
    assert.equal(spies.flushCalls, 0, `${label}: expected 0 SpreadsheetApp.flush calls`);
    assert.equal(spies.propertiesWrites, 0, `${label}: expected 0 ScriptProperties writes`);
    assert.equal(spies.auditLogCalls.length, 0, `${label}: expected 0 ksLogAudit_ calls`);
    assert.equal(spies.exceptionLogCalls.length, 0, `${label}: expected 0 ksLogException_ calls`);
  }

  return { ctx, spies, spreadsheet, sheets, assertZeroWrites };
}

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

// 1. Classification invariants
test('01. Classification: IdAllocations removed from transaction clean list and preserved in protected tabs', () => {
  const { ctx, assertZeroWrites } = createCutoverVm(makeValidTenAllocationFixture());
  const txList = vm.runInContext('KS_TRANSACTION_TABLES_TO_VERIFY_CLEAN', ctx);
  const protectedList = vm.runInContext('KS_PROTECTED_SYSTEM_AND_REPORT_TABS', ctx);
  const protectedSet = ctx.ksGetProtectedOfficialTabSet_();

  assert.equal(txList.includes('IdAllocations'), false, 'IdAllocations must not be in KS_TRANSACTION_TABLES_TO_VERIFY_CLEAN');
  assert.equal(txList.length, 46, 'Expected 46 business/exception transaction tables');
  assert.equal(protectedList.includes('IdAllocations'), true, 'IdAllocations must remain in KS_PROTECTED_SYSTEM_AND_REPORT_TABS');
  assert.equal(protectedSet.has('IdAllocations'), true, 'IdAllocations must remain in ksGetProtectedOfficialTabSet_()');
  assertZeroWrites('01');
});

// 2. Valid 10-record allocation registry
test('02. Valid 10-record allocation registry passes baseline with zero writes', () => {
  const { ctx, assertZeroWrites } = createCutoverVm(makeValidTenAllocationFixture());
  const report = ctx.ksVerifyCleanLiveBaseline();

  assert.equal(report.clean_transaction_baseline, true);
  assert.equal(report.business_transaction_tables_clean, true);
  assert.equal(report.configured_users_count, 1);
  assert.deepEqual(Array.from(report.dirty_or_missing_tables), []);
  assert.equal(report.id_allocations_integrity.valid, true);
  assert.equal(report.id_allocations_integrity.status, 'VALID');
  assert.equal(report.id_allocations_integrity.row_count, 10);
  assert.equal(report.id_allocations_integrity.blocking_issue_count, 0);
  assert.equal(report.id_allocations_integrity.legacy_id_count, 0);
  assert.equal(report.id_allocations_integrity.missing_target_record_warning_count, 0);
  assert.deepEqual(Array.from(report.id_allocations_integrity.errors), []);
  assert.deepEqual(Array.from(report.id_allocations_integrity.warnings), []);
  assert.equal(report.id_allocations_integrity.write_operations_performed, false);
  assertZeroWrites('02');
});

// 3. Dirty business transaction table still fails baseline
test('03. Dirty business transaction table fails baseline even when IdAllocations is valid', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.SalesOrders.push(['SO-20261128-00001', '2026-11-28T11:00:00+05:30']);
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  assert.equal(report.business_transaction_tables_clean, false);
  assert.equal(report.id_allocations_integrity.valid, true);
  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(report.dirty_or_missing_tables.length, 1);
  assert.equal(report.dirty_or_missing_tables[0].tab, 'SalesOrders');
  assert.equal(report.dirty_or_missing_tables[0].issue, 'NON_EMPTY_ROWS=1');
  assertZeroWrites('03');
});

// 4. Legacy 10-digit and 13-digit epoch allocation ID rejection
test('04. Legacy 10-digit and 13-digit epoch allocation IDs are BLOCKING ERRORS and preserved unchanged', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.IdAllocations[3][0] = 'ALLOC-1732100000';     // 10-digit epoch
  fixture.IdAllocations[4][0] = 'ALLOC-1732100000123';  // 13-digit epoch
  fixture.IdAllocations[5][0] = 'ALLOC-0000000';        // zero invalid
  const { ctx, sheets, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  const integ = report.id_allocations_integrity;

  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(integ.valid, false);
  assert.equal(integ.legacy_id_count, 2);
  assert.ok(integ.errors.some((e) => e.includes('ROW_4:LEGACY_EPOCH_ALLOCATION_ID')));
  assert.ok(integ.errors.some((e) => e.includes('ROW_5:LEGACY_EPOCH_ALLOCATION_ID')));
  assert.ok(integ.errors.some((e) => e.includes('ROW_6:INVALID_ALLOCATION_ID_FORMAT')));
  // Verify rows remain completely unmodified
  assert.equal(sheets.get('IdAllocations')._rawData()[3][0], 'ALLOC-1732100000');
  assert.equal(sheets.get('IdAllocations')._rawData()[4][0], 'ALLOC-1732100000123');
  assertZeroWrites('04');
});

// 5. Duplicate allocation_id rejection
test('05. Duplicate allocation_id is rejected as BLOCKING ERROR', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.IdAllocations[5][0] = 'ALLOC-0000003';
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(report.id_allocations_integrity.valid, false);
  assert.equal(report.id_allocations_integrity.duplicate_allocation_id_count, 1);
  assert.ok(report.id_allocations_integrity.errors.some((e) => e.includes('DUPLICATE_ALLOCATION_ID')));
  assertZeroWrites('05');
});

// 6. Duplicate allocated_id rejection
test('06. Duplicate allocated_id is rejected as BLOCKING ERROR', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.IdAllocations[6][2] = 'AUD-20261128-00001';
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(report.id_allocations_integrity.valid, false);
  assert.equal(report.id_allocations_integrity.duplicate_allocated_id_count, 1);
  assert.ok(report.id_allocations_integrity.errors.some((e) => e.includes('DUPLICATE_ALLOCATED_ID')));
  assertZeroWrites('06');
});

// 7. Duplicate nonce rejection + non-disclosure guarantee
test('07. Duplicate nonce is rejected as BLOCKING ERROR without ever disclosing nonce values', () => {
  const fixture = makeValidTenAllocationFixture();
  const secretNonce = 'SUPER-SECRET-NONCE-DO-NOT-LEAK-774411';
  fixture.IdAllocations[1][3] = secretNonce; // Users row
  fixture.IdAllocations[7][3] = secretNonce; // AuditLog row (cross-tab duplicate!)
  const { ctx, spies, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(report.id_allocations_integrity.valid, false);
  assert.equal(report.id_allocations_integrity.duplicate_nonce_count, 1);
  assert.ok(report.id_allocations_integrity.errors.includes('ROW_2:DUPLICATE_NONCE'));
  assert.ok(report.id_allocations_integrity.errors.includes('ROW_8:DUPLICATE_NONCE'));

  const serializedReport = JSON.stringify(report);
  const allLogs = spies.loggerLines.join('\n');
  assert.equal(serializedReport.includes(secretNonce), false, 'Nonce must never appear in report JSON');
  assert.equal(allLogs.includes(secretNonce), false, 'Nonce must never appear in Logger output');
  assertZeroWrites('07');
});

// 8. Missing required fields & blank phantom row rejection
test('08. Missing required fields and blank phantom row are rejected as BLOCKING ERRORS', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.IdAllocations[2][1] = ''; // missing tab_name
  fixture.IdAllocations[3][3] = ''; // missing nonce
  fixture.IdAllocations[4][4] = ''; // missing created_at
  fixture.IdAllocations.splice(5, 0, ['', '', '', '', '']); // blank phantom row in middle
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  const errors = report.id_allocations_integrity.errors;
  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(report.id_allocations_integrity.valid, false);
  assert.ok(errors.some((e) => e.includes('ROW_3:MISSING_REQUIRED_FIELDS:tab_name')));
  assert.ok(errors.some((e) => e.includes('ROW_4:MISSING_REQUIRED_FIELDS:nonce')));
  assert.ok(errors.some((e) => e.includes('ROW_5:MISSING_REQUIRED_FIELDS:created_at')));
  assert.ok(errors.some((e) => e.includes('ROW_6:MISSING_REQUIRED_FIELDS:allocation_id,tab_name,allocated_id,nonce,created_at')));
  assertZeroWrites('08');
});

// 9. Invalid timestamp rejection
test('09. Invalid timestamps (bad string, rollover date, numeric epoch, invalid Date) are rejected', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.IdAllocations[1][4] = 'not-a-timestamp';
  fixture.IdAllocations[2][4] = '2026-02-31T10:00:00Z';
  fixture.IdAllocations[3][4] = '12345';
  fixture.IdAllocations[4][4] = 1732100000000;
  fixture.IdAllocations[5][4] = new Date('invalid');
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  const errors = report.id_allocations_integrity.errors;
  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(report.id_allocations_integrity.valid, false);
  assert.ok(errors.includes('ROW_2:INVALID_TIMESTAMP'));
  assert.ok(errors.includes('ROW_3:INVALID_TIMESTAMP'));
  assert.ok(errors.includes('ROW_4:INVALID_TIMESTAMP'));
  assert.ok(errors.includes('ROW_5:INVALID_TIMESTAMP'));
  assert.ok(errors.includes('ROW_6:INVALID_TIMESTAMP'));
  assertZeroWrites('09');
});

// 10. Invalid / unknown target tab rejection
test('10. Unknown target tab name is rejected as BLOCKING ERROR even if sheet exists', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.GhostUnknownTab = [['id'], ['GHOST-20261128-00001']];
  fixture.IdAllocations[8][1] = 'GhostUnknownTab';
  fixture.IdAllocations[8][2] = 'GHOST-20261128-00001';
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(report.id_allocations_integrity.valid, false);
  assert.ok(report.id_allocations_integrity.errors.includes('ROW_9:UNKNOWN_TARGET_TAB:GhostUnknownTab'));
  assertZeroWrites('10');
});

// 11. Prefix mismatch rejection
test('11. Allocated ID prefix mismatch against KS_CONFIG.ID_PREFIXES is rejected', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.IdAllocations[1][1] = 'Users';
  fixture.IdAllocations[1][2] = 'AUD-20261128-00099'; // Wrong prefix for Users (expected USR-)
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(report.id_allocations_integrity.valid, false);
  assert.ok(report.id_allocations_integrity.errors.some((e) => e.includes('ROW_2:PREFIX_MISMATCH(tab=Users,expected=USR-)')));
  assertZeroWrites('11');
});

// 12. Business transaction allocation in clean baseline rejection
test('12. Allocation referencing a business transaction table in clean baseline is rejected', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.IdAllocations[9][1] = 'SalesOrders';
  fixture.IdAllocations[9][2] = 'SO-20261128-00001';
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  assert.equal(report.business_transaction_tables_clean, true);
  assert.equal(report.id_allocations_integrity.valid, false);
  assert.equal(report.clean_transaction_baseline, false);
  assert.ok(
    report.id_allocations_integrity.errors.includes(
      'ROW_10:BUSINESS_TRANSACTION_ALLOCATION_IN_CLEAN_BASELINE:SalesOrders'
    )
  );
  assertZeroWrites('12');
});

// 13. Missing target sheet rejection
test('13. Known governed tab missing from workbook is rejected as MISSING_TARGET_SHEET', () => {
  const fixture = makeValidTenAllocationFixture();
  // DocumentRegister is a valid prefix (DOC) and NOT a business tx table, but omit its sheet
  fixture.IdAllocations[10][1] = 'DocumentRegister';
  fixture.IdAllocations[10][2] = 'DOC-20261128-00001';
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(report.id_allocations_integrity.valid, false);
  assert.ok(report.id_allocations_integrity.errors.includes('ROW_11:MISSING_TARGET_SHEET:DocumentRegister'));
  assertZeroWrites('13');
});

// 14. Missing IdAllocations sheet & invalid header rejection
test('14. Missing IdAllocations sheet and corrupted headers fail closed with zero writes', () => {
  // 14a: Missing sheet
  const fMissing = makeValidTenAllocationFixture();
  fMissing.IdAllocations = null;
  const vmA = createCutoverVm(fMissing);
  const rA = vmA.ctx.ksVerifyCleanLiveBaseline();
  assert.equal(rA.clean_transaction_baseline, false);
  assert.equal(rA.id_allocations_integrity.valid, false);
  assert.ok(rA.id_allocations_integrity.errors.includes('MISSING_TAB:IdAllocations'));
  vmA.assertZeroWrites('14a');

  // 14b: Missing required header
  const fBadHeader = makeValidTenAllocationFixture();
  fBadHeader.IdAllocations[0] = ['allocation_id', 'tab_name', 'allocated_id', 'created_at'];
  const vmB = createCutoverVm(fBadHeader);
  const rB = vmB.ctx.ksVerifyCleanLiveBaseline();
  assert.equal(rB.clean_transaction_baseline, false);
  assert.equal(rB.id_allocations_integrity.valid, false);
  assert.ok(rB.id_allocations_integrity.errors.some((e) => e.startsWith('INVALID_HEADERS:')));
  vmB.assertZeroWrites('14b');

  // 14c: Duplicate header
  const fDupHeader = makeValidTenAllocationFixture();
  fDupHeader.IdAllocations[0] = ['allocation_id', 'tab_name', 'tab_name', 'nonce', 'created_at'];
  const vmC = createCutoverVm(fDupHeader);
  const rC = vmC.ctx.ksVerifyCleanLiveBaseline();
  assert.equal(rC.clean_transaction_baseline, false);
  assert.equal(rC.id_allocations_integrity.valid, false);
  assert.ok(rC.id_allocations_integrity.errors.some((e) => e.includes('Duplicate header')));
  vmC.assertZeroWrites('14c');
});

// 15. Missing target record alone => Owner-review warning, NOT automatic corruption
test('15. Missing target record alone produces Owner-review warning without invalidating reserved allocation', () => {
  const fixture = makeValidTenAllocationFixture();
  // Keep valid AuditLog allocation row whose target AuditLog row was never written (aborted/reserved per POL-002)
  fixture.AuditLog.pop(); // removes AUD-20261128-00008 from AuditLog target sheet
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  const integ = report.id_allocations_integrity;

  assert.equal(report.clean_transaction_baseline, true, 'Missing target record alone must NOT invalidate baseline');
  assert.equal(integ.valid, true);
  assert.equal(integ.blocking_issue_count, 0);
  assert.deepEqual(Array.from(integ.errors), []);
  assert.equal(integ.missing_target_record_warning_count, 1);
  assert.equal(integ.warnings.length, 1);
  assert.ok(integ.warnings[0].includes('ROW_11:MISSING_TARGET_RECORD_OWNER_REVIEW(tab=AuditLog,pk=audit_id,allocated_id=AUD-20261128-***008)'));
  assertZeroWrites('15');
});

// 16. Empty IdAllocations registry behavior
test('16. Empty IdAllocations registry with valid headers passes as EMPTY_VALID with zero writes', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.IdAllocations = [ID_ALLOC_HEADERS];
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  assert.equal(report.clean_transaction_baseline, true);
  assert.equal(report.id_allocations_integrity.valid, true);
  assert.equal(report.id_allocations_integrity.status, 'EMPTY_VALID');
  assert.equal(report.id_allocations_integrity.row_count, 0);
  assert.equal(report.id_allocations_integrity.blocking_issue_count, 0);
  assertZeroWrites('16');
});

// 17. Runtime exception during IdAllocations read fails closed
test('17. Unexpected Spreadsheet read error fails closed (header catch + outer VERIFICATION_ERROR catch)', () => {
  const fixture = makeValidTenAllocationFixture();
  const { ctx, assertZeroWrites } = createCutoverVm(fixture, { throwOnReadTab: 'IdAllocations' });

  const report = ctx.ksVerifyCleanLiveBaseline();
  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(report.id_allocations_integrity.valid, false);
  assert.ok(report.id_allocations_integrity.errors.length >= 1);

  // Also trigger outer catch directly with throwing spreadsheet handle
  const outerRes = ctx.ksValidateIdAllocationsIntegrity_({
    getSheetByName() {
      throw new Error('Simulated fatal SpreadsheetApp exception');
    },
  });
  assert.equal(outerRes.valid, false);
  assert.equal(outerRes.status, 'VERIFICATION_ERROR');
  assert.ok(outerRes.errors.some((e) => e.startsWith('VERIFICATION_ERROR:')));
  assertZeroWrites('17');
});

// 18. Purge protection & tab-deletion protection regression test
test('18. Purge protection: ksPurgeTestRowsForCleanCutover and ksDeleteUnwantedTabs preserve all 10 IdAllocations rows', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.SalesOrders.push(['SO-20261128-00001', '2026-11-28T12:00:00+05:30']);
  const { ctx, spies, sheets } = createCutoverVm(fixture);

  const purgeRes = ctx.ksPurgeTestRowsForCleanCutover('RESET_FOR_CLEAN_PRODUCTION_BASELINE');
  assert.equal(purgeRes.success, true);
  assert.equal(purgeRes.cleared_tables, 1);

  // Confirm SalesOrders was cleared, but IdAllocations was NEVER cleared
  const clearedSheetNames = spies.clearContentCalls.map((c) => c.sheet);
  assert.equal(clearedSheetNames.includes('SalesOrders'), true);
  assert.equal(clearedSheetNames.includes('IdAllocations'), false, 'IdAllocations must NEVER be cleared during cutover purge');
  assert.equal(sheets.get('IdAllocations').getLastRow(), 11, 'All 10 IdAllocations data rows + header must remain intact');

  // Confirm ksDeleteUnwantedTabs blocks deletion of IdAllocations
  const delRes = ctx.ksDeleteUnwantedTabs(['IdAllocations'], 'DELETE_APPROVED_UNWANTED_TABS');
  assert.deepEqual(JSON.parse(JSON.stringify(delRes.deleted)), []);
  assert.deepEqual(JSON.parse(JSON.stringify(delRes.skipped)), [{ tab: 'IdAllocations', reason: 'BLOCKED_PROTECTED_OFFICIAL_TAB' }]);
  assert.equal(spies.deleteSheetCalls.includes('IdAllocations'), false);
});

// 19. Owner go-live sign-off remains fail-closed on IdAllocations defects and succeeds when clean
test('19. Owner go-live sign-off fails closed with diagnostics on IdAllocations defect and succeeds on clean valid baseline', () => {
  // 19a: Legacy allocation ID blocks Go-Live with explicit IdAllocations diagnostic and zero audit writes
  const fixtureLegacy = makeValidTenAllocationFixture();
  fixtureLegacy.IdAllocations[2][0] = 'ALLOC-1732100000123';
  fixtureLegacy.IdAllocations[2][3] = 'SECRET-NONCE-GOLIVE-CHECK';
  const vmBlocked = createCutoverVm(fixtureLegacy);

  assert.throws(
    () => vmBlocked.ctx.ksRecordOwnerGoLiveSignOff('BKP-001', 'CA-SIGNOFF-001'),
    (err) => {
      assert.ok(err.message.includes('GO-LIVE BLOCKED (POL-017)'));
      assert.ok(err.message.includes('IdAllocations integrity failures'));
      assert.ok(err.message.includes('LEGACY_EPOCH_ALLOCATION_ID'));
      assert.equal(err.message.includes('SECRET-NONCE-GOLIVE-CHECK'), false);
      return true;
    }
  );
  vmBlocked.assertZeroWrites('19a');

  // 19b: Both dirty transaction table AND IdAllocations defect reported together
  const fixtureBoth = makeValidTenAllocationFixture();
  fixtureBoth.JournalEntries.push(['JV-20261128-00001', '2026-11-28T12:00:00+05:30']);
  fixtureBoth.IdAllocations[3][3] = fixtureBoth.IdAllocations[2][3]; // duplicate nonce
  const vmBoth = createCutoverVm(fixtureBoth);

  assert.throws(
    () => vmBoth.ctx.ksRecordOwnerGoLiveSignOff('BKP-001', 'CA-SIGNOFF-001'),
    (err) => {
      assert.ok(err.message.includes('JournalEntries:NON_EMPTY_ROWS=1'));
      assert.ok(err.message.includes('IdAllocations integrity failures'));
      assert.ok(err.message.includes('DUPLICATE_NONCE'));
      return true;
    }
  );
  vmBoth.assertZeroWrites('19b');

  // 19c: Clean 46 tx tables + 1 Owner user + valid 10-row IdAllocations succeeds
  const vmClean = createCutoverVm(makeValidTenAllocationFixture());
  const res = vmClean.ctx.ksRecordOwnerGoLiveSignOff('BKP-001', 'CA-SIGNOFF-001');
  assert.equal(res.success, true);
  assert.equal(res.status, 'LIVE_APPROVED');
  assert.equal(vmClean.spies.auditLogCalls.length, 1);
  assert.equal(vmClean.spies.auditLogCalls[0].action, 'OWNER_GO_LIVE_APPROVED');
});

// 20. Standalone ksVerifyIdAllocationsIntegrity() enforces OWNER_ADMIN and zero writes
test('20. Standalone ksVerifyIdAllocationsIntegrity() validates cleanly for OWNER_ADMIN with zero writes', () => {
  const { ctx, assertZeroWrites } = createCutoverVm(makeValidTenAllocationFixture());
  const res = ctx.ksVerifyIdAllocationsIntegrity();
  assert.equal(res.valid, true);
  assert.equal(res.row_count, 10);
  assertZeroWrites('20');
});

// 21. Review Issue 1: ExceptionRegister allocation is NOT misclassified as a business transaction allocation
test('21. Issue 1: ExceptionRegister allocations are not rejected by business-transaction denylist while zero-row clean check remains preserved', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.IdAllocations.push([
    'ALLOC-0000011',
    'ExceptionRegister',
    'EXC-20261128-00001',
    'nonce-secret-011',
    '2026-11-28T10:08:00+05:30',
  ]);
  const { ctx, assertZeroWrites } = createCutoverVm(fixture);

  const cleanList = vm.runInContext('KS_TRANSACTION_TABLES_TO_VERIFY_CLEAN', ctx);
  const denyList = vm.runInContext('KS_BUSINESS_TRANSACTION_ALLOCATION_DENYLIST', ctx);
  assert.equal(cleanList.includes('ExceptionRegister'), true, 'ExceptionRegister must remain in zero-row baseline check list');
  assert.equal(denyList.includes('ExceptionRegister'), false, 'ExceptionRegister must NOT be in business transaction allocation denylist');

  const report = ctx.ksVerifyCleanLiveBaseline();
  const integ = report.id_allocations_integrity;

  assert.equal(report.business_transaction_tables_clean, true);
  assert.equal(integ.valid, true, 'ExceptionRegister allocation must not be rejected as business transaction');
  assert.equal(integ.blocking_issue_count, 0);
  assert.deepEqual(Array.from(integ.errors), []);
  assert.equal(report.clean_transaction_baseline, true);
  assert.equal(integ.missing_target_record_warning_count, 1);
  assert.ok(integ.warnings[0].includes('ROW_12:MISSING_TARGET_RECORD_OWNER_REVIEW(tab=ExceptionRegister,pk=exception_id,allocated_id=EXC-20261128-***001)'));
  assertZeroWrites('21a');

  // If ExceptionRegister physically contains a row, zero-row baseline check still flags it while IdAllocations PK lookup matches with 0 warnings
  const fixtureWithExcRow = makeValidTenAllocationFixture();
  fixtureWithExcRow.IdAllocations.push([
    'ALLOC-0000011',
    'ExceptionRegister',
    'EXC-20261128-00001',
    'nonce-secret-011',
    '2026-11-28T10:08:00+05:30',
  ]);
  fixtureWithExcRow.ExceptionRegister.push([
    'EXC-20261128-00001', '2026-11-28T10:08:00+05:30', 'LOW', 'test', 'Users', 'USR-20261128-00001',
    'Sample', '{}', 'OWNER', '', 'OPEN', '', '', '',
  ]);
  const vmExc = createCutoverVm(fixtureWithExcRow);
  const rExc = vmExc.ctx.ksVerifyCleanLiveBaseline();
  assert.equal(rExc.business_transaction_tables_clean, false);
  assert.equal(rExc.clean_transaction_baseline, false);
  assert.equal(rExc.dirty_or_missing_tables[0].tab, 'ExceptionRegister');
  assert.equal(rExc.id_allocations_integrity.valid, true);
  assert.equal(rExc.id_allocations_integrity.missing_target_record_warning_count, 0);
  vmExc.assertZeroWrites('21b');
});

// 22. Review Issue 1: Genuine business transaction allocations stay blocking and legacy epoch ID rules remain unchanged
test('22. Issue 1: Genuine business transaction allocations (SalesOrders, JournalEntries, ProductionBatches) remain blocking and legacy epoch rules stay intact', () => {
  const fixture = makeValidTenAllocationFixture();
  fixture.ProductionBatches = [['production_id', 'created_at']];
  fixture.IdAllocations.push(
    ['ALLOC-0000011', 'SalesOrders', 'SO-20261128-00001', 'nonce-tx-1', '2026-11-28T10:08:00+05:30'],
    ['ALLOC-0000012', 'JournalEntries', 'JV-20261128-00001', 'nonce-tx-2', '2026-11-28T10:08:01+05:30'],
    ['ALLOC-0000013', 'ProductionBatches', 'PB-20261128-00001', 'nonce-tx-3', '2026-11-28T10:08:02+05:30'],
    ['ALLOC-1732100000123', 'ExceptionRegister', 'EXC-20261128-00002', 'nonce-legacy-exc', '2026-11-28T10:08:03+05:30']
  );
  const { ctx, sheets, assertZeroWrites } = createCutoverVm(fixture);

  const report = ctx.ksVerifyCleanLiveBaseline();
  const integ = report.id_allocations_integrity;

  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(integ.valid, false);
  assert.ok(integ.errors.includes('ROW_12:BUSINESS_TRANSACTION_ALLOCATION_IN_CLEAN_BASELINE:SalesOrders'));
  assert.ok(integ.errors.includes('ROW_13:BUSINESS_TRANSACTION_ALLOCATION_IN_CLEAN_BASELINE:JournalEntries'));
  assert.ok(integ.errors.includes('ROW_14:BUSINESS_TRANSACTION_ALLOCATION_IN_CLEAN_BASELINE:ProductionBatches'));
  assert.equal(integ.legacy_id_count, 1);
  assert.ok(integ.errors.some((e) => e.includes('ROW_15:LEGACY_EPOCH_ALLOCATION_ID')));
  assert.equal(sheets.get('IdAllocations')._rawData()[14][0], 'ALLOC-1732100000123');
  assertZeroWrites('22');
});

// 23. Review Issue 2: Allocated ID appearing ONLY in a foreign-key column must NOT be treated as an existing target record
test('23. Issue 2: Foreign-key-only occurrences in AuditLog, Users, and AuthUsers are NOT treated as existing primary-key records', () => {
  const fixture = makeValidTenAllocationFixture();

  // 23a. AuditLog: Remove AUD-20261128-00008 from PK column (audit_id), place ONLY in FK column (related_record_id) of row 1
  fixture.AuditLog.pop();
  fixture.AuditLog[1][11] = 'AUD-20261128-00008'; // related_record_id (FK)

  // 23b. Users: Add allocation for USR-20261128-00002, place ONLY in FK column (reporting_manager_id) of row 1
  fixture.Users[1][5] = 'USR-20261128-00002'; // reporting_manager_id (FK)
  fixture.IdAllocations.push([
    'ALLOC-0000011',
    'Users',
    'USR-20261128-00002',
    'nonce-fk-user',
    '2026-11-28T10:09:00+05:30',
  ]);

  // 23c. AuthUsers: Add allocation for AUTH-20261128-00002, place ONLY in FK column (user_id) of a second AuthUsers row with different auth_id
  fixture.AuthUsers.push([
    'AUTH-20261128-00099', 'AUTH-20261128-00002', 'other', 'hash', 'PA', 'TRUE', '2026-11-28T10:09:00+05:30', 'FALSE', '',
  ]);
  fixture.IdAllocations.push([
    'ALLOC-0000012',
    'AuthUsers',
    'AUTH-20261128-00002',
    'nonce-fk-auth',
    '2026-11-28T10:09:01+05:30',
  ]);

  const { ctx, assertZeroWrites } = createCutoverVm(fixture);
  const report = ctx.ksVerifyCleanLiveBaseline();
  const integ = report.id_allocations_integrity;

  assert.equal(integ.valid, true, 'Missing target records remain Owner-review warnings (POL-002)');
  assert.equal(integ.missing_target_record_warning_count, 3, 'All 3 FK-only matches must be treated as missing PK records');
  assert.ok(integ.warnings.some((w) => w.includes('ROW_11:MISSING_TARGET_RECORD_OWNER_REVIEW(tab=AuditLog,pk=audit_id,allocated_id=AUD-20261128-***008)')));
  assert.ok(integ.warnings.some((w) => w.includes('ROW_12:MISSING_TARGET_RECORD_OWNER_REVIEW(tab=Users,pk=user_id,allocated_id=USR-20261128-***002)')));
  assert.ok(integ.warnings.some((w) => w.includes('ROW_13:MISSING_TARGET_RECORD_OWNER_REVIEW(tab=AuthUsers,pk=auth_id,allocated_id=AUTH-20261128-***002)')));
  assertZeroWrites('23');
});

// 24. Review Issue 2 / Mission 29B-1C: Actual primary-key column contains allocated ID (including non-first PK column) => verification succeeds cleanly
test('24. Issue 2 / 29B-1C: Allocated ID in resolved authoritative primary-key column succeeds with 0 warnings even when PK is not column 1', () => {
  const fixture = makeValidTenAllocationFixture();
  // Products PK ('product_id') comes from KS_P3.TABLES / KS_P2_TABLES and is placed in column 2 (column 1 is alternate unique key 'sku')
  fixture.Products = [
    ['sku', 'product_id', 'product_name', 'category', 'variant', 'pack_weight_g', 'selling_unit', 'retail_pack_only', 'active', 'notes'],
    ['KS-MNG-200', 'PRD-20261128-00001', 'Moong Master', 'Namkeen', 'Classic', 200, 'PACK', 'TRUE', 'TRUE', ''],
  ];
  // Customers PK ('customer_id') comes from KS_CONFIG.REQUIRED_HEADERS / KS_P3.TABLES / KS_P2_TABLES and is placed in column 3
  fixture.Customers = [
    ['shop_name', 'mobile', 'customer_id', 'customer_type'],
    ['Shree Ganesh Stores', '9876543210', 'CUST-20261128-00001', 'RETAIL'],
  ];
  fixture.IdAllocations.push(
    ['ALLOC-0000011', 'Products', 'PRD-20261128-00001', 'nonce-prd-pk', '2026-11-28T10:10:00+05:30'],
    ['ALLOC-0000012', 'Customers', 'CUST-20261128-00001', 'nonce-cust-pk', '2026-11-28T10:10:01+05:30']
  );

  const { ctx, assertZeroWrites } = createCutoverVm(fixture);
  const report = ctx.ksVerifyCleanLiveBaseline();
  const integ = report.id_allocations_integrity;

  assert.equal(report.clean_transaction_baseline, true);
  assert.equal(integ.valid, true);
  assert.equal(integ.row_count, 12);
  assert.equal(integ.blocking_issue_count, 0);
  assert.equal(integ.missing_target_record_warning_count, 0);
  assert.deepEqual(Array.from(integ.errors), []);
  assert.deepEqual(Array.from(integ.warnings), []);
  assertZeroWrites('24');
});

// 25. Review Issue 2 / Mission 29B-1C: Missing, ambiguous, conflicting, or missing physical PK header fails closed
test('25. Issue 2 / 29B-1C: Missing, ambiguous, conflicting, or missing physical target PK header fails closed with explicit validation error', () => {
  // 25a. Missing authoritative PK definition for FactoryLocations (even when DBV5_FIELD_DICTIONARY_3074 has Uniqueness=UNIQUE)
  const fUnresolved = makeValidTenAllocationFixture();
  fUnresolved.FactoryLocations = [['location_id', 'location_name'], ['FAC-20261128-00001', 'Main Plant']];
  fUnresolved.DBV5_FIELD_DICTIONARY_3074.push(['FactoryLocations', 1, 'location_id', 'TEXT', 'YES', 'UNIQUE', '']);
  fUnresolved.IdAllocations.push([
    'ALLOC-0000011',
    'FactoryLocations',
    'FAC-20261128-00001',
    'nonce-fac-1',
    '2026-11-28T10:11:00+05:30',
  ]);
  const vmA = createCutoverVm(fUnresolved);
  const rA = vmA.ctx.ksVerifyCleanLiveBaseline();
  assert.equal(rA.clean_transaction_baseline, false);
  assert.equal(rA.id_allocations_integrity.valid, false);
  assert.ok(rA.id_allocations_integrity.errors.includes('ROW_12:UNRESOLVED_TARGET_PRIMARY_KEY(tab=FactoryLocations,reason=NO_AUTHORITATIVE_PRIMARY_KEY_DEFINITION)'));
  vmA.assertZeroWrites('25a');

  // 25b. Ambiguous code-contract PK definition (multi-key array and comma-separated string)
  const fAmbig = makeValidTenAllocationFixture();
  fAmbig.Products = [['product_id', 'sku'], ['PRD-20261128-00001', 'SKU-1']];
  fAmbig.IdAllocations.push([
    'ALLOC-0000011',
    'Products',
    'PRD-20261128-00001',
    'nonce-prd-ambig',
    '2026-11-28T10:11:01+05:30',
  ]);
  const vmB = createCutoverVm(fAmbig, {
    postLoadScript: `KS_P3.TABLES.Products.idHeader = ['product_id', 'sku'];`,
  });
  const rB = vmB.ctx.ksVerifyCleanLiveBaseline();
  assert.equal(rB.clean_transaction_baseline, false);
  assert.equal(rB.id_allocations_integrity.valid, false);
  assert.ok(rB.id_allocations_integrity.errors.some((e) => e.includes('ROW_12:UNRESOLVED_TARGET_PRIMARY_KEY(tab=Products,reason=AMBIGUOUS_PRIMARY_KEY_DEFINITION')));
  vmB.assertZeroWrites('25b');

  // 25c. Conflicting PK schema across authoritative code contracts (BootstrapOwnerHandler vs Config for AuditLog, and KS_P2_TABLES vs KS_P3.TABLES for Products)
  const fConflict = makeValidTenAllocationFixture();
  fConflict.Products = [['product_id', 'sku'], ['PRD-20261128-00001', 'SKU-1']];
  fConflict.IdAllocations.push([
    'ALLOC-0000011',
    'Products',
    'PRD-20261128-00001',
    'nonce-prd-conflict',
    '2026-11-28T10:11:02+05:30',
  ]);
  const vmC = createCutoverVm(fConflict, {
    postLoadScript: `
      KS_AUDIT_LOG_REQUIRED_HEADERS = ['wrong_audit_pk', 'event_datetime'];
      KS_P2_TABLES.Products.idHeader = 'sku';
    `,
  });
  const rC = vmC.ctx.ksVerifyCleanLiveBaseline();
  assert.equal(rC.clean_transaction_baseline, false);
  assert.equal(rC.id_allocations_integrity.valid, false);
  assert.ok(rC.id_allocations_integrity.errors.some((e) => e.includes('UNRESOLVED_TARGET_PRIMARY_KEY(tab=AuditLog,reason=CONFLICTING_PRIMARY_KEY_SCHEMA(audit_id,wrong_audit_pk))')));
  assert.ok(rC.id_allocations_integrity.errors.some((e) => e.includes('UNRESOLVED_TARGET_PRIMARY_KEY(tab=Products,reason=CONFLICTING_PRIMARY_KEY_SCHEMA(product_id,sku))')));
  vmC.assertZeroWrites('25c');

  // 25d. Physical target sheet AuthUsers missing its authoritative PK header 'auth_id' (only has FK 'user_id' and alternate unique 'username')
  const fMissingPkCol = makeValidTenAllocationFixture();
  fMissingPkCol.AuthUsers = [
    ['user_id', 'username', 'role'],
    ['AUTH-20261128-00001', 'owner', 'OWNER_ADMIN'],
  ];
  const vmD = createCutoverVm(fMissingPkCol);
  const rD = vmD.ctx.ksVerifyCleanLiveBaseline();
  assert.equal(rD.clean_transaction_baseline, false);
  assert.equal(rD.id_allocations_integrity.valid, false);
  assert.ok(rD.id_allocations_integrity.errors.some((e) => e.includes('ROW_3:TARGET_PRIMARY_KEY_HEADER_INVALID(tab=AuthUsers,pk=auth_id')));
  vmD.assertZeroWrites('25d');
});

// 26. Mission 29B-1C: All 9 approved primary-key mappings resolve from actual repository code contracts and verify cleanly
test('26. Mission 29B-1C: All 9 approved primary-key mappings resolve from authoritative code contracts and match PK records cleanly', () => {
  const APPROVED_9 = [
    ['IdAllocations', 'allocation_id', 'ALLOC-0000001'],
    ['AuditLog', 'audit_id', 'AUD-20261128-00001'],
    ['ExceptionRegister', 'exception_id', 'EXC-20261128-00001'],
    ['Users', 'user_id', 'USR-20261128-00001'],
    ['AuthUsers', 'auth_id', 'AUTH-20261128-00001'],
    ['Products', 'product_id', 'PRD-20261128-00001'],
    ['RawMaterials', 'raw_material_id', 'RM-20261128-00001'],
    ['Customers', 'customer_id', 'CUST-20261128-00001'],
    ['Suppliers', 'supplier_id', 'SUP-20261128-00001'],
  ];

  const fixture = makeValidTenAllocationFixture();
  // Remove DBV5_FIELD_DICTIONARY_3074 completely to prove zero dictionary dependency for the 9 approved mappings
  fixture.DBV5_FIELD_DICTIONARY_3074 = null;

  fixture.Products = [
    ['product_id', 'sku', 'product_name'],
    ['PRD-20261128-00001', 'KS-SKU-001', 'Moong Master 200g'],
  ];
  fixture.RawMaterials = [
    ['raw_material_id', 'material_name', 'unit'],
    ['RM-20261128-00001', 'Moong Dal', 'KG'],
  ];
  fixture.Customers = [
    ['customer_id', 'customer_type', 'shop_name'],
    ['CUST-20261128-00001', 'RETAIL', 'Mahalaxmi Mart'],
  ];
  fixture.Suppliers = [
    ['supplier_id', 'supplier_name', 'mobile'],
    ['SUP-20261128-00001', 'Kisan Agro Traders', '9822000001'],
  ];
  // Add ExceptionRegister row matching EXC-20261128-00001 (validated directly via ksValidateIdAllocationsIntegrity_)
  fixture.ExceptionRegister.push([
    'EXC-20261128-00001', '2026-11-28T10:12:00+05:30', 'LOW', 'test', 'Users', 'USR-20261128-00001',
    'Note', '{}', 'OWNER', '', 'OPEN', '', '', '',
  ]);

  fixture.IdAllocations.push(
    ['ALLOC-0000011', 'IdAllocations', 'ALLOC-0000001', 'nonce-approved-idalloc', '2026-11-28T10:12:00+05:30'],
    ['ALLOC-0000012', 'ExceptionRegister', 'EXC-20261128-00001', 'nonce-approved-exc', '2026-11-28T10:12:01+05:30'],
    ['ALLOC-0000013', 'Products', 'PRD-20261128-00001', 'nonce-approved-prd', '2026-11-28T10:12:02+05:30'],
    ['ALLOC-0000014', 'RawMaterials', 'RM-20261128-00001', 'nonce-approved-rm', '2026-11-28T10:12:03+05:30'],
    ['ALLOC-0000015', 'Customers', 'CUST-20261128-00001', 'nonce-approved-cust', '2026-11-28T10:12:04+05:30'],
    ['ALLOC-0000016', 'Suppliers', 'SUP-20261128-00001', 'nonce-approved-sup', '2026-11-28T10:12:05+05:30']
  );

  const beforeSnapshot = JSON.stringify(fixture.IdAllocations);
  const { ctx, spreadsheet, sheets, assertZeroWrites } = createCutoverVm(fixture);

  // Direct PK contract resolution assertion for all 9 approved tables
  for (const [tab, expectedPk] of APPROVED_9) {
    const res = ctx.ksResolveTargetPrimaryKeyHeader_(tab);
    assert.equal(res.ok, true, `${tab}: expected ok=true, got ${JSON.stringify(res)}`);
    assert.equal(res.pkHeader, expectedPk, `${tab}: expected PK '${expectedPk}', got '${res.pkHeader}'`);
    assert.equal(res.reason, null, `${tab}: expected reason=null`);
  }

  // End-to-end validator run covering all 9 approved tables with matching PK rows
  const integ = ctx.ksValidateIdAllocationsIntegrity_(spreadsheet);
  assert.equal(integ.valid, true, `Expected valid=true across all 9 approved tables, got errors=${JSON.stringify(integ.errors)}`);
  assert.equal(integ.row_count, 16);
  assert.equal(integ.blocking_issue_count, 0);
  assert.equal(integ.missing_target_record_warning_count, 0);
  assert.deepEqual(Array.from(integ.errors), []);
  assert.deepEqual(Array.from(integ.warnings), []);
  assert.equal(JSON.stringify(sheets.get('IdAllocations')._rawData()), beforeSnapshot, 'IdAllocations rows must remain unchanged');
  assertZeroWrites('26');
});

// 27. Mission 29B-1C: All 11 unresolved tables remain blocked with UNRESOLVED_TARGET_PRIMARY_KEY even when DBV5_FIELD_DICTIONARY_3074 marks UNIQUE
test('27. Mission 29B-1C: All 11 unresolved tables fail closed with UNRESOLVED_TARGET_PRIMARY_KEY even with UNIQUE dictionary entries', () => {
  const UNRESOLVED_11 = [
    ['DocumentRegister', 'document_id', 'DOC-20261128-00001'],
    ['Products_SKU', 'sku_id', 'SKU-20261128-00001'],
    ['ProductPrices', 'price_id', 'PRC-20261128-00001'],
    ['PackagingMaterials', 'packaging_material_id', 'PKG-20261128-00001'],
    ['FactoryLocations', 'factory_location_id', 'FAC-20261128-00001'],
    ['Warehouses', 'warehouse_id', 'WH-20261128-00001'],
    ['RecipeVersions', 'recipe_version_id', 'RCP-20261128-00001'],
    ['RecipeIngredients', 'recipe_ingredient_id', 'RCPI-20261128-00001'],
    ['ShiftSchedules', 'shift_schedule_id', 'SHF-20261128-00001'],
    ['FinancialPeriods', 'financial_period_id', 'FP-20261128-00001'],
    ['Employees', 'employee_id', 'EMP-20261128-00001'],
  ];

  const fixture = makeValidTenAllocationFixture();
  // Populate physical sheets AND DBV5_FIELD_DICTIONARY_3074 Uniqueness='UNIQUE' rows for all 11 unresolved tables
  UNRESOLVED_11.forEach(([tab, col, sampleId], idx) => {
    fixture[tab] = [
      [col, 'name'],
      [sampleId, 'Test ' + tab],
    ];
    fixture.DBV5_FIELD_DICTIONARY_3074.push([tab, 1, col, 'TEXT', 'YES', 'UNIQUE', '']);
    fixture.IdAllocations.push([
      'ALLOC-' + String(11 + idx).padStart(7, '0'),
      tab,
      sampleId,
      'nonce-unresolved-' + idx,
      '2026-11-28T10:15:' + String(idx).padStart(2, '0') + '+05:30',
    ]);
  });

  const beforeSnapshot = JSON.stringify(fixture.IdAllocations);
  const { ctx, sheets, assertZeroWrites } = createCutoverVm(fixture);

  // Direct PK resolution check: every one of the 11 tables must fail closed
  for (const [tab] of UNRESOLVED_11) {
    const res = ctx.ksResolveTargetPrimaryKeyHeader_(tab);
    assert.equal(res.ok, false, `${tab} must NOT resolve a primary key`);
    assert.equal(res.pkHeader, null);
    assert.equal(res.reason, 'NO_AUTHORITATIVE_PRIMARY_KEY_DEFINITION');
  }

  // End-to-end baseline check: all 11 rows must report UNRESOLVED_TARGET_PRIMARY_KEY
  const report = ctx.ksVerifyCleanLiveBaseline();
  const integ = report.id_allocations_integrity;
  assert.equal(report.clean_transaction_baseline, false);
  assert.equal(integ.valid, false);
  assert.equal(integ.blocking_issue_count, 11);

  UNRESOLVED_11.forEach(([tab], idx) => {
    const expectedRowNum = 12 + idx;
    const expectedErr = `ROW_${expectedRowNum}:UNRESOLVED_TARGET_PRIMARY_KEY(tab=${tab},reason=NO_AUTHORITATIVE_PRIMARY_KEY_DEFINITION)`;
    assert.ok(integ.errors.includes(expectedErr), `Missing expected blocking error: ${expectedErr}`);
  });

  assert.equal(JSON.stringify(sheets.get('IdAllocations')._rawData()), beforeSnapshot, 'IdAllocations rows must remain unchanged');
  assertZeroWrites('27');
});

// 28. Mission 29B-1C: UNIQUE alternate keys (Products.sku, AuthUsers.username, dictionary UNIQUE, contract .unique-only) can NEVER become a PK
test('28. Mission 29B-1C: UNIQUE alternate keys (Products.sku, AuthUsers.username, dictionary UNIQUE, .unique-only contract) cannot act as primary key', () => {
  // 28a. Products.sku & AuthUsers.username hold the allocated ID, while PK columns hold different IDs -> MUST NOT match
  const fixture = makeValidTenAllocationFixture();
  fixture.Products = [
    ['product_id', 'sku', 'product_name'],
    ['PRD-20261128-99999', 'PRD-20261128-00001', 'Alternate Unique Key Only'],
  ];
  fixture.AuthUsers.push([
    'AUTH-20261128-99999', 'USR-20261128-00001', 'AUTH-20261128-00002', 'hash', 'PA', 'TRUE', '2026-11-28T10:16:00+05:30', 'FALSE', '',
  ]);
  fixture.DBV5_FIELD_DICTIONARY_3074.push(
    ['Products', 1, 'product_id', 'TEXT', 'YES', 'UNIQUE', ''],
    ['Products', 2, 'sku', 'TEXT', 'YES', 'UNIQUE', ''],
    ['AuthUsers', 3, 'username', 'TEXT', 'YES', 'UNIQUE', '']
  );
  fixture.IdAllocations.push(
    ['ALLOC-0000011', 'Products', 'PRD-20261128-00001', 'nonce-alt-sku', '2026-11-28T10:16:00+05:30'],
    ['ALLOC-0000012', 'AuthUsers', 'AUTH-20261128-00002', 'nonce-alt-username', '2026-11-28T10:16:01+05:30']
  );

  const vmA = createCutoverVm(fixture);
  const rA = vmA.ctx.ksVerifyCleanLiveBaseline();
  const integA = rA.id_allocations_integrity;
  assert.equal(integA.valid, true, 'Missing PK rows remain POL-002 warnings');
  assert.equal(integA.missing_target_record_warning_count, 2, 'Alternate UNIQUE column values must NEVER satisfy PK lookup');
  assert.ok(integA.warnings.some((w) => w.includes('ROW_12:MISSING_TARGET_RECORD_OWNER_REVIEW(tab=Products,pk=product_id,allocated_id=PRD-20261128-***001)')));
  assert.ok(integA.warnings.some((w) => w.includes('ROW_13:MISSING_TARGET_RECORD_OWNER_REVIEW(tab=AuthUsers,pk=auth_id,allocated_id=AUTH-20261128-***002)')));
  vmA.assertZeroWrites('28a');

  // 28b. A table contract that defines ONLY .unique (no .idHeader) MUST fail closed with UNRESOLVED_TARGET_PRIMARY_KEY
  const fUniqueOnly = makeValidTenAllocationFixture();
  fUniqueOnly.DocumentRegister = [['document_id', 'doc_code'], ['DOC-20261128-00001', 'DOC-1']];
  fUniqueOnly.IdAllocations.push([
    'ALLOC-0000011',
    'DocumentRegister',
    'DOC-20261128-00001',
    'nonce-unique-only',
    '2026-11-28T10:16:02+05:30',
  ]);
  const vmB = createCutoverVm(fUniqueOnly, {
    postLoadScript: `
      KS_P3.TABLES.DocumentRegister = { required: ['document_id', 'doc_code'], unique: ['document_id', 'doc_code'] };
    `,
  });
  const rB = vmB.ctx.ksVerifyCleanLiveBaseline();
  assert.equal(rB.clean_transaction_baseline, false);
  assert.equal(rB.id_allocations_integrity.valid, false);
  assert.ok(rB.id_allocations_integrity.errors.includes('ROW_12:UNRESOLVED_TARGET_PRIMARY_KEY(tab=DocumentRegister,reason=NO_AUTHORITATIVE_PRIMARY_KEY_DEFINITION)'));
  vmB.assertZeroWrites('28b');
});

let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    t.fn();
    console.log(`PASS: ${t.name}`);
    passed++;
  } catch (err) {
    console.error(`FAIL: ${t.name}`);
    console.error(err && err.stack ? err.stack : err);
    failed++;
  }
}

console.log(`\nMission 29B-1B/1C VM Test Summary: ${passed}/${tests.length} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
