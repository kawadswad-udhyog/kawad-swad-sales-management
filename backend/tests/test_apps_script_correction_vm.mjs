/**
 * KAWAD SWAD ERP — CONSOLIDATED APPS SCRIPT CORRECTION VM VERIFICATION SUITE
 *
 * Strictly local Node.js VM harness exercising real Apps Script files across
 * categories A through H:
 *   A. Bridge dispatch contracts (allowlist, retired actions, missing handler, zero fallback)
 *   B. ScriptLock ownership & propagation (no premature release, single lock lifecycle across nested engines, lock violations, timeout)
 *   C. Authoritative ID allocation (zero duplicate IdAllocations, zero nonce fallback, monotonic uniqueness, multi-record allocated_records)
 *   D. Validate before first write (zero partial rows/IDs on validation failures, PK overwrite protection, bad headers)
 *   E. Partial-write quarantine & recovery (non-destructive preservation, ExceptionRegister quarantine, blind-retry blocking, zero false CONFIRMED audit)
 *   F. Accounting engine controls (balanced/unbalanced, closed period, unconfigured FinancialPeriods fail-closed + explicit bootstrap override, inactive COA)
 *   G. Post-write read-back verification (mandatory fields, PK integrity, parent FK integrity)
 *   H. Security & RBAC (HMAC, timestamp skew, payload_hash conflict, AUDITOR / non-Owner RBAC)
 *
 * Zero network calls, zero live spreadsheet access, zero production mutations.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const APPS_SCRIPT_DIR = path.join(REPO_ROOT, 'apps_script');
const SHARED_SECRET = 'S'.repeat(64);

let passedCount = 0;
function pass(label) {
  passedCount += 1;
  console.log(`PASS [${String(passedCount).padStart(2, '0')}]: ${label}`);
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str), 'utf8').digest('hex');
}

function hmacSha256Hex(message, secret) {
  return crypto.createHmac('sha256', String(secret)).update(String(message), 'utf8').digest('hex');
}

function stableJson(val) {
  if (val === null || val === undefined || typeof val !== 'object') {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return '[' + val.map(stableJson).join(',') + ']';
  }
  const keys = Object.keys(val).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableJson(val[k])).join(',') + '}';
}

function buildCanonicalEnvelope(action, targetTab, actorUserId, actorRole, timestamp, nonce, correlationId, payloadHash) {
  return [
    '2.0',
    action,
    targetTab,
    actorUserId,
    actorRole,
    timestamp,
    nonce,
    correlationId,
    payloadHash
  ].join('|');
}

class MockSheet {
  constructor(name, rows = [], hooks = {}) {
    this.name = name;
    this.rows = rows.map(r => r.slice());
    this.hooks = hooks;
    this.writeCount = 0;
  }
  getName() { return this.name; }
  getLastRow() { return this.rows.length; }
  getLastColumn() { return this.rows.length > 0 ? this.rows[0].length : 0; }
  getDataRange() {
    const self = this;
    return {
      getValues() {
        return self.rows.map(r => r.slice());
      }
    };
  }
  getRange(row, col, numRows = 1, numCols = 1) {
    const self = this;
    return {
      getValues() {
        const out = [];
        for (let r = 0; r < numRows; r++) {
          const rowArr = self.rows[row - 1 + r] || [];
          const slice = [];
          for (let c = 0; c < numCols; c++) {
            const v = rowArr[col - 1 + c];
            slice.push(v === undefined ? '' : v);
          }
          out.push(slice);
        }
        return out;
      },
      getValue() {
        return this.getValues()[0][0];
      },
      setValues(values) {
        self.writeCount += 1;
        if (typeof self.hooks.beforeSetValues === 'function') {
          self.hooks.beforeSetValues({ sheetName: self.name, row, col, numRows, numCols, values, writeCount: self.writeCount });
        }
        for (let r = 0; r < values.length; r++) {
          const targetIdx = row - 1 + r;
          while (self.rows.length <= targetIdx) {
            self.rows.push(new Array(self.getLastColumn() || numCols).fill(''));
          }
          const src = values[r];
          for (let c = 0; c < src.length; c++) {
            self.rows[targetIdx][col - 1 + c] = src[c];
          }
        }
        if (typeof self.hooks.afterSetValues === 'function') {
          self.hooks.afterSetValues({ sheetName: self.name, row, col, values, rows: self.rows, writeCount: self.writeCount });
        }
      },
      setValue(val) {
        this.setValues([[val]]);
      }
    };
  }
  appendRow(arr) {
    this.getRange(this.getLastRow() + 1, 1, 1, arr.length).setValues([arr.slice()]);
  }
}

function buildUnifiedFixtureSheets(overrides = {}) {
  const base = {
    Users: [
      ['user_id', 'username', 'full_name', 'email', 'role', 'status', 'is_active', 'created_at'],
      ['USR-OWNER-001', 'owner', 'Owner Admin', 'owner@kawadswad.in', 'OWNER_ADMIN', 'ACTIVE', 'true', '2026-01-01T00:00:00Z'],
      ['USR-AUD-001', 'auditor', 'Audit User', 'auditor@kawadswad.in', 'AUDITOR', 'ACTIVE', 'true', '2026-01-01T00:00:00Z'],
      ['USR-SALES-001', 'salesman', 'Field Sales', 'sales@kawadswad.in', 'FIELD_SALESMAN', 'ACTIVE', 'true', '2026-01-01T00:00:00Z']
    ],
    IdAllocations: [
      ['allocation_id', 'tab_name', 'allocated_id', 'nonce', 'created_at']
    ],
    AuditLog: [
      ['audit_id', 'event_datetime', 'actor_user_id', 'action', 'entity_type', 'entity_id', 'field_changed', 'old_value', 'new_value', 'reason', 'approved_by_user_id', 'related_record_id']
    ],
    ExceptionRegister: [
      ['exception_id', 'created_at', 'severity', 'source_function', 'tab_name', 'reference_id', 'error_message', 'payload_json', 'assigned_owner', 'due_date', 'status', 'resolution_notes', 'resolved_by', 'resolved_at']
    ],
    // Bridge canonical sheets
    Customers: [
      ['customer_id', 'customer_name', 'phone', 'city', 'status', 'created_at', 'nonce'],
      ['CUST-SEED-001', 'Seed Kirana', '9999999999', 'Indore', 'ACTIVE', '2026-01-01T00:00:00Z', 'SEED']
    ],
    Sales: [
      ['sale_id', 'customer_id', 'sale_date', 'bill_total', 'amount_paid', 'payment_status', 'status', 'created_at', 'created_by', 'nonce']
    ],
    SaleItems: [
      ['sale_item_id', 'sale_id', 'product_id', 'quantity', 'unit_price', 'line_total']
    ],
    SalesmanStockLedger: [
      ['ledger_id', 'salesman_id', 'product_id', 'quantity_change', 'reference_id', 'created_at']
    ],
    Payments: [
      ['payment_id', 'sale_id', 'customer_id', 'payment_date', 'amount', 'payment_mode', 'status', 'created_at', 'created_by', 'nonce']
    ],
    ChartOfAccounts: [
      ['account_code', 'account_name', 'account_type', 'is_active', 'status'],
      ['1001', 'Cash In Hand', 'ASSET', 'TRUE', 'ACTIVE'],
      ['1002', 'Bank Account', 'ASSET', 'TRUE', 'ACTIVE'],
      ['1110-PETTY-CASH', 'Petty Cash', 'ASSET', 'TRUE', 'ACTIVE'],
      ['1120-BANK-MAIN', 'Main Bank Account', 'ASSET', 'TRUE', 'ACTIVE'],
      ['1150-EMPLOYEE-ADVANCES', 'Employee Advances Receivable', 'ASSET', 'TRUE', 'ACTIVE'],
      ['4001', 'Sales Revenue', 'REVENUE', 'TRUE', 'ACTIVE'],
      ['5120-DIRECT-PRODUCTION-LABOUR', 'Direct Production Labour', 'EXPENSE', 'TRUE', 'ACTIVE'],
      ['5250-SALARIES-AND-WAGES', 'Salaries and Wages', 'EXPENSE', 'TRUE', 'ACTIVE'],
      ['9999', 'Inactive Legacy Account', 'EXPENSE', 'FALSE', 'INACTIVE']
    ],
    AccountingPeriods: [
      ['period_id', 'period_name', 'start_date', 'end_date', 'status'],
      ['PER-2026-11', 'Nov 2026', '2026-11-01', '2026-11-30', 'OPEN'],
      ['PER-2026-10', 'Oct 2026', '2026-10-01', '2026-10-31', 'CLOSED']
    ],
    JournalHeaders: [
      ['journal_id', 'journal_date', 'entry_date', 'voucher_type', 'reference_type', 'reference_id', 'narration', 'total_debit', 'total_credit', 'status', 'created_at', 'created_by', 'nonce']
    ],
    JournalLines: [
      ['line_id', 'journal_id', 'account_code', 'debit', 'credit', 'narration']
    ],
    // Blueprint v2.0 standalone engine sheets (real DBV5_FIELD_DICTIONARY_3074 schemas)
    FinancialPeriods: [
      ['period_id', 'period_name', 'start_date', 'end_date', 'is_closed', 'status'],
      ['FPER-2026-11', 'Nov 2026', '2026-11-01', '2026-11-30', 'FALSE', 'OPEN'],
      ['FPER-2026-10', 'Oct 2026', '2026-10-01', '2026-10-31', 'TRUE', 'CLOSED']
    ],
    JournalEntries: [
      ['record_id', 'journal_entrie_id', 'reference_type', 'reference_id', 'record_date', 'description', 'quantity', 'unit', 'amount', 'owner_user_id', 'status', 'created_at', 'created_by', 'notes']
    ],
    JournalEntryLines: [
      ['record_id', 'journal_entry_line_id', 'parent_record_id', 'line_number', 'item_type', 'item_id', 'description', 'quantity', 'unit', 'unit_rate', 'tax_rate', 'line_amount', 'status', 'created_at', 'created_by', 'notes']
    ],
    SalesOrders: [
      ['record_id', 'sales_order_id', 'order_number', 'order_datetime', 'channel_id', 'customer_id', 'customer_name_snapshot', 'customer_phone_snapshot', 'billing_address_json', 'shipping_address_json', 'subtotal', 'discount_amount', 'tax_amount', 'shipping_amount', 'grand_total', 'payment_status', 'fulfilment_status', 'external_order_id', 'status', 'created_at', 'created_by', 'notes'],
      ['SO-SEED-001', 'SO-SEED-001', 'SO-001', '2026-11-01T00:00:00Z', 'WHOLESALE', 'CUST-SEED-001', 'Seed Kirana', '9999999999', '{}', '{}', 1000, 0, 50, 0, 1050, 'UNPAID', 'OPEN', '', 'CONFIRMED', '2026-11-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    SalesOrderItems: [
      ['record_id', 'sales_order_item_id', 'sales_order_id', 'product_id', 'sku', 'product_name_snapshot', 'pack_weight_g', 'quantity', 'unit_price', 'discount_amount', 'tax_rate', 'line_total', 'inventory_lot_id', 'status', 'created_at', 'created_by', 'notes']
    ],
    SalesInvoices: [
      ['record_id', 'sales_invoice_id', 'invoice_number', 'sales_order_id', 'invoice_date', 'customer_id', 'billing_gstin', 'place_of_supply', 'taxable_value', 'cgst_amount', 'sgst_amount', 'igst_amount', 'total_tax', 'invoice_total', 'irn', 'e_way_bill_number', 'status', 'created_at', 'created_by', 'notes'],
      ['INV-SEED-001', 'INV-SEED-001', 'INV-001', 'SO-SEED-001', '2026-11-02', 'CUST-SEED-001', '', 'MP', 1000, 25, 25, 0, 50, 1050, '', '', 'POSTED', '2026-11-02T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    SalesInvoiceItems: [
      ['record_id', 'sales_invoice_item_id', 'parent_record_id', 'line_number', 'item_type', 'item_id', 'description', 'quantity', 'unit', 'unit_rate', 'tax_rate', 'line_amount', 'status', 'created_at', 'created_by', 'notes']
    ],
    CustomerPayments: [
      ['record_id', 'customer_payment_id', 'customer_id', 'sales_order_id', 'sales_invoice_id', 'payment_date', 'payment_method_id', 'amount_received', 'transaction_reference', 'gateway_fee', 'net_settlement', 'status', 'created_at', 'created_by', 'notes']
    ],
    CustomerPaymentAllocations: [
      ['record_id', 'customer_payment_allocation_id', 'party_type', 'party_id', 'reference_type', 'reference_id', 'transaction_date', 'payment_method', 'amount', 'reference_number', 'recorded_by', 'status', 'created_at', 'created_by', 'notes']
    ],
    Products: [
      ['product_id', 'product_name', 'sku', 'status'],
      ['PRD-SEED-001', 'Urad Papad 500g', 'KS-UP-500', 'ACTIVE']
    ],
    RawMaterials: [
      ['raw_material_id', 'material_name', 'unit', 'status'],
      ['RM-SEED-001', 'Urad Dal', 'KG', 'ACTIVE']
    ],
    Warehouses: [
      ['warehouse_id', 'warehouse_name', 'status'],
      ['WH-SEED-001', 'Main Factory Store', 'ACTIVE']
    ],
    InventoryLots: [
      ['record_id', 'inventory_lot_id', 'item_type', 'item_id', 'lot_number', 'supplier_lot_number', 'manufacture_date', 'received_date', 'expiry_date', 'warehouse_id', 'storage_location_id', 'quantity_received', 'quantity_available', 'unit', 'unit_cost', 'quality_status', 'status', 'created_at', 'created_by', 'updated_at', 'updated_by', 'notes'],
      ['LOT-SEED-001', 'LOT-SEED-001', 'BULK_WIP', 'PRD-SEED-001', 'BULK-PO-SEED-001', '', '2026-11-01', '2026-11-01', '2027-05-01', 'WH-SEED-001', 'LOC-01', 100, 100, 'KG', 150, 'RELEASED', 'ACTIVE', '2026-11-01T00:00:00Z', 'USR-OWNER-001', '2026-11-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    InventoryMovements: [
      ['record_id', 'movement_id', 'movement_datetime', 'item_type', 'item_id', 'inventory_lot_id', 'movement_type', 'quantity_in', 'quantity_out', 'unit', 'from_location_id', 'to_location_id', 'reference_type', 'reference_id', 'unit_cost', 'total_cost', 'performed_by', 'approved_by', 'status', 'created_at', 'created_by', 'notes'],
      ['MOV-SEED-001', 'MOV-SEED-001', '2026-11-01T00:00:00Z', 'BULK_WIP', 'PRD-SEED-001', 'LOT-SEED-001', 'PRODUCTION_OUTPUT', 100, 0, 'KG', 'FACTORY', 'WH-SEED-001', 'PRODUCTION', 'PO-SEED-001', 150, 15000, 'USR-OWNER-001', 'USR-OWNER-001', 'POSTED', '2026-11-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    ProductionOrders: [
      ['record_id', 'production_order_id', 'order_number', 'production_plan_id', 'product_id', 'recipe_id', 'recipe_version_id', 'planned_quantity_kg', 'scheduled_start', 'scheduled_end', 'actual_start', 'actual_end', 'supervisor_user_id', 'status', 'created_at', 'created_by', 'notes'],
      ['PO-SEED-001', 'PO-SEED-001', 'PO-001', '', 'PRD-SEED-001', 'REC-001', 'RV-001', 100, '2026-11-05', '2026-11-06', '', '', 'USR-OWNER-001', 'IN_PROGRESS', '2026-11-05T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    MaterialConsumption: [
      ['record_id', 'consumption_id', 'production_batch_id', 'material_issue_id', 'raw_material_id', 'inventory_lot_id', 'planned_quantity', 'actual_quantity', 'unit', 'variance_quantity', 'recorded_by', 'status', 'created_at', 'created_by', 'notes']
    ],
    ProductionOutputs: [
      ['record_id', 'production_output_id', 'production_batch_id', 'product_id', 'output_lot_id', 'output_type', 'quantity', 'unit', 'quality_status', 'recorded_by', 'status', 'created_at', 'created_by', 'notes']
    ],
    ProcessLosses: [
      ['record_id', 'process_loss_id', 'production_batch_id', 'process_stage', 'loss_type', 'quantity', 'unit', 'reason', 'approved_by', 'status', 'created_at', 'created_by', 'notes']
    ],
    FinishedGoodsQualityChecks: [
      ['record_id', 'finished_qc_id', 'product_lot_id', 'check_datetime', 'parameter_name', 'measured_value', 'unit', 'result', 'checked_by', 'release_status', 'approved_by', 'status', 'created_at', 'created_by', 'notes']
    ],
    PackagingOutputs: [
      ['record_id', 'packaging_output_id', 'packaging_batch_id', 'product_id', 'sku', 'product_lot_id', 'pack_weight_g', 'packet_count', 'net_weight_kg', 'recorded_by', 'status', 'created_at', 'created_by', 'notes']
    ],
    PackagingLosses: [
      ['record_id', 'packaging_loss_id', 'packaging_batch_id', 'loss_quantity_kg', 'reason', 'status', 'created_at', 'created_by']
    ],
    Employees: [
      ['record_id', 'employee_id', 'employee_code', 'full_name', 'mobile', 'email', 'designation', 'department', 'employment_type', 'joining_date', 'exit_date', 'employment_status', 'reporting_manager_id', 'address', 'emergency_contact', 'bank_details_reference', 'active', 'status', 'created_at', 'created_by', 'notes'],
      ['EMP-SEED-GIG', 'EMP-SEED-GIG', 'E001', 'Ramesh Gig', '9000000011', '', 'Worker', 'Production', 'GIG', '2026-01-01', '', 'ACTIVE', '', '', '', '', 'TRUE', 'ACTIVE', '2026-01-01T00:00:00Z', 'USR-OWNER-001', 'SEED'],
      ['EMP-SEED-FIX', 'EMP-SEED-FIX', 'E002', 'Suresh Fixed', '9000000012', '', 'Supervisor', 'Production', 'FIXED', '2026-01-01', '', 'ACTIVE', '', '', '', '', 'TRUE', 'ACTIVE', '2026-01-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    ProductionWorkerEntries: [
      ['record_id', 'worker_entry_id', 'production_batch_id', 'employee_id', 'work_date', 'task_type', 'hours_worked', 'units_completed', 'rate', 'amount', 'verified_by', 'status', 'created_at', 'created_by', 'updated_at', 'updated_by', 'notes'],
      ['WPE-SEED-001', 'WPE-SEED-001', 'PO-SEED-001', 'EMP-SEED-GIG', '2026-11-10', 'ROLLING', 0, 20, 15, 300, 'USR-OWNER-001', 'VERIFIED', '2026-11-10T00:00:00Z', 'USR-OWNER-001', '2026-11-10T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    EmployeeAdvances: [
      ['record_id', 'employee_advance_id', 'employee_id', 'period_start', 'period_end', 'record_date', 'quantity_or_days', 'amount', 'approval_status', 'approved_by', 'payment_status', 'status', 'created_at', 'created_by', 'notes']
    ],
    SalaryPayments: [
      ['record_id', 'salary_payment_id', 'party_type', 'party_id', 'reference_type', 'reference_id', 'transaction_date', 'payment_method', 'amount', 'reference_number', 'recorded_by', 'status', 'created_at', 'created_by', 'notes']
    ]
  };
  return Object.assign(base, overrides);
}

function createHarness(options = {}) {
  const {
    sheetOverrides = {},
    sheetHooks = {},
    includeDomainHandlers = true,
    activeUserEmail = 'owner@kawadswad.in',
    lockShouldTimeout = false,
    omitSheets = []
  } = options;

  const rawSheets = buildUnifiedFixtureSheets(sheetOverrides);
  const sheets = new Map();
  for (const [name, rows] of Object.entries(rawSheets)) {
    if (omitSheets.includes(name)) continue;
    sheets.set(name, new MockSheet(name, rows, sheetHooks[name] || {}));
  }

  const lockSpy = {
    held: false,
    waitLockCount: 0,
    releaseLockCount: 0,
    events: []
  };

  const scriptLock = {
    waitLock(ms) {
      lockSpy.waitLockCount += 1;
      lockSpy.events.push({ op: 'waitLock', ms, alreadyHeld: lockSpy.held });
      if (lockShouldTimeout) {
        throw new Error('Could not obtain lock after ' + ms + ' ms.');
      }
      lockSpy.held = true;
    },
    hasLock() {
      return lockSpy.held;
    },
    releaseLock() {
      lockSpy.releaseLockCount += 1;
      lockSpy.events.push({ op: 'releaseLock', wasHeld: lockSpy.held });
      lockSpy.held = false;
    }
  };

  const props = new Map([
    ['SALES_APPS_SCRIPT_SHARED_SECRET', SHARED_SECRET],
    ['KS_BRIDGE_SHARED_SECRET', SHARED_SECRET],
    ['KS_WEBHOOK_SECRET', SHARED_SECRET]
  ]);

  const spreadsheet = {
    getSheetByName(name) {
      return sheets.get(name) || null;
    },
    getOwner() {
      return { getEmail() { return 'owner@kawadswad.in'; } };
    },
    flushCount: 0
  };

  const ctx = vm.createContext({
    console,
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
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    Logger: { log() {} },
    SpreadsheetApp: {
      getActiveSpreadsheet() { return spreadsheet; },
      flush() { spreadsheet.flushCount += 1; }
    },
    LockService: {
      getScriptLock() { return scriptLock; }
    },
    PropertiesService: {
      getScriptProperties() {
        return {
          getProperty(k) { return props.has(k) ? props.get(k) : null; },
          setProperty(k, v) { props.set(k, String(v)); }
        };
      }
    },
    Session: {
      getActiveUser() {
        return { getEmail() { return activeUserEmail; } };
      }
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput(text) {
        return {
          _text: text,
          setMimeType() { return this; },
          getContent() { return this._text; }
        };
      }
    },
    Utilities: {
      Charset: { UTF_8: 'utf8' },
      DigestAlgorithm: { SHA_256: 'sha256' },
      getUuid() {
        return crypto.randomUUID();
      },
      formatDate(d, tz, fmt) {
        const dt = d instanceof Date ? d : new Date(d);
        const y = dt.getUTCFullYear();
        const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
        const day = String(dt.getUTCDate()).padStart(2, '0');
        if (fmt === 'yyyyMMdd') return `${y}${m}${day}`;
        return `${y}-${m}-${day}`;
      },
      computeHmacSha256Signature(msg, secret) {
        const buf = crypto.createHmac('sha256', String(secret)).update(String(msg), 'utf8').digest();
        return Array.from(buf).map(b => (b > 127 ? b - 256 : b));
      },
      computeDigest(_alg, msg) {
        const buf = crypto.createHash('sha256').update(String(msg), 'utf8').digest();
        return Array.from(buf).map(b => (b > 127 ? b - 256 : b));
      }
    }
  });

  const loadOrder = [
    'Config.js',
    'SchemaRegistry.js',
    'SafeWriter.js',
    'IdAllocator.js',
    'AuditAndExceptions.js',
    'AuthAndMenu.js',
    'AccountingEngine.js',
    'SalesEngine.js',
    'InventoryEngine.js',
    'ProductionAndPackagingEngine.js',
    'WorkforceEngine.js',
    'BootstrapOwnerHandler.js',
    'WebAppBridge_BootstrapIntegration.js'
  ];
  if (includeDomainHandlers) {
    loadOrder.push('BridgeDomainHandlers.js');
  }
  loadOrder.push('WebAppBridge.js');

  for (const fname of loadOrder) {
    const code = fs.readFileSync(path.join(APPS_SCRIPT_DIR, fname), 'utf8');
    vm.runInContext(code, ctx, { filename: fname });
  }

  return { ctx, sheets, spreadsheet, lockSpy };
}

function invokeSignedDoPost(ctx, opts) {
  const {
    action,
    target_tab,
    payload = {},
    actor_user_id = 'USR-OWNER-001',
    actor_role = 'OWNER_ADMIN',
    nonce,
    correlation_id = 'CORR-TEST-1',
    transaction_id = 'TX-TEST-1',
    attempt_number = 1,
    timestamp = new Date().toISOString(),
    overrideSignature = null,
    overridePayloadHash = null
  } = opts;
  const payloadHash = overridePayloadHash !== null
    ? overridePayloadHash
    : sha256Hex(stableJson({ action, target_tab, actor_user_id, actor_role, payload }));
  const envelopeObj = {
    contract_version: '2.0',
    timestamp,
    action,
    target_tab,
    nonce,
    correlation_id,
    transaction_id,
    attempt_number,
    actor_user_id,
    actor_role,
    payload_hash: payloadHash,
    payload
  };
  const canonicalEnvelope = JSON.stringify(envelopeObj);
  const signature = overrideSignature !== null ? overrideSignature : hmacSha256Hex(canonicalEnvelope, SHARED_SECRET);
  const body = Object.assign({
    contract_version: '2.0',
    signature_alg: 'HMAC-SHA-256',
    signature,
    canonical_envelope: canonicalEnvelope
  }, envelopeObj);
  const out = ctx.doPost({ postData: { contents: JSON.stringify(body) } });
  return JSON.parse(out.getContent());
}

// ============================================================================
// CATEGORY A: BRIDGE DISPATCH CONTRACTS
// ============================================================================
{
  const { ctx, sheets } = createHarness();
  const actionMap = vm.runInContext('KS_BRIDGE_ACTION_TARGET_TAB_MAP', ctx);
  const specMap = vm.runInContext('KS_BRIDGE_SPECIALIZED_ACTIONS', ctx);
  const genMap = vm.runInContext('KS_BRIDGE_APPROVED_GENERIC_SINGLE_ROW_ACTIONS', ctx);
  const allowTabs = vm.runInContext('KS_BRIDGE_ALLOWED_TARGET_TABS', ctx);
  const pendingTabs = vm.runInContext('KS_BRIDGE_PENDING_OWNER_MAPPING_TABS', ctx);

  const actions = Object.keys(actionMap);
  assert.equal(actions.length, 128, 'Must contain exactly 128 canonical actions');
  for (const act of actions) {
    if (act === 'BOOTSTRAP_FIRST_OWNER') continue;
    const tab = actionMap[act];
    if (pendingTabs[tab]) {
      assert.ok(!specMap[act] && !genMap[act], `Pending-mapping action ${act} must NOT be executable`);
      continue;
    }
    assert.ok(specMap[act] || genMap[act], `Action ${act} must be explicitly mapped in specialized or generic allowlist`);
    assert.ok(allowTabs[tab], `Target tab ${tab} for ${act} must be in KS_BRIDGE_ALLOWED_TARGET_TABS`);
  }
  assert.equal(Object.keys(allowTabs).length, 55, 'KS_BRIDGE_ALLOWED_TARGET_TABS must contain ONLY the 55 canonical backend tabs');
  pass('A1: All 128 canonical bridge actions cleanly partitioned across bootstrap / pending-blocked / specialized / generic with 55 canonical tabs');

  // Proposed Blueprint v2.0 tables must be rejected at bridge allowlist
  const proposedTabs = ['ProductionOrders', 'MaterialConsumption', 'ProductionOutputs', 'PackagingOutputs', 'JournalEntries', 'SalesInvoices', 'CustomerPayments'];
  for (const tab of proposedTabs) {
    assert.ok(!allowTabs[tab], `Proposed table ${tab} must NOT be in KS_BRIDGE_ALLOWED_TARGET_TABS`);
    const beforeRows = sheets.get(tab).getLastRow();
    const res = invokeSignedDoPost(ctx, {
      action: 'CREATE_CUSTOMER',
      target_tab: tab,
      payload: { customer_name: 'Bad Target' },
      nonce: 'NONCE-PROP-' + tab
    });
    assert.equal(res.status, 'REJECTED');
    assert.equal(res.http_status, 403);
    assert.equal(sheets.get(tab).getLastRow(), beforeRows);
  }
  pass('A2: Proposed Blueprint v2.0 tables fail closed at FastAPI bridge allowlist with zero writes');

  // Retired legacy action fails closed + unregistered action fails closed
  const retiredRes = invokeSignedDoPost(ctx, {
    action: 'RECORD_CUSTOMER_PAYMENT',
    target_tab: 'Payments',
    payload: { amount: 100 },
    nonce: 'NONCE-RET-1'
  });
  assert.equal(retiredRes.status, 'REJECTED');
  assert.equal(retiredRes.error_code, 'ACTION_RETIRED_USE_CANONICAL');
  assert.equal(retiredRes.http_status, 403);

  const unregRes = invokeSignedDoPost(ctx, {
    action: 'UNKNOWN_UNREGISTERED_ACTION',
    target_tab: 'Customers',
    payload: { customer_name: 'X' },
    nonce: 'NONCE-UNREG-1'
  });
  assert.equal(unregRes.status, 'REJECTED');
  assert.equal(unregRes.error_code, 'UNREGISTERED_BRIDGE_ACTION');
  assert.equal(unregRes.http_status, 403);
  pass('A3: Retired legacy action (ACTION_RETIRED_USE_CANONICAL) and unregistered action (UNREGISTERED_BRIDGE_ACTION) both fail closed (403)');

  // Missing BridgeDomainHandlers fails closed as REJECTED (503, zero writes, zero ExceptionRegister)
  const hMissing = createHarness({ includeDomainHandlers: false });
  const excBefore = hMissing.sheets.get('ExceptionRegister').getLastRow();
  const missRes = invokeSignedDoPost(hMissing.ctx, {
    action: 'CREATE_SALE',
    target_tab: 'Sales',
    payload: { customer_id: 'CUST-SEED-001', bill_total: 250 },
    nonce: 'NONCE-MISSING-DOM'
  });
  assert.equal(missRes.status, 'REJECTED');
  assert.equal(missRes.error_code, 'SPECIALIZED_HANDLER_NOT_LOADED');
  assert.equal(missRes.http_status, 503);
  assert.equal(hMissing.sheets.get('Sales').getLastRow(), 1);
  assert.equal(hMissing.sheets.get('ExceptionRegister').getLastRow(), excBefore);
  pass('A4: Missing BridgeDomainHandlers fails closed as REJECTED (503) with zero writes and zero ExceptionRegister rows');
}

// ============================================================================
// CATEGORY B: LOCK OWNERSHIP & PROPAGATION
// ============================================================================
{
  // B1: Bridge doPost acquires once and releases once continuously
  const { ctx, lockSpy } = createHarness();
  const res = invokeSignedDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Lock Spy Store', phone: '9876543210', city: 'Bhopal' },
    nonce: 'NONCE-LOCK-BRIDGE-1'
  });
  assert.equal(res.status, 'CONFIRMED');
  assert.equal(lockSpy.waitLockCount, 1);
  assert.equal(lockSpy.releaseLockCount, 1);
  assert.equal(lockSpy.held, false);
  pass('B1: Bridge doPost holds single uninterrupted ScriptLock (waitLock=1, releaseLock=1)');

  // B2: Nested ProductionOutput -> InventoryLotAndReceipt keeps single lock
  const hProd = createHarness();
  const prodRes = hProd.ctx.ksRecordProductionOutputAndLoss({
    production_batch_id: 'PO-SEED-001',
    product_id: 'PRD-SEED-001',
    warehouse_id: 'WH-SEED-001',
    output_quantity_kg: 50,
    loss_quantity_kg: 2,
    loss_type: 'PROCESS_WASTAGE',
    loss_reason: 'Drying loss',
    nonce: 'NONCE-PROD-OUT-1'
  });
  assert.equal(prodRes.status, 'CONFIRMED');
  assert.equal(hProd.lockSpy.waitLockCount, 1, 'Nested ksRecordProductionOutputAndLoss must NOT reacquire lock');
  assert.equal(hProd.lockSpy.releaseLockCount, 1, 'Nested ksCreateInventoryLotAndReceipt must NOT release caller lock');
  assert.equal(hProd.lockSpy.held, false);
  assert.ok(prodRes.allocated_records.length >= 3, 'Must report output, lot, movement (+ loss) allocated_records');
  pass('B2: Nested ksRecordProductionOutputAndLoss -> ksCreateInventoryLotAndReceipt uses single ScriptLock lifecycle');

  // B3: Nested PackagingOutput -> InventoryLotAndReceipt keeps single lock
  const hPack = createHarness();
  const packRes = hPack.ctx.ksRecordPackagingOutput({
    packaging_batch_id: 'PKG-SEED-001',
    bulk_lot_id: 'LOT-SEED-001',
    product_id: 'PRD-SEED-001',
    sku: 'KS-UP-500',
    pack_weight_g: 500,
    packet_count: 40,
    to_warehouse_id: 'WH-SEED-001',
    nonce: 'NONCE-PACK-OUT-1'
  });
  assert.equal(packRes.status, 'CONFIRMED');
  assert.equal(hPack.lockSpy.waitLockCount, 1);
  assert.equal(hPack.lockSpy.releaseLockCount, 1);
  assert.equal(hPack.lockSpy.held, false);
  pass('B3: Nested ksRecordPackagingOutput -> ksCreateInventoryLotAndReceipt uses single ScriptLock lifecycle');

  // B4: Nested Workforce engines -> AccountingEngine.ksPostBalancedJournalVoucher keep single lock
  for (const [label, fnName, payload] of [
    ['ksRecordEmployeeAdvance', 'ksRecordEmployeeAdvance', { employee_id: 'EMP-SEED-FIX', record_date: '2026-11-12', amount: 1000, payment_account: '1110-PETTY-CASH', nonce: 'NONCE-ADV-LOCK-1' }],
    ['ksProcessGigWorkerPayout', 'ksProcessGigWorkerPayout', { employee_id: 'EMP-SEED-GIG', period_start: '2026-11-01', period_end: '2026-11-15', payment_date: '2026-11-15', payment_account: '1110-PETTY-CASH', nonce: 'NONCE-GIG-LOCK-1' }],
    ['ksProcessFixedEmployeeSalary', 'ksProcessFixedEmployeeSalary', { employee_id: 'EMP-SEED-FIX', salary_month: '2026-11', payment_date: '2026-11-30', base_salary: 18000, advance_recovery: 1000, payment_account: '1120-BANK-MAIN', nonce: 'NONCE-SAL-LOCK-1' }]
  ]) {
    const hw = createHarness();
    const wRes = hw.ctx[fnName](payload);
    assert.equal(wRes.status, 'CONFIRMED', `${label} failed: ${JSON.stringify(wRes)}`);
    assert.equal(hw.lockSpy.waitLockCount, 1, `${label} must acquire lock ONCE`);
    assert.equal(hw.lockSpy.releaseLockCount, 1, `${label} must release lock ONCE`);
    assert.equal(hw.lockSpy.held, false);
  }
  pass('B4: Nested Workforce -> AccountingEngine calls (Advance, GigPayout, FixedSalary) hold single ScriptLock');

  // B5: Standalone ksAllocateId acquires/releases once; ksAllocateIdLocked_ without lock fails; 2-arg ksAllocateId while lock held fails without releasing caller lock
  const hAlloc = createHarness();
  const a1 = hAlloc.ctx.ksAllocateId('Customers', 'NONCE-STANDALONE-ALLOC-1');
  assert.match(a1.allocated_id, /^CUST-\d{8}-\d{5}$/);
  assert.equal(hAlloc.lockSpy.waitLockCount, 1);
  assert.equal(hAlloc.lockSpy.releaseLockCount, 1);
  assert.equal(hAlloc.lockSpy.held, false);

  assert.throws(() => hAlloc.ctx.ksAllocateIdLocked_('Customers', 'NONCE-NOLOCK'), /LOCK_OWNERSHIP_VIOLATION/);

  // Simulate caller holding lock then calling 2-arg standalone ksAllocateId -> must throw and NOT release caller's lock
  hAlloc.lockSpy.held = true;
  const relBefore = hAlloc.lockSpy.releaseLockCount;
  assert.throws(() => hAlloc.ctx.ksAllocateId('Customers', 'NONCE-DOUBLELOCK'), /LOCK_OWNERSHIP_VIOLATION/);
  assert.equal(hAlloc.lockSpy.held, true, 'Standalone ksAllocateId error must NEVER release caller lock');
  assert.equal(hAlloc.lockSpy.releaseLockCount, relBefore);
  hAlloc.lockSpy.held = false;
  pass('B5: Standalone allocator lifecycle & LOCK_OWNERSHIP_VIOLATION guards verified');

  // B6: Lock acquisition timeout throws LOCK_ACQUISITION_TIMEOUT cleanly
  const hTimeout = createHarness({ lockShouldTimeout: true });
  assert.throws(() => hTimeout.ctx.ksAllocateId('Customers', 'NONCE-TIMEOUT-1'), /LOCK_ACQUISITION_TIMEOUT/);
  const txTimeout = hTimeout.ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-15',
    description: 'Timeout test',
    nonce: 'NONCE-JV-TIMEOUT',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 100 },
      { dr_cr: 'CREDIT', account_code: '4001', amount: 100 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(txTimeout.status, 'REJECTED');
  assert.equal(txTimeout.error_code, 'LOCK_ACQUISITION_TIMEOUT');
  pass('B6: Lock acquisition timeout fails closed with LOCK_ACQUISITION_TIMEOUT');
}

// ============================================================================
// CATEGORY C: ID ALLOCATION INTEGRITY
// ============================================================================
{
  const { ctx, sheets } = createHarness();

  // Single-row write: exact 1 IdAllocations row, zero duplicate, zero nonce fallback
  const r1 = invokeSignedDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Alpha Mart', phone: '9000000001' },
    nonce: 'NONCE-ID-CUST-1'
  });
  assert.equal(r1.status, 'CONFIRMED');
  assert.equal(r1.primary_record_id, r1.allocated_id);
  assert.notEqual(r1.allocated_id, 'NONCE-ID-CUST-1');
  const allocRows1 = sheets.get('IdAllocations').rows.slice(1).filter(r => r[3] === 'NONCE-ID-CUST-1');
  assert.equal(allocRows1.length, 1, 'Must have EXACTLY 1 IdAllocations row (zero duplicates)');

  // Idempotent retry: identical allocated_id, zero additional IdAllocations or Customers rows
  const custRowsBeforeReplay = sheets.get('Customers').getLastRow();
  const allocRowsBeforeReplay = sheets.get('IdAllocations').getLastRow();
  const r1Replay = invokeSignedDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Alpha Mart', phone: '9000000001' },
    nonce: 'NONCE-ID-CUST-1'
  });
  assert.equal(r1Replay.status, 'CONFIRMED');
  assert.equal(r1Replay.idempotent_replay, true);
  assert.equal(r1Replay.allocated_id, r1.allocated_id);
  assert.equal(sheets.get('Customers').getLastRow(), custRowsBeforeReplay);
  assert.equal(sheets.get('IdAllocations').getLastRow(), allocRowsBeforeReplay);

  // Next nonce: strictly monotonic unique ID
  const r2 = invokeSignedDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Beta Mart', phone: '9000000002' },
    nonce: 'NONCE-ID-CUST-2'
  });
  assert.equal(r2.status, 'CONFIRMED');
  assert.notEqual(r2.allocated_id, r1.allocated_id);
  assert.ok(r2.allocated_id > r1.allocated_id, `Expected monotonic ID: ${r2.allocated_id} > ${r1.allocated_id}`);
  pass('C1: Zero duplicate IdAllocations, idempotent replay invariance, monotonic IDs, zero nonce fallback');

  // Multi-row bridge writes: POST_JOURNAL_VOUCHER and CREATE_SALE report full parent-child allocated_records with zero duplicates
  const jvRes = invokeSignedDoPost(ctx, {
    action: 'POST_JOURNAL_VOUCHER',
    target_tab: 'JournalHeaders',
    payload: {
      journal_date: '2026-11-15',
      voucher_type: 'JV',
      narration: 'Cash sales entry',
      lines: [
        { account_code: '1001', debit: 500, credit: 0 },
        { account_code: '4001', debit: 0, credit: 500 }
      ]
    },
    nonce: 'NONCE-MULTI-JV-1'
  });
  assert.equal(jvRes.status, 'CONFIRMED', JSON.stringify(jvRes));
  assert.equal(jvRes.verification_status, 'VERIFIED');
  assert.equal(jvRes.allocated_records.length, 3, 'Journal header + 2 lines must all be tracked');
  const jvPrimaryAllocRows = sheets.get('IdAllocations').rows.slice(1).filter(r => r[3] === 'NONCE-MULTI-JV-1');
  assert.equal(jvPrimaryAllocRows.length, 1, 'Primary nonce must appear ONCE in IdAllocations');

  const saleRes = invokeSignedDoPost(ctx, {
    action: 'CREATE_SALE',
    target_tab: 'Sales',
    payload: {
      customer_id: 'CUST-SEED-001',
      sale_date: '2026-11-15',
      bill_total: 400,
      items: [
        { product_id: 'PRD-SEED-001', quantity: 2, unit_price: 200, line_total: 400 }
      ]
    },
    nonce: 'NONCE-MULTI-SALE-1'
  });
  assert.equal(saleRes.status, 'CONFIRMED', JSON.stringify(saleRes));
  assert.ok(saleRes.allocated_records.length >= 2, 'Sale + SaleItems must be tracked in allocated_records');
  assert.equal(sheets.get('IdAllocations').rows.slice(1).filter(r => r[3] === 'NONCE-MULTI-SALE-1').length, 1);

  // Standalone multi-record receipt allocation tracks parent + child
  const rcptRes = ctx.ksRecordCustomerReceiptAndAllocation({
    customer_id: 'CUST-SEED-001',
    payment_date: '2026-11-16',
    amount_received: 500,
    payment_method: 'UPI',
    sales_invoice_id: 'INV-SEED-001',
    allocated_amount: 500,
    nonce: 'NONCE-RCPT-ALLOC-1'
  });
  assert.equal(rcptRes.status, 'CONFIRMED', JSON.stringify(rcptRes));
  assert.equal(rcptRes.allocated_records.length, 2);
  assert.equal(rcptRes.allocated_records[1].parent_record_id, rcptRes.primary_record_id);
  pass('C2: Multi-record bridge & engine transactions track complete parent-child allocated_records with zero duplicate IdAllocations');
}

// ============================================================================
// CATEGORY D: VALIDATE BEFORE FIRST WRITE
// ============================================================================
{
  const { ctx, sheets } = createHarness();

  // D1: Receipt over-allocation -> ZERO CustomerPayments, ZERO CustomerPaymentAllocations, ZERO IdAllocations
  const cpBefore = sheets.get('CustomerPayments').getLastRow();
  const cpaBefore = sheets.get('CustomerPaymentAllocations').getLastRow();
  const allocBefore = sheets.get('IdAllocations').getLastRow();
  const badRcpt = ctx.ksRecordCustomerReceiptAndAllocation({
    customer_id: 'CUST-SEED-001',
    payment_date: '2026-11-16',
    amount_received: 300,
    payment_method: 'CASH',
    sales_invoice_id: 'INV-SEED-001',
    allocated_amount: 500,
    nonce: 'NONCE-BAD-RCPT-1'
  }, { returnStructuredOnError: true });
  assert.equal(badRcpt.status, 'REJECTED');
  assert.equal(badRcpt.error_code, 'ALLOCATION_EXCEEDS_RECEIPT');
  assert.equal(sheets.get('CustomerPayments').getLastRow(), cpBefore);
  assert.equal(sheets.get('CustomerPaymentAllocations').getLastRow(), cpaBefore);
  assert.equal(sheets.get('IdAllocations').getLastRow(), allocBefore);
  pass('D1: ksRecordCustomerReceiptAndAllocation over-allocation fails before first write (zero rows, zero IDs)');

  // D2: Journal missing account_code on line 2 -> ZERO JournalEntries, ZERO JournalEntryLines, ZERO IdAllocations
  const jeBefore = sheets.get('JournalEntries').getLastRow();
  const jelBefore = sheets.get('JournalEntryLines').getLastRow();
  const badJv = ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-15',
    description: 'Missing account on line 2',
    nonce: 'NONCE-BAD-JV-LINE2',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 200 },
      { dr_cr: 'CREDIT', account_code: '', amount: 200 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(badJv.status, 'REJECTED');
  assert.equal(badJv.error_code, 'MISSING_ACCOUNT_CODE');
  assert.equal(sheets.get('JournalEntries').getLastRow(), jeBefore);
  assert.equal(sheets.get('JournalEntryLines').getLastRow(), jelBefore);
  assert.equal(sheets.get('IdAllocations').getLastRow(), allocBefore);
  pass('D2: ksPostBalancedJournalVoucher line-2 missing account_code fails before first write (zero rows, zero IDs)');

  // D3: SalesOrder invalid quantity on line 2 -> ZERO SalesOrders, ZERO SalesOrderItems, ZERO IdAllocations
  const soBefore = sheets.get('SalesOrders').getLastRow();
  const soiBefore = sheets.get('SalesOrderItems').getLastRow();
  const badSo = ctx.ksCreateSalesOrder({
    customer_id: 'CUST-SEED-001',
    channel: 'WHOLESALE',
    nonce: 'NONCE-BAD-SO-LINE2',
    items: [
      { product_id: 'PRD-SEED-001', sku: 'KS-UP-500', quantity: 5, unit_price: 100 },
      { product_id: 'PRD-SEED-001', sku: 'KS-UP-500', quantity: -2, unit_price: 100 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(badSo.status, 'REJECTED');
  assert.equal(sheets.get('SalesOrders').getLastRow(), soBefore);
  assert.equal(sheets.get('SalesOrderItems').getLastRow(), soiBefore);
  assert.equal(sheets.get('IdAllocations').getLastRow(), allocBefore);
  pass('D3: ksCreateSalesOrder invalid line-2 quantity fails before first write (zero rows, zero IDs)');

  // D4: Quality release for non-existent lot -> ZERO FinishedGoodsQualityChecks, ZERO IdAllocations
  const qcBefore = sheets.get('FinishedGoodsQualityChecks').getLastRow();
  const badQc = ctx.ksRecordQualityRelease({
    product_lot_id: 'LOT-DOES-NOT-EXIST',
    release_status: 'RELEASED',
    nonce: 'NONCE-BAD-QC-1'
  }, { returnStructuredOnError: true });
  assert.equal(badQc.status, 'REJECTED');
  assert.equal(badQc.error_code, 'LOT_NOT_FOUND');
  assert.equal(sheets.get('FinishedGoodsQualityChecks').getLastRow(), qcBefore);
  assert.equal(sheets.get('IdAllocations').getLastRow(), allocBefore);
  pass('D4: ksRecordQualityRelease non-existent lot fails before first write (zero rows, zero IDs)');

  // D5: SalesInvoice referencing non-existent sales_order_id -> ZERO SalesInvoices, ZERO IdAllocations
  const invBefore = sheets.get('SalesInvoices').getLastRow();
  const badInv = ctx.ksCreateSalesInvoice({
    sales_order_id: 'SO-DOES-NOT-EXIST',
    customer_id: 'CUST-SEED-001',
    invoice_date: '2026-11-16',
    nonce: 'NONCE-BAD-INV-FK',
    items: [{ product_id: 'PRD-SEED-001', sku: 'KS-UP-500', quantity: 1, unit_price: 100, tax_rate: 5 }]
  }, { returnStructuredOnError: true });
  assert.equal(badInv.status, 'REJECTED');
  assert.equal(badInv.error_code, 'INVALID_SALES_ORDER_ID');
  assert.equal(sheets.get('SalesInvoices').getLastRow(), invBefore);
  assert.equal(sheets.get('IdAllocations').getLastRow(), allocBefore);
  pass('D5: ksCreateSalesInvoice invalid parent sales_order_id fails before first write (zero rows, zero IDs)');

  // D6: CREATE_CUSTOMER with existing PK rejected with DUPLICATE_PRIMARY_KEY_OVERWRITE_FORBIDDEN (409) without overwriting
  const origName = sheets.get('Customers').rows[1][1];
  const dupPkRes = invokeSignedDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_id: 'CUST-SEED-001', customer_name: 'HIJACKED NAME' },
    nonce: 'NONCE-DUP-PK-1'
  });
  assert.equal(dupPkRes.status, 'REJECTED');
  assert.equal(dupPkRes.error_code, 'DUPLICATE_PRIMARY_KEY_OVERWRITE_FORBIDDEN');
  assert.equal(dupPkRes.http_status, 409);
  assert.equal(sheets.get('Customers').rows[1][1], origName, 'Existing customer row must NEVER be overwritten');
  pass('D6: CREATE_CUSTOMER with existing PK fails closed (DUPLICATE_PRIMARY_KEY_OVERWRITE_FORBIDDEN, 409)');

  // D7: Duplicate / blank Row-1 header rejected before write
  const hDupHdr = createHarness({
    sheetOverrides: {
      Customers: [
        ['customer_id', 'customer_name', 'customer_name', 'status', 'nonce'],
        ['CUST-SEED-001', 'Seed', 'Seed2', 'ACTIVE', 'SEED']
      ]
    }
  });
  const dupHdrRes = invokeSignedDoPost(hDupHdr.ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Should Fail' },
    nonce: 'NONCE-DUP-HDR-1'
  });
  assert.equal(dupHdrRes.status, 'REJECTED');
  assert.equal(dupHdrRes.error_code, 'SCHEMA_DUPLICATE_HEADER');
  assert.equal(hDupHdr.sheets.get('Customers').getLastRow(), 2);

  const hBlankHdr = createHarness({
    sheetOverrides: {
      Customers: [
        ['customer_id', '', 'customer_name', 'status', 'nonce'],
        ['CUST-SEED-001', '', 'Seed', 'ACTIVE', 'SEED']
      ]
    }
  });
  const blankHdrRes = invokeSignedDoPost(hBlankHdr.ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Should Fail' },
    nonce: 'NONCE-BLANK-HDR-1'
  });
  assert.equal(blankHdrRes.status, 'REJECTED');
  assert.equal(blankHdrRes.error_code, 'SCHEMA_BLANK_HEADER');
  assert.equal(hBlankHdr.sheets.get('Customers').getLastRow(), 2);
  pass('D7: Duplicate and blank Row-1 headers fail closed before any write');
}

// ============================================================================
// CATEGORY E: PARTIAL WRITES, QUARANTINE & RECOVERY
// ============================================================================
{
  // E1: Standalone engine failure on JournalEntryLines line 2 -> RECOVERY_REQUIRED, preserves header, logs ExceptionRegister, zero CONFIRMED audit, retry blocked!
  const hEngPart = createHarness({
    sheetHooks: {
      JournalEntryLines: {
        beforeSetValues({ writeCount }) {
          if (writeCount === 2) {
            throw new Error('SIMULATED_SHEETS_WRITE_FAILURE_LINE_2');
          }
        }
      }
    }
  });
  const jvPartial = hEngPart.ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-15',
    description: 'Partial failure test',
    nonce: 'NONCE-PARTIAL-ENG-1',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 1000 },
      { dr_cr: 'CREDIT', account_code: '4001', amount: 1000 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(jvPartial.status, 'RECOVERY_REQUIRED');
  assert.equal(jvPartial.recovery_status, 'RECOVERY_REQUIRED');
  assert.ok(jvPartial.recovery_exception_id, 'Must return ExceptionRegister recovery_exception_id');
  assert.equal(hEngPart.sheets.get('JournalEntries').getLastRow(), 2, 'Header row must be preserved non-destructively');
  assert.equal(hEngPart.sheets.get('JournalEntryLines').getLastRow(), 2, 'Line 1 preserved non-destructively');
  assert.equal(hEngPart.sheets.get('ExceptionRegister').getLastRow(), 2, 'Quarantine row must be appended to ExceptionRegister');
  const excRow = hEngPart.sheets.get('ExceptionRegister').rows[1];
  const excCombined = String(excRow[5] || '') + ' ' + String(excRow[6] || '') + ' ' + String(excRow[7] || '');
  assert.match(excCombined, /NONCE-PARTIAL-ENG-1/);
  assert.match(excCombined, /allocated_records/);
  assert.match(excCombined, /written_records/);
  const confirmedAudits = hEngPart.sheets.get('AuditLog').rows.slice(1).filter(r => String(r[8] || '').includes('CONFIRMED'));
  assert.equal(confirmedAudits.length, 0, 'Must emit ZERO CONFIRMED audit rows on partial write');

  // Blind retry with SAME nonce must be quarantined & blocked with ZERO new rows
  const jeBeforeRetry = hEngPart.sheets.get('JournalEntries').getLastRow();
  const jvRetry = hEngPart.ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-15',
    description: 'Partial failure test',
    nonce: 'NONCE-PARTIAL-ENG-1',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 1000 },
      { dr_cr: 'CREDIT', account_code: '4001', amount: 1000 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(jvRetry.status, 'RECOVERY_REQUIRED');
  assert.equal(jvRetry.error_code, 'TRANSACTION_QUARANTINED_RECOVERY_REQUIRED');
  assert.equal(hEngPart.sheets.get('JournalEntries').getLastRow(), jeBeforeRetry, 'Blind retry must create ZERO duplicate rows');
  pass('E1: Standalone multi-row partial write quarantines non-destructively & blocks blind retry');

  // E2: Bridge POST_JOURNAL_VOUCHER failure on JournalLines line 2 -> RECOVERY_REQUIRED (409), preserves header, quarantines, retry blocked
  const hBridgePart = createHarness({
    sheetHooks: {
      JournalLines: {
        beforeSetValues({ writeCount }) {
          if (writeCount === 2) {
            throw new Error('SIMULATED_BRIDGE_LINE_2_FAILURE');
          }
        }
      }
    }
  });
  const bPartRes = invokeSignedDoPost(hBridgePart.ctx, {
    action: 'POST_JOURNAL_VOUCHER',
    target_tab: 'JournalHeaders',
    payload: {
      journal_date: '2026-11-15',
      voucher_type: 'JV',
      narration: 'Bridge partial write',
      lines: [
        { account_code: '1001', debit: 750, credit: 0 },
        { account_code: '4001', debit: 0, credit: 750 }
      ]
    },
    nonce: 'NONCE-PARTIAL-BRIDGE-1'
  });
  assert.equal(bPartRes.status, 'RECOVERY_REQUIRED');
  assert.equal(bPartRes.http_status, 409);
  assert.ok(bPartRes.recovery_exception_id);
  assert.equal(hBridgePart.sheets.get('JournalHeaders').getLastRow(), 2, 'Header row preserved non-destructively');
  assert.equal(hBridgePart.sheets.get('ExceptionRegister').getLastRow(), 2);
  assert.equal(hBridgePart.sheets.get('AuditLog').getLastRow(), 1, 'Zero CONFIRMED audit rows on partial bridge failure');

  const jhBeforeRetry = hBridgePart.sheets.get('JournalHeaders').getLastRow();
  const bRetryRes = invokeSignedDoPost(hBridgePart.ctx, {
    action: 'POST_JOURNAL_VOUCHER',
    target_tab: 'JournalHeaders',
    payload: {
      journal_date: '2026-11-15',
      voucher_type: 'JV',
      narration: 'Bridge partial write',
      lines: [
        { account_code: '1001', debit: 750, credit: 0 },
        { account_code: '4001', debit: 0, credit: 750 }
      ]
    },
    nonce: 'NONCE-PARTIAL-BRIDGE-1'
  });
  assert.equal(bRetryRes.status, 'RECOVERY_REQUIRED');
  assert.equal(bRetryRes.error_code, 'TRANSACTION_QUARANTINED_RECOVERY_REQUIRED');
  assert.equal(bRetryRes.http_status, 409);
  assert.equal(hBridgePart.sheets.get('JournalHeaders').getLastRow(), jhBeforeRetry);
  pass('E2: Bridge POST_JOURNAL_VOUCHER partial write quarantines non-destructively & blocks blind retry (409)');

  // E3: AuditLog write failure after business write -> RECOVERY_REQUIRED (409) with ExceptionRegister quarantine
  const hAudFail = createHarness({
    sheetHooks: {
      AuditLog: {
        beforeSetValues() {
          throw new Error('SIMULATED_AUDIT_LOG_FAILURE');
        }
      }
    }
  });
  const audFailRes = invokeSignedDoPost(hAudFail.ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Audit Fail Customer' },
    nonce: 'NONCE-AUDIT-FAIL-1'
  });
  assert.equal(audFailRes.status, 'RECOVERY_REQUIRED');
  assert.equal(audFailRes.http_status, 409);
  assert.ok(audFailRes.recovery_exception_id);
  assert.equal(hAudFail.sheets.get('ExceptionRegister').getLastRow(), 2);
  pass('E3: Post-business AuditLog failure quarantines as RECOVERY_REQUIRED (409)');
}

// ============================================================================
// CATEGORY F: ACCOUNTING ENGINE CONTROLS
// ============================================================================
{
  const { ctx, sheets } = createHarness();

  // F1: Balanced journal accepted & verified
  const okJv = ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-18',
    description: 'Balanced accounting entry',
    nonce: 'NONCE-ACC-OK-1',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 1234.56 },
      { dr_cr: 'CREDIT', account_code: '4001', amount: 1234.56 }
    ]
  });
  assert.equal(okJv.status, 'CONFIRMED');
  assert.equal(okJv.verification_status, 'VERIFIED');
  assert.equal(okJv.verified_records.length, 3);
  pass('F1: Balanced journal voucher accepted with integer-paise check & 3 verified records');

  // F2: Unbalanced journal rejected (0 writes)
  const jeBefore = sheets.get('JournalEntries').getLastRow();
  const unbal = ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-18',
    description: 'Unbalanced',
    nonce: 'NONCE-ACC-UNBAL',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 100.01 },
      { dr_cr: 'CREDIT', account_code: '4001', amount: 100.00 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(unbal.status, 'REJECTED');
  assert.equal(unbal.error_code, 'UNBALANCED_JOURNAL_VOUCHER');
  assert.equal(sheets.get('JournalEntries').getLastRow(), jeBefore);

  // F3: Closed period rejected (0 writes)
  const closed = ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-10-15',
    description: 'Closed period',
    nonce: 'NONCE-ACC-CLOSED',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 100 },
      { dr_cr: 'CREDIT', account_code: '4001', amount: 100 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(closed.status, 'REJECTED');
  assert.equal(closed.error_code, 'CLOSED_PERIOD_VIOLATION');
  assert.equal(sheets.get('JournalEntries').getLastRow(), jeBefore);

  // F4: Inactive COA rejected (0 writes)
  const inact = ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-18',
    description: 'Inactive COA',
    nonce: 'NONCE-ACC-INACTIVE',
    lines: [
      { dr_cr: 'DEBIT', account_code: '9999', amount: 100 },
      { dr_cr: 'CREDIT', account_code: '1001', amount: 100 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(inact.status, 'REJECTED');
  assert.equal(inact.error_code, 'INACTIVE_ACCOUNT_CODE');
  assert.equal(sheets.get('JournalEntries').getLastRow(), jeBefore);
  pass('F2: Unbalanced journal, closed period, and inactive COA all fail closed with zero writes');

  // F5: Missing FinancialPeriods sheet fails closed unless explicit allowUnconfiguredBootstrapPeriod=true
  const hNoPer = createHarness({ omitSheets: ['FinancialPeriods'] });
  const failClosedPer = hNoPer.ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-18',
    description: 'Unconfigured period test',
    nonce: 'NONCE-ACC-NOPER-1',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 100 },
      { dr_cr: 'CREDIT', account_code: '4001', amount: 100 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(failClosedPer.status, 'REJECTED');
  assert.equal(failClosedPer.error_code, 'FINANCIAL_PERIOD_UNCONFIGURED');
  assert.equal(hNoPer.sheets.get('JournalEntries').getLastRow(), 1);

  const overridePer = hNoPer.ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-18',
    description: 'Explicit bootstrap override',
    nonce: 'NONCE-ACC-NOPER-2',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 100 },
      { dr_cr: 'CREDIT', account_code: '4001', amount: 100 }
    ]
  }, { allowUnconfiguredBootstrapPeriod: true });
  assert.equal(overridePer.status, 'CONFIRMED');
  pass('F3: Missing FinancialPeriods fails closed (FINANCIAL_PERIOD_UNCONFIGURED) and honors explicit bootstrap override');
}

// ============================================================================
// CATEGORY G: READ-BACK VERIFICATION
// ============================================================================
{
  // G1: Corrupted mandatory field on read-back -> RECOVERY_REQUIRED
  const hBadField = createHarness({
    sheetHooks: {
      JournalEntries: {
        afterSetValues({ row, rows }) {
          rows[row - 1][4] = ''; // wipe mandatory 'record_date' (col index 4) after write
        }
      }
    }
  });
  const resBadField = hBadField.ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-18',
    description: 'Corrupted mandatory field',
    nonce: 'NONCE-RB-MAND-1',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 50 },
      { dr_cr: 'CREDIT', account_code: '4001', amount: 50 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(resBadField.status, 'RECOVERY_REQUIRED');
  assert.match(resBadField.message, /READBACK_VERIFICATION_FAILED/);
  pass('G1: Missing mandatory field on read-back quarantined as RECOVERY_REQUIRED');

  // G2: Corrupted PK on read-back -> RECOVERY_REQUIRED
  const hBadPk = createHarness({
    sheetHooks: {
      Customers: {
        afterSetValues({ row, rows }) {
          rows[row - 1][0] = 'CORRUPTED-PK-999';
        }
      }
    }
  });
  const resBadPk = invokeSignedDoPost(hBadPk.ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Bad PK Readback' },
    nonce: 'NONCE-RB-PK-1'
  });
  assert.equal(resBadPk.status, 'RECOVERY_REQUIRED');
  assert.equal(resBadPk.http_status, 409);
  assert.match(resBadPk.message, /READBACK_VERIFICATION_FAILED/);
  pass('G2: Corrupted primary key on read-back quarantined as RECOVERY_REQUIRED (409)');

  // G3: Corrupted parent FK (parent_record_id on JournalEntryLines) on read-back -> RECOVERY_REQUIRED
  const hBadFk = createHarness({
    sheetHooks: {
      JournalEntryLines: {
        afterSetValues({ row, rows }) {
          rows[row - 1][2] = 'JV-WRONG-PARENT';
        }
      }
    }
  });
  const resBadFk = hBadFk.ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-18',
    description: 'Corrupted parent FK',
    nonce: 'NONCE-RB-FK-1',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 50 },
      { dr_cr: 'CREDIT', account_code: '4001', amount: 50 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(resBadFk.status, 'RECOVERY_REQUIRED');
  assert.match(resBadFk.message, /READBACK_PARENT_REF_FAILED|READBACK_VERIFICATION_FAILED/);
  pass('G3: Corrupted parent foreign key on child read-back quarantined as RECOVERY_REQUIRED');
}

// ============================================================================
// CATEGORY H: SECURITY & RBAC
// ============================================================================
{
  const { ctx } = createHarness();

  // H1: Invalid HMAC rejected (401)
  const badHmac = invokeSignedDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Tampered' },
    nonce: 'NONCE-SEC-HMAC-1',
    overrideSignature: '0'.repeat(64)
  });
  assert.equal(badHmac.status, 'REJECTED');
  assert.equal(badHmac.http_status, 401);

  // H2: Stale timestamp (>300s) rejected (401)
  const staleTs = new Date(Date.now() - 400 * 1000).toISOString();
  const staleRes = invokeSignedDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Stale' },
    nonce: 'NONCE-SEC-STALE-1',
    timestamp: staleTs
  });
  assert.equal(staleRes.status, 'REJECTED');
  assert.equal(staleRes.http_status, 401);

  // H3: payload_hash conflict on replay rejected (409)
  const firstRes = invokeSignedDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Original Customer' },
    nonce: 'NONCE-SEC-HASH-1'
  });
  assert.equal(firstRes.status, 'CONFIRMED');
  const conflictRes = invokeSignedDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { customer_name: 'Mutated Customer' },
    nonce: 'NONCE-SEC-HASH-1'
  });
  assert.equal(conflictRes.status, 'REJECTED');
  assert.equal(conflictRes.error_code, 'NONCE_PAYLOAD_HASH_CONFLICT');
  assert.equal(conflictRes.http_status, 409);

  // H4: Unauthorized roles (AUDITOR write + FIELD_SALESMAN on POST_JOURNAL_VOUCHER + standalone engine RBAC)
  const audRes = invokeSignedDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    actor_user_id: 'USR-AUD-001',
    actor_role: 'AUDITOR',
    payload: { customer_name: 'Auditor Attempt' },
    nonce: 'NONCE-SEC-AUD-1'
  });
  assert.equal(audRes.status, 'REJECTED');
  assert.equal(audRes.http_status, 403);

  const salesJvRes = invokeSignedDoPost(ctx, {
    action: 'POST_JOURNAL_VOUCHER',
    target_tab: 'JournalHeaders',
    actor_user_id: 'USR-SALES-001',
    actor_role: 'FIELD_SALESMAN',
    payload: { journal_date: '2026-11-18', lines: [] },
    nonce: 'NONCE-SEC-ROLE-1'
  });
  assert.equal(salesJvRes.status, 'REJECTED');
  assert.equal(salesJvRes.http_status, 403);

  const hSalesEng = createHarness({ activeUserEmail: 'sales@kawadswad.in' });
  const engDenied = hSalesEng.ctx.ksPostBalancedJournalVoucher({
    record_date: '2026-11-18',
    description: 'Unauthorized standalone journal',
    nonce: 'NONCE-SEC-ENG-ROLE',
    lines: [
      { dr_cr: 'DEBIT', account_code: '1001', amount: 100 },
      { dr_cr: 'CREDIT', account_code: '4001', amount: 100 }
    ]
  }, { returnStructuredOnError: true });
  assert.equal(engDenied.status, 'REJECTED');
  assert.equal(engDenied.error_code, 'ACCESS_DENIED');
  pass('H1: HMAC-SHA256 (401), timestamp skew >300s (401), payload_hash replay conflict (409), and RBAC enforcement (403 / ACCESS_DENIED) verified');
}

console.log(`\nALL ${passedCount} CONSOLIDATED APPS SCRIPT CORRECTION VM CHECKS PASSED (0 FAILED).`);
