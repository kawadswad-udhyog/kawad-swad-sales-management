/**
 * KAWAD SWAD ERP — REAL APPS SCRIPT 128-ACTION PARITY & SECURITY VM SUITE
 *
 * Loads the REAL production Apps Script files in Node vm.runInContext (ZERO simulator):
 *   Config.js, SafeWriter.js, IdAllocator.js, AuditAndExceptions.js,
 *   BootstrapOwnerHandler.js, WebAppBridge_BootstrapIntegration.js,
 *   BridgeDomainHandlers.js, WebAppBridge.js
 *
 * Cross-validates exact 128:128 parity directly against backend/app/action_registry.py,
 * executes all 125 runnable governed write actions end-to-end through signed doPost(),
 * verifies idempotent replay, mutated-payload conflict, child rows, bulk rows, deletes,
 * reordered/extra physical headers, fail-closed unapproved tabs, RBAC, accounting invariants,
 * approval execution failure isolation, and post-write read-back corruption quarantine.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const APPS_SCRIPT_DIR = path.join(ROOT, 'apps_script');
const SHARED_SECRET = 'ks-test-128-action-bridge-shared-secret-2026-abcdef0123456789';

// 1. Extract authoritative 128-action registry directly from Python backend/app/action_registry.py
function loadBackendActionRegistry() {
  const pyCode = `
import json, sys
sys.path.insert(0, "backend")
from app.action_registry import GOVERNED_ACTION_REGISTRY
out = {}
for k, s in GOVERNED_ACTION_REGISTRY.items():
    out[k] = {
        "action": s.action,
        "target_tab": s.target_tab,
        "id_field": s.id_field,
        "requires_allocated_id": s.requires_allocated_id,
        "locked_prefix": s.locked_prefix,
        "invalidate_tabs": sorted(list(s.allowed_invalidate_tabs)),
        "child_checks": [{"tab": c.tab, "fk_field": c.fk_field, "source_id_key": c.source_id_key} for c in s.readback.child_checks],
        "has_bulk_check": bool(s.readback.bulk_rows_check),
        "expect_absent": bool(s.readback.expect_absent),
        "expect_absent_or_soft_deleted": bool(s.readback.expect_absent_or_soft_deleted),
    }
print(json.dumps(out))
`;
  const raw = execFileSync('python3', ['-c', pyCode], { cwd: ROOT, encoding: 'utf8' });
  return JSON.parse(raw);
}

// 2. Realistic in-memory SpreadsheetApp / LockService / PropertiesService / Utilities harness
function createMockSpreadsheet(initialSheets, hooks = {}) {
  const sheets = new Map();

  function makeSheet(name, rows) {
    const data = rows.map(r => r.slice());
    return {
      getName: () => name,
      getLastRow: () => data.length,
      getLastColumn: () => (data.length > 0 ? data[0].length : 0),
      getDataRange: () => ({
        getValues: () => data.map(r => r.slice())
      }),
      getRange: (row, col, numRows = 1, numCols = 1) => ({
        getValues: () => {
          const out = [];
          for (let r = 0; r < numRows; r++) {
            const idx = row - 1 + r;
            const src = data[idx] || [];
            const slice = [];
            for (let c = 0; c < numCols; c++) {
              const v = src[col - 1 + c];
              slice.push(v === undefined ? '' : v);
            }
            out.push(slice);
          }
          if (hooks.corruptReadbackOnce && hooks.corruptReadbackOnce.tab === name && hooks.corruptReadbackOnce.written && row > 1 && numCols > 1) {
            hooks.corruptReadbackOnce.fired = true;
            hooks.corruptReadbackOnce = null;
            if (out.length > 0 && out[0].length > 1) {
              out[0][1] = 'CORRUPTED_BY_TEST';
            }
          }
          return out;
        },
        setValues: (vals) => {
          if (hooks.corruptReadbackOnce && hooks.corruptReadbackOnce.tab === name) {
            hooks.corruptReadbackOnce.written = true;
          }
          for (let r = 0; r < vals.length; r++) {
            const idx = row - 1 + r;
            while (data.length <= idx) data.push([]);
            for (let c = 0; c < vals[r].length; c++) {
              data[idx][col - 1 + c] = vals[r][c];
            }
          }
        },
        setValue: (val) => {
          const idx = row - 1;
          while (data.length <= idx) data.push([]);
          data[idx][col - 1] = val;
        }
      }),
      appendRow: (rowVals) => {
        data.push(rowVals.slice());
      },
      deleteRow: (rowNum) => {
        data.splice(rowNum - 1, 1);
      },
      _rows: data
    };
  }

  for (const [name, rows] of Object.entries(initialSheets)) {
    sheets.set(name, makeSheet(name, rows));
  }

  return {
    getSheetByName: (name) => sheets.get(name) || null,
    getSheets: () => Array.from(sheets.values()),
    _sheets: sheets
  };
}

function createAppsScriptVm({ initialSheets, includeDomainHandlers = true, hooks = {} }) {
  const ss = createMockSpreadsheet(initialSheets, hooks);
  let lockHeld = false;
  const scriptProps = {
    SALES_APPS_SCRIPT_SHARED_SECRET: SHARED_SECRET
  };
  const cacheStore = new Map();

  const sandbox = {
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
    SpreadsheetApp: {
      getActiveSpreadsheet: () => ss,
      flush: () => {}
    },
    LockService: {
      getScriptLock: () => ({
        waitLock: () => { lockHeld = true; },
        tryLock: () => { lockHeld = true; return true; },
        hasLock: () => lockHeld,
        releaseLock: () => { lockHeld = false; }
      })
    },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k) => (k in scriptProps ? scriptProps[k] : null),
        setProperty: (k, v) => { scriptProps[k] = String(v); },
        deleteProperty: (k) => { delete scriptProps[k]; }
      })
    },
    CacheService: {
      getScriptCache: () => ({
        get: (k) => (cacheStore.has(k) ? cacheStore.get(k) : null),
        put: (k, v) => { cacheStore.set(k, String(v)); }
      })
    },
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (txt) => ({
        _text: txt,
        setMimeType() { return this; },
        getContent() { return this._text; }
      })
    },
    Session: {
      getActiveUser: () => ({ getEmail: () => '' }),
      getScriptTimeZone: () => 'Asia/Kolkata'
    },
    Utilities: {
      Charset: { UTF_8: 'UTF-8' },
      DigestAlgorithm: { SHA_256: 'SHA-256' },
      computeHmacSha256Signature: (msg, secret) => {
        const buf = crypto.createHmac('sha256', String(secret)).update(String(msg), 'utf8').digest();
        return Array.from(buf).map(b => (b > 127 ? b - 256 : b));
      },
      computeDigest: (_alg, msg) => {
        const buf = crypto.createHash('sha256').update(String(msg), 'utf8').digest();
        return Array.from(buf).map(b => (b > 127 ? b - 256 : b));
      },
      formatDate: (d, _tz, fmt) => {
        const iso = d.toISOString();
        if (fmt === 'yyyyMMdd') return iso.slice(0, 10).replace(/-/g, '');
        return iso;
      },
      getUuid: () => crypto.randomUUID()
    }
  };

  const ctx = vm.createContext(sandbox);
  const files = [
    'Config.js',
    'SafeWriter.js',
    'IdAllocator.js',
    'AuditAndExceptions.js',
    'BootstrapOwnerHandler.js',
    'WebAppBridge_BootstrapIntegration.js',
    ...(includeDomainHandlers ? ['BridgeDomainHandlers.js'] : []),
    'WebAppBridge.js'
  ];

  for (const fname of files) {
    const fullPath = path.join(APPS_SCRIPT_DIR, fname);
    const code = fs.readFileSync(fullPath, 'utf8');
    vm.runInContext(code, ctx, { filename: fname });
  }

  return { ctx, ss };
}

function buildSignedRequest({
  action,
  target_tab,
  payload,
  nonce,
  correlation_id,
  actor_user_id = 'USR-OWNER-001',
  actor_role = 'OWNER_ADMIN',
  transaction_id = 'TX-VM-001',
  attempt_number = 1
}) {
  const payloadHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ action, target_tab, actor_user_id, actor_role, payload }), 'utf8')
    .digest('hex');

  const envelopeObj = {
    contract_version: '2.0',
    timestamp: new Date().toISOString(),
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
  const signature = crypto
    .createHmac('sha256', SHARED_SECRET)
    .update(canonicalEnvelope, 'utf8')
    .digest('hex');

  const body = JSON.stringify({
    contract_version: '2.0',
    signature_alg: 'HMAC-SHA-256',
    signature,
    canonical_envelope: canonicalEnvelope,
    ...envelopeObj
  });

  return {
    postData: { contents: body }
  };
}

function invokeDoPost(ctx, opts) {
  const res = ctx.doPost(buildSignedRequest(opts));
  return JSON.parse(res.getContent());
}

// 3. Build complete workbook fixture with ALL canonical tabs + reordered/extra physical columns on core tabs
function buildCompleteWorkbookFixture() {
  return {
    // Governance tabs
    IdAllocations: [['allocation_id', 'tab_name', 'allocated_id', 'nonce', 'created_at']],
    AuditLog: [['audit_id', 'event_datetime', 'actor_user_id', 'action', 'entity_type', 'entity_id', 'field_changed', 'old_value', 'new_value', 'reason', 'approved_by_user_id', 'related_record_id']],
    ExceptionRegister: [['exception_id', 'created_at', 'severity', 'source_function', 'tab_name', 'reference_id', 'error_message', 'payload_json', 'assigned_owner', 'due_date', 'status', 'resolution_notes', 'resolved_by', 'resolved_at']],
    IncompleteTransactions: [['txn_id', 'action', 'reference_id', 'status', 'resolved_at', 'resolved_by', 'notes']],

    // Identity, Auth & Governance
    Users: [
      ['user_id', 'full_name', 'username', 'role', 'active', 'mobile', 'email', 'salary_structure_id', 'updated_at', 'created_at', 'notes'],
      ['USR-OWNER-001', 'Owner Admin', 'owner', 'OWNER_ADMIN', true, '9999999999', 'owner@kawadswad.in', '', '', '2026-01-01T00:00:00Z', ''],
      ['USR-SALES-001', 'Field Salesman', 'sales1', 'FIELD_SALESMAN', true, '9888888888', 'sales@kawadswad.in', '', '', '2026-01-01T00:00:00Z', ''],
      ['USR-AUD-001', 'External Auditor', 'auditor1', 'AUDITOR', true, '9777777777', 'auditor@kawadswad.in', '', '', '2026-01-01T00:00:00Z', ''],
      ['USR-EMP-001', 'Existing Staff', 'staff1', 'MANAGER', true, '9666666666', 'staff1@kawadswad.in', '', '', '2026-01-01T00:00:00Z', '']
    ],
    AuthUsers: [
      ['user_id', 'username', 'password_hash', 'role', 'active', 'must_change_password', 'sessions_revoked_at', 'updated_at', 'created_at'],
      ['USR-OWNER-001', 'owner', 'hash_owner', 'OWNER_ADMIN', true, false, '', '', '2026-01-01T00:00:00Z'],
      ['USR-SALES-001', 'sales1', 'hash_sales', 'FIELD_SALESMAN', true, false, '', '', '2026-01-01T00:00:00Z'],
      ['USR-EMP-001', 'staff1', 'hash_staff1', 'MANAGER', true, false, '', '', '2026-01-01T00:00:00Z']
    ],
    RevokedTokens: [['jti', 'user_id', 'revoked_at', 'expires_at', 'reason', 'created_at', 'created_by', 'nonce']],
    CustomRoles: [
      ['role_id', 'role_name', 'permissions_json', 'active', 'created_at', 'created_by', 'nonce'],
      ['ROLE-SEED-001', 'Dispatch Coordinator', '[]', true, '2026-01-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    Settings: [
      ['setting_key', 'setting_value', 'updated_by', 'updated_at', 'created_at', 'created_by', 'nonce'],
      ['gst_rate_default', '5', 'USR-OWNER-001', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    ApprovalRequests: [
      ['request_id', 'request_type', 'target_user_id', 'requested_by', 'status', 'payload_json', 'is_consumed', 'reserved_by_sale_id', 'reserved_at', 'consumed_by_sale_id', 'consumed_at', 'decided_by', 'decided_at', 'decision_notes', 'reason', 'created_at', 'created_by', 'nonce'],
      ['APR-SEED-CANCEL', 'CREDIT_OVERRIDE', 'CUST-SEED-001', 'USR-SALES-001', 'PENDING', '{}', false, '', '', '', '', '', '', '', 'Seed cancel', '2026-01-01T00:00:00Z', 'USR-SALES-001', 'SEED'],
      ['APR-SEED-REJECT', 'PRODUCTION_BATCH', 'PB-SEED-001', 'USR-EMP-001', 'PENDING', '{}', false, '', '', '', '', '', '', '', 'Seed reject', '2026-01-01T00:00:00Z', 'USR-EMP-001', 'SEED'],
      ['APR-SEED-EXEC', 'CREDIT_OVERRIDE', 'CUST-SEED-001', 'USR-SALES-001', 'PENDING', '{}', false, '', '', '', '', '', '', '', 'Seed exec', '2026-01-01T00:00:00Z', 'USR-SALES-001', 'SEED'],
      ['APR-SEED-CREDIT', 'CREDIT_OVERRIDE', 'CUST-SEED-001', 'USR-SALES-001', 'APPROVED', '{}', false, '', '', '', '', 'USR-OWNER-001', '2026-01-01T00:00:00Z', 'Approved', 'Credit override', '2026-01-01T00:00:00Z', 'USR-SALES-001', 'SEED']
    ],

    // Master Data (Customers intentionally has REORDERED columns + EXTRA physical column!)
    Customers: [
      ['extra_physical_col', 'shop_name', 'customer_id', 'phone', 'area', 'credit_limit', 'active', 'created_at', 'created_by', 'nonce'],
      ['EXT-1', 'Seed Kirana Store', 'CUST-SEED-001', '9111111111', 'Bhopal', 10000, true, '2026-01-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    Products: [
      ['product_id', 'sku', 'product_name', 'pack_size_g', 'mrp', 'active', 'created_at', 'created_by', 'nonce'],
      ['PRD-SEED-001', 'KS-MOONG-500G', 'Moong Papad 500g', 500, 120, true, '2026-01-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    RawMaterials: [
      ['raw_material_id', 'material_name', 'category', 'unit', 'current_stock_kg', 'unit_price_inr', 'rate_status', 'created_at', 'created_by', 'nonce'],
      ['RM-SEED-001', 'Urad Dal Whole', 'WHOLE_DAL', 'KG', 500, 110, 'APPROVED', '2026-01-01T00:00:00Z', 'USR-OWNER-001', 'SEED'],
      ['RM-SEED-002', 'Urad Dal Flour', 'FLOUR', 'KG', 200, 125, 'APPROVED', '2026-01-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    Recipes: [
      ['recipe_id', 'product_id', 'version', 'approved', 'ingredients_json', 'created_at', 'created_by', 'nonce'],
      ['RCP-SEED-001', 'PRD-SEED-001', 1, false, '[]', '2026-01-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],

    // Procurement
    Suppliers: [
      ['supplier_id', 'supplier_name', 'phone', 'gstin', 'active', 'created_at', 'created_by', 'nonce'],
      ['SUP-SEED-001', 'Malwa Agro Traders', '9222222222', '23AAAAA0000A1Z5', true, '2026-01-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    PurchaseOrders: [
      ['notes', 'po_id', 'supplier_id', 'supplier_name', 'order_date', 'total_amount', 'status', 'created_at', 'created_by', 'nonce'],
      ['Seed PO', 'PO-SEED-001', 'SUP-SEED-001', 'Malwa Agro Traders', '2026-11-01', 11000, 'OPEN', '2026-11-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    PurchaseOrderItems: [
      ['po_item_id', 'po_id', 'raw_material_id', 'material_name', 'quantity_kg', 'received_quantity_kg', 'unit_price', 'created_at', 'created_by'],
      ['POI-SEED-001', 'PO-SEED-001', 'RM-SEED-001', 'Urad Dal Whole', 100, 0, 110, '2026-11-01T00:00:00Z', 'USR-OWNER-001']
    ],
    GoodsReceipts: [['receipt_id', 'po_id', 'supplier_id', 'supplier_name', 'receipt_date', 'invoice_number', 'freight_amount', 'gst_amount', 'notes', 'created_at', 'created_by', 'nonce']],
    GoodsReceiptItems: [['receipt_item_id', 'receipt_id', 'po_item_id', 'raw_material_id', 'material_name', 'quantity_kg', 'unit_price', 'created_at', 'created_by']],
    SupplierBills: [
      ['bill_id', 'supplier_id', 'bill_number', 'bill_date', 'total_amount', 'amount_paid', 'status', 'created_at', 'created_by', 'nonce'],
      ['SBIL-SEED-001', 'SUP-SEED-001', 'SUP-INV-001', '2026-11-02', 10000, 0, 'UNPAID', '2026-11-02T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    SupplierPayments: [
      ['payment_id', 'supplier_id', 'bill_id', 'amount', 'unapplied_amount', 'payment_method', 'payment_date', 'status', 'created_at', 'created_by', 'nonce'],
      ['SPAY-SEED-ADV', 'SUP-SEED-001', '', 5000, 5000, 'BANK', '2026-11-02', 'ADVANCE', '2026-11-02T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    SupplierReturns: [['return_id', 'supplier_id', 'return_date', 'reason', 'total_amount', 'status', 'created_at', 'created_by', 'nonce']],
    SupplierReturnItems: [['return_item_id', 'return_id', 'raw_material_id', 'material_name', 'quantity_kg', 'unit_price', 'created_at', 'created_by']],

    // Inventory, Milling, Production, Quality, Packaging
    RawMaterialLedger: [['raw_material_txn_id', 'txn_datetime', 'raw_material_id', 'material_name', 'txn_type', 'quantity_kg', 'unit_price_inr', 'reference_id', 'notes', 'created_at', 'created_by', 'nonce']],
    ProductionStockLedger: [
      ['movement_id', 'movement_datetime', 'product_id', 'movement_type', 'quantity_packets', 'reference_id', 'notes', 'created_at', 'created_by', 'nonce'],
      ['MOV-SEED-001', '2026-11-01T00:00:00Z', 'PRD-SEED-001', 'PACKAGING_IN', 200, 'PKB-SEED-001', 'Seed stock', '2026-11-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    MillingBatches: [
      ['milling_batch_id', 'milling_date', 'source_material_id', 'source_material_name', 'target_material_id', 'input_quantity_kg', 'flour_output_kg', 'bran_loss_kg', 'status', 'created_at', 'created_by', 'nonce'],
      ['MILL-SEED-001', '2026-11-02', 'RM-SEED-001', 'Urad Dal Whole', 'RM-SEED-002', 50, 48, 2, 'INCOMPLETE', '2026-11-02T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    ProductionBatches: [
      ['production_id', 'product_id', 'batch_date', 'output_kg', 'status', 'materials_issued', 'unit_cost_per_kg', 'approved_by', 'approved_at', 'approval_notes', 'created_at', 'created_by', 'nonce'],
      ['PB-SEED-001', 'PRD-SEED-001', '2026-11-02', 40, 'PENDING', false, 0, '', '', '', '2026-11-02T00:00:00Z', 'USR-OWNER-001', 'SEED'],
      ['PB-SEED-002', 'PRD-SEED-001', '2026-11-02', 40, 'PENDING', false, 0, '', '', '', '2026-11-02T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    PackagingBatches: [
      ['packaging_id', 'production_id', 'product_id', 'packet_count', 'status', 'discrepancy_approved', 'notes', 'created_at', 'created_by', 'nonce'],
      ['PKB-SEED-001', 'PB-SEED-001', 'PRD-SEED-001', 80, 'PENDING_REVIEW', false, 'Seed packaging', '2026-11-02T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    QualityChecks: [['qc_id', 'lot_id', 'item_name', 'inspector_user_id', 'status', 'decision', 'parameters_json', 'notes', 'created_at', 'created_by', 'nonce']],
    ProductLots: [
      ['lot_id', 'product_id', 'batch_id', 'quantity_packets', 'quality_status', 'creation_date', 'created_at', 'created_by', 'nonce'],
      ['LOT-SEED-001', 'PRD-SEED-001', 'PB-SEED-001', 80, 'PENDING_QC', '2026-11-02', '2026-11-02T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    LotMovements: [['movement_id', 'lot_id', 'movement_type', 'quantity_packets', 'from_status', 'to_status', 'notes', 'created_at', 'created_by']],
    CustomerReturns: [['return_id', 'sale_id', 'customer_id', 'return_date', 'reason', 'total_refund', 'status', 'created_at', 'created_by', 'nonce']],
    CustomerReturnItems: [['return_item_id', 'return_id', 'product_id', 'quantity_packets', 'unit_price', 'condition', 'created_at', 'created_by']],
    ComplaintsRecalls: [
      ['complaint_id', 'report_type', 'product_id', 'lot_id', 'severity', 'status', 'description', 'closure_date', 'corrective_action', 'created_at', 'created_by', 'nonce'],
      ['CMP-SEED-001', 'COMPLAINT', 'PRD-SEED-001', 'LOT-SEED-001', 'MEDIUM', 'OPEN', 'Seed complaint', '', '', '2026-11-02T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],

    // Sales, Logistics, Expenses, Closing (Sales has reordered + extra physical column!)
    Sales: [
      ['extra_sales_col', 'bill_status', 'sale_id', 'bill_number', 'sale_datetime', 'customer_id', 'salesman_user_id', 'bill_total', 'txn_status', 'transaction_status', 'delivery_status', 'owner_credit_approval_id', 'created_at', 'created_by', 'nonce'],
      ['S-EXT', 'DRAFT', 'INV-SEED-DRAFT', 'BILL-DRAFT', '2026-11-03T10:00:00Z', 'CUST-SEED-001', 'USR-SALES-001', 1200, 'COMPLETE', 'COMPLETE', 'PENDING', '', '2026-11-03T10:00:00Z', 'USR-SALES-001', 'SEED'],
      ['S-EXT', 'ISSUED', 'INV-SEED-OPEN', 'BILL-OPEN', '2026-11-03T10:05:00Z', 'CUST-SEED-001', 'USR-SALES-001', 2400, 'INCOMPLETE', 'INCOMPLETE', 'DELIVERED', '', '2026-11-03T10:05:00Z', 'USR-SALES-001', 'SEED'],
      ['S-EXT', 'ISSUED', 'INV-SEED-CANCEL', 'BILL-CAN', '2026-11-03T10:10:00Z', 'CUST-SEED-001', 'USR-SALES-001', 600, 'COMPLETE', 'COMPLETE', 'DELIVERED', '', '2026-11-03T10:10:00Z', 'USR-SALES-001', 'SEED']
    ],
    SaleItems: [
      ['sale_item_id', 'sale_id', 'product_id', 'quantity_packets', 'actual_unit_price', 'line_total'],
      ['SIT-SEED-001', 'INV-SEED-DRAFT', 'PRD-SEED-001', 10, 120, 1200]
    ],
    SalesOrders: [['so_id', 'sales_order_id', 'order_number', 'customer_id', 'order_date', 'total_amount', 'status', 'created_at', 'created_by', 'nonce']],
    SalesOrderItems: [['so_item_id', 'so_id', 'product_id', 'quantity_packets', 'unit_price', 'created_at', 'created_by']],
    Payments: [['payment_id', 'sale_id', 'payment_datetime', 'payment_method', 'amount', 'payment_status', 'reference_number', 'created_at', 'created_by', 'nonce']],
    CashLedger: [['cash_txn_id', 'txn_datetime', 'txn_type', 'amount', 'reference_id', 'notes', 'created_at', 'created_by']],
    SalesmanStockLedger: [
      ['stock_txn_id', 'txn_datetime', 'salesman_user_id', 'product_id', 'txn_type', 'quantity', 'related_sale_id', 'reference_sale_id', 'reference_id', 'notes', 'created_at', 'created_by', 'nonce'],
      ['STK-SEED-WH', '2026-11-01T00:00:00Z', 'WAREHOUSE', 'PRD-SEED-001', 'WAREHOUSE_IN', 500, '', '', 'WH-SEED', 'Warehouse opening', '2026-11-01T00:00:00Z', 'USR-OWNER-001', 'SEED'],
      ['STK-SEED-VAN', '2026-11-01T00:00:00Z', 'USR-SALES-001', 'PRD-SEED-001', 'VAN_LOAD', 100, '', '', 'VAN-SEED', 'Van opening', '2026-11-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    ShopVisits: [['visit_id', 'customer_id', 'salesman_user_id', 'visit_datetime', 'notes', 'created_at', 'created_by', 'nonce']],
    Expenses: [
      ['expense_id', 'expense_datetime', 'salesman_user_id', 'category', 'amount', 'approval_status', 'related_closing_id', 'notes', 'created_at', 'created_by', 'nonce'],
      ['EXP-SEED-001', '2026-11-03T11:00:00Z', 'USR-SALES-001', 'FUEL', 500, 'PENDING', '', 'Van fuel', '2026-11-03T11:00:00Z', 'USR-SALES-001', 'SEED']
    ],
    DailyClosing: [
      ['closing_id', 'closing_date', 'salesman_user_id', 'cash_collected', 'closing_status', 'notes', 'created_at', 'created_by', 'nonce'],
      ['DCL-SEED-001', '2026-11-03', 'USR-SALES-001', 2400, 'SUBMITTED', 'Seed closing', '2026-11-03T18:00:00Z', 'USR-SALES-001', 'SEED']
    ],
    StockDiscrepancies: [
      ['discrepancy_id', 'product_id', 'salesman_user_id', 'quantity_diff', 'status', 'reason', 'notes', 'created_at', 'created_by', 'nonce'],
      ['DISC-SEED-001', 'PRD-SEED-001', 'USR-SALES-001', -2, 'PENDING', 'Damaged packet', '', '2026-11-03T12:00:00Z', 'USR-SALES-001', 'SEED']
    ],
    VanLoadingPasses: [
      ['pass_id', 'pass_number', 'salesman_user_id', 'status', 'items_json', 'notes', 'created_at', 'created_by', 'nonce'],
      ['VLP-SEED-ACC', 'VLP-001', 'USR-SALES-001', 'PENDING_ACCEPTANCE', '[]', '', '2026-11-03T08:00:00Z', 'USR-OWNER-001', 'SEED'],
      ['VLP-SEED-DISC', 'VLP-002', 'USR-SALES-001', 'PENDING_ACCEPTANCE', '[]', '', '2026-11-03T08:05:00Z', 'USR-OWNER-001', 'SEED'],
      ['VLP-SEED-CAN', 'VLP-003', 'USR-SALES-001', 'PENDING_ACCEPTANCE', '[]', '', '2026-11-03T08:10:00Z', 'USR-OWNER-001', 'SEED']
    ],
    ProductionDispatches: [
      ['dispatch_id', 'product_id', 'quantity_packets', 'destination', 'status', 'notes', 'created_at', 'created_by', 'nonce'],
      ['DSP-SEED-001', 'PRD-SEED-001', 20, 'WAREHOUSE', 'DISPATCHED', 'Seed dispatch', '2026-11-02T12:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    MarketplaceSettlements: [['settlement_id', 'channel', 'settlement_date', 'gross_amount', 'net_amount', 'created_at', 'created_by', 'nonce']],

    // Accounting (Reordered headers on JournalHeaders + JournalLines!)
    ChartOfAccounts: [
      ['account_code', 'account_name', 'account_type', 'active'],
      ['1110', 'Cash in Factory Safe', 'ASSET', true],
      ['4100', 'Sales Revenue', 'REVENUE', true],
      ['9999', 'Deprecated Suspense', 'EXPENSE', false]
    ],
    AccountingPeriods: [
      ['period_id', 'start_date', 'end_date', 'is_closed', 'status', 'closed_by', 'closed_at', 'notes'],
      ['PER-2026-10', '2026-10-01', '2026-10-31', true, 'CLOSED', 'USR-OWNER-001', '2026-11-01T00:00:00Z', 'Closed Oct'],
      ['PER-2026-11', '2026-11-01', '2026-11-30', false, 'OPEN', '', '', 'Open Nov'],
      ['PER-2026-12', '2026-12-01', '2026-12-31', false, 'OPEN', '', '', 'Open Dec']
    ],
    JournalHeaders: [
      ['extra_jv_col', 'status', 'journal_id', 'voucher_date', 'entry_date', 'description', 'reference_id', 'total_debit', 'total_credit', 'reversal_of_journal_id', 'created_at', 'created_by', 'nonce'],
      ['JV-EXT', 'POSTED', 'JV-SEED-001', '2026-11-05', '2026-11-05', 'Seed posted voucher', 'REF-SEED', 1000, 1000, '', '2026-11-05T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    JournalLines: [
      ['credit', 'debit', 'account_code', 'journal_id', 'line_id', 'line_no', 'description'],
      [0, 1000, '1110', 'JV-SEED-001', 'JVL-SEED-1', 1, 'Cash Dr'],
      [1000, 0, '4100', 'JV-SEED-001', 'JVL-SEED-2', 2, 'Sales Cr']
    ],

    // Workforce, Attendance, Payroll, Incentives, Advances
    Workers: [['worker_id', 'worker_name', 'phone', 'daily_wage', 'active', 'created_at', 'created_by', 'nonce']],
    WorkerAttendance: [
      ['attendance_id', 'worker_id', 'attendance_date', 'date', 'status', 'notes', 'created_at', 'created_by', 'nonce'],
      ['ATT-SEED-CORR', 'WRK-SEED-001', '2026-11-03', '2026-11-03', 'PRESENT', '', '2026-11-03T09:00:00Z', 'USR-OWNER-001', 'SEED'],
      ['ATT-SEED-DUP', 'WRK-SEED-001', '2026-11-03', '2026-11-03', 'PRESENT', 'Dup', '2026-11-03T09:01:00Z', 'USR-OWNER-001', 'SEED']
    ],
    EmployeeAttendance: [
      ['attendance_id', 'user_id', 'attendance_date', 'check_in_time', 'check_out_time', 'status', 'created_at', 'created_by', 'nonce'],
      ['EATT-SEED-001', 'USR-EMP-001', '2026-11-03', '2026-11-03T09:00:00Z', '', 'CHECKED_IN', '2026-11-03T09:00:00Z', 'USR-EMP-001', 'SEED']
    ],
    WorkAssignments: [
      ['task_id', 'title', 'assigned_to', 'status', 'notes', 'created_at', 'created_by', 'nonce'],
      ['TSK-SEED-001', 'Inspect mill', 'USR-EMP-001', 'ASSIGNED', '', '2026-11-03T09:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    FreelancerProjects: [['project_id', 'project_name', 'freelancer_name', 'budget', 'status', 'created_at', 'created_by', 'nonce']],
    FreelancerMilestones: [
      ['milestone_id', 'project_id', 'title', 'amount', 'status', 'created_at', 'created_by', 'nonce'],
      ['MLS-SEED-001', 'PRJ-SEED-001', 'Label Design', 3000, 'PENDING', '2026-11-03T09:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    LabourMaster: [
      ['labour_id', 'labour_name', 'phone', 'rate', 'active', 'created_at', 'created_by', 'nonce'],
      ['LAB-SEED-001', 'Ramesh Helper', '9333333333', 450, true, '2026-11-01T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    LabourAttendance: [
      ['attendance_id', 'labour_id', 'attendance_date', 'date', 'status', 'created_at', 'created_by'],
      ['LAT-SEED-001', 'LAB-SEED-001', '2026-11-03', '2026-11-03', 'PRESENT', '2026-11-03T09:00:00Z', 'USR-OWNER-001']
    ],
    LabourWorkEntries: [
      ['entry_id', 'worker_id', 'work_date', 'activity_name', 'units_completed', 'piece_rate', 'status', 'verified_by', 'verified_at', 'paid_by', 'paid_at', 'notes', 'created_at', 'created_by', 'nonce'],
      ['LWE-SEED-SUB', 'WRK-SEED-001', '2026-11-03', 'Papad Rolling', 20, 15, 'SUBMITTED', '', '', '', '', '', '2026-11-03T09:00:00Z', 'USR-OWNER-001', 'SEED'],
      ['LWE-SEED-VER', 'WRK-SEED-001', '2026-11-03', 'Papad Drying', 10, 20, 'VERIFIED', 'USR-OWNER-001', '2026-11-03T10:00:00Z', '', '', '', '2026-11-03T09:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    SalaryStructures: [['structure_id', 'user_id', 'base_salary', 'active', 'created_at', 'created_by', 'nonce']],
    PayrollRuns: [
      ['payroll_run_id', 'month', 'status', 'total_net', 'created_at', 'created_by', 'nonce'],
      ['PAY-SEED-001', '2026-11', 'DRAFT', 15000, '2026-11-25T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],
    PayrollItems: [
      ['item_id', 'payroll_item_id', 'payroll_run_id', 'user_id', 'gross_amount', 'net_amount', 'status'],
      ['PYI-SEED-001', 'PYI-SEED-001', 'PAY-SEED-001', 'USR-EMP-001', 15000, 15000, 'DRAFT']
    ],
    WorkforcePayments: [['payment_id', 'payment_date', 'payment_type', 'recipient_id', 'reference_id', 'amount', 'payment_method', 'payment_reference', 'notes', 'created_at', 'created_by', 'nonce']],
    SalaryReceipts: [['receipt_id', 'receipt_number', 'payment_id', 'payment_date', 'recipient_id', 'amount']],
    EmployeeAdvances: [
      ['advance_id', 'user_id', 'amount', 'status', 'payment_method', 'payment_reference', 'disbursed_by', 'disbursed_at', 'notes'],
      ['ADV-SEED-APP', 'USR-EMP-001', 2000, 'APPROVED', '', '', '', '', 'Approved advance'],
      ['ADV-SEED-PEND', 'USR-EMP-001', 2000, 'PENDING', '', '', '', '', 'Unapproved advance']
    ],
    SalaryIncentives: [
      ['record_id', 'user_id', 'amount', 'approval_status', 'paid_datetime', 'payment_reference', 'created_at', 'created_by', 'nonce'],
      ['SINC-SEED-001', 'USR-SALES-001', 1000, 'PENDING', '', '', '2026-11-03T00:00:00Z', 'USR-OWNER-001', 'SEED']
    ],

    // Unapproved pending Owner mapping tabs (present in sheet, MUST still be blocked fail-closed!)
    AssetsMaintenance: [['maintenance_id', 'asset_name', 'cost']],
    ComplianceRecords: [['compliance_id', 'title', 'status']]
  };
}

// 4. Canonical realistic payloads for all 125 runnable non-bootstrap actions
function buildPayloadsForAllActions() {
  return {
    // Group 00: Auth, Users, Roles, Settings, Approvals
    REVOKE_TOKEN: { jti: 'JTI-VM-001', user_id: 'USR-OWNER-001', revoked_at: '2026-11-10T10:00:00Z', reason: 'Manual logout' },
    REVOKE_USER_SESSIONS: { user_id: 'USR-EMP-001', sessions_revoked_at: '2026-11-10T10:00:00Z' },
    CHANGE_PASSWORD: { user_id: 'USR-OWNER-001', password_hash: 'new_hash_owner', must_change_password: false },
    RESET_PASSWORD: { user_id: 'USR-EMP-001', password_hash: 'reset_hash_emp', must_change_password: true },
    CREATE_USER: { full_name: 'New Operator', username: 'op_vm_1', role: 'PRODUCTION', active: true, password_hash: 'hash_op_1' },
    UPDATE_USER: { user_id: 'USR-EMP-001', full_name: 'Updated Staff Name' },
    DEACTIVATE_USER: { user_id: 'USR-EMP-001', active: false },
    REACTIVATE_USER: { user_id: 'USR-EMP-001', active: true },
    RECONCILE_ROLE_ALIAS: { user_id: 'USR-EMP-001', target_canonical_role: 'PA' },
    UPDATE_SELF_PROFILE: { user_id: 'USR-OWNER-001', full_name: 'Owner Admin Verified' },
    CREATE_CUSTOM_ROLE: { role_name: 'Quality Lead', permissions_json: '["quality:view"]' },
    UPDATE_CUSTOM_ROLE: { role_id: 'ROLE-SEED-001', role_name: 'Dispatch Supervisor' },
    DELETE_CUSTOM_ROLE: { role_id: 'ROLE-SEED-001' },
    UPDATE_CA_POLICY: { setting_key: 'gst_rate_default', setting_value: '5' },
    CREATE_APPROVAL_REQUEST: { request_type: 'CREDIT_OVERRIDE', target_user_id: 'CUST-SEED-001', status: 'PENDING', reason: 'Festive order' },
    REJECT_APPROVAL_REQUEST: { request_id: 'APR-SEED-REJECT', status: 'REJECTED', decision_notes: 'Rejected in VM test' },
    APPROVE_AND_EXECUTE_REQUEST: { request_id: 'APR-SEED-EXEC', status: 'EXECUTED', decision_notes: 'Approved in VM test' },
    CANCEL_APPROVAL_REQUEST: { request_id: 'APR-SEED-CANCEL', status: 'CANCELLED' },
    RESERVE_CREDIT_APPROVAL: { request_id: 'APR-SEED-CREDIT', reserved_by_sale_id: 'INV-RES-001' },
    RELEASE_CREDIT_APPROVAL: { request_id: 'APR-SEED-CREDIT' },
    CONSUME_CREDIT_APPROVAL: { request_id: 'APR-SEED-CREDIT', is_consumed: true, consumed_by_sale_id: 'INV-CON-001' },

    // Group 01: Master Data
    CREATE_PRODUCT: { sku: 'KS-URAD-250G', product_name: 'Urad Papad 250g', pack_size_g: 250, mrp: 65, active: true },
    UPDATE_PRODUCT: { product_id: 'PRD-SEED-001', mrp: 125 },
    CREATE_CUSTOMER: { shop_name: 'Shree Ganesh Kirana', phone: '9444444444', area: 'Indore', credit_limit: 15000, active: true },
    UPDATE_CUSTOMER: { customer_id: 'CUST-SEED-001', shop_name: 'Seed Kirana Store Updated' },
    CREATE_RAW_MATERIAL_MASTER: { material_name: 'Black Pepper Whole', category: 'SPICE', unit: 'KG', unit_price_inr: 620, rate_status: 'APPROVED' },
    UPDATE_RAW_MATERIAL_RATE: { raw_material_id: 'RM-SEED-001', unit_price_inr: 115, rate_status: 'APPROVED' },
    CREATE_RECIPE: { product_id: 'PRD-SEED-001', version: 2, approved: false, ingredients_json: '[{"rm":"RM-SEED-001","kg":10}]' },
    APPROVE_RECIPE_VERSION: { product_id: 'PRD-SEED-001', version: 2, approved: true, ingredients_json: '[{"rm":"RM-SEED-001","kg":10}]' },

    // Group 02: Procurement
    CREATE_SUPPLIER: { supplier_name: 'Narmada Pulses Pvt Ltd', phone: '9555555555', active: true },
    UPDATE_SUPPLIER: { supplier_id: 'SUP-SEED-001', phone: '9222222299' },
    CREATE_PURCHASE_ORDER: {
      supplier_id: 'SUP-SEED-001',
      supplier_name: 'Malwa Agro Traders',
      order_date: '2026-11-10',
      total_amount: 5500,
      status: 'OPEN',
      items: [{ raw_material_id: 'RM-SEED-001', material_name: 'Urad Dal Whole', quantity_kg: 50, unit_price: 110 }]
    },
    CANCEL_PURCHASE_ORDER: { po_id: 'PO-SEED-001', status: 'CANCELLED' },
    RECEIVE_GOODS: {
      po_id: 'PO-SEED-001',
      supplier_id: 'SUP-SEED-001',
      receipt_date: '2026-11-10',
      items: [{ po_item_id: 'POI-SEED-001', raw_material_id: 'RM-SEED-001', material_name: 'Urad Dal Whole', quantity_kg: 20, unit_price: 110 }]
    },
    CREATE_GOODS_RECEIPT: {
      po_id: 'PO-SEED-001',
      supplier_id: 'SUP-SEED-001',
      receipt_date: '2026-11-10',
      invoice_number: 'GRN-INV-100',
      items: [{ raw_material_id: 'RM-SEED-001', material_name: 'Urad Dal Whole', quantity_kg: 15, unit_price: 110 }]
    },
    RECORD_SUPPLIER_BILL: { supplier_id: 'SUP-SEED-001', bill_number: 'SB-VM-001', bill_date: '2026-11-10', total_amount: 4000, status: 'UNPAID' },
    RECORD_SUPPLIER_PAYMENT: { supplier_id: 'SUP-SEED-001', bill_id: 'SBIL-SEED-001', amount: 2000, payment_method: 'BANK', payment_date: '2026-11-10' },
    APPLY_SUPPLIER_ADVANCE: { payment_id: 'SPAY-SEED-ADV', bill_id: 'SBIL-SEED-001', amount: 1500 },
    CREATE_SUPPLIER_RETURN: {
      supplier_id: 'SUP-SEED-001',
      return_date: '2026-11-10',
      reason: 'Moisture excess',
      total_amount: 1100,
      items: [{ raw_material_id: 'RM-SEED-001', material_name: 'Urad Dal Whole', quantity_kg: 10, unit_price: 110 }]
    },

    // Group 03 & 04: Inventory, Milling, Production
    VERIFY_RAW_MATERIAL_OPENING_STOCK: { raw_material_id: 'RM-SEED-001', material_name: 'Urad Dal Whole', quantity_kg: 100, unit_price_inr: 110, txn_type: 'OPENING_VERIFIED' },
    RECEIVE_RAW_MATERIAL: { raw_material_id: 'RM-SEED-001', material_name: 'Urad Dal Whole', quantity_kg: 25, unit_price_inr: 112, txn_type: 'PURCHASE_IN' },
    ADJUST_RAW_MATERIAL_STOCK: { raw_material_id: 'RM-SEED-001', material_name: 'Urad Dal Whole', quantity_kg: -2, txn_type: 'ADJUSTMENT', notes: 'Spillage' },
    ADJUST_FINISHED_GOODS_STOCK: { product_id: 'PRD-SEED-001', quantity_packets: -1, movement_type: 'DAMAGE_ADJUSTMENT', notes: 'Torn pouch' },
    RECORD_MILLING_BATCH: {
      milling_date: '2026-11-10',
      source_material_id: 'RM-SEED-001',
      source_material_name: 'Urad Dal Whole',
      target_material_id: 'RM-SEED-002',
      input_quantity_kg: 30,
      flour_output_kg: 29,
      bran_loss_kg: 1
    },
    RECOVER_MILLING_BATCH: { milling_batch_id: 'MILL-SEED-001', raw_material_id: 'RM-SEED-002', material_name: 'Urad Dal Flour', quantity_kg: 48, txn_type: 'MILLING_IN' },
    CREATE_PRODUCTION_BATCH: { product_id: 'PRD-SEED-001', batch_date: '2026-11-10', output_kg: 35, status: 'PENDING' },
    RECOVER_RAW_MATERIALS_STATUS: { production_id: 'PB-SEED-001', materials_issued: true },
    ISSUE_RAW_MATERIALS: {
      production_id: 'PB-SEED-001',
      issue_txn_id: 'ISS-VM-001',
      deductions: [{ raw_material_id: 'RM-SEED-002', material_name: 'Urad Dal Flour', quantity_kg: 10 }]
    },
    REJECT_PRODUCTION_BATCH: {
      production_id: 'PB-SEED-002',
      updates: { status: 'REJECTED', approval_notes: 'Moisture out of spec' }
    },
    APPROVE_PRODUCTION_BATCH: {
      production_id: 'PB-SEED-001',
      status: 'APPROVED',
      stock_movement: { product_id: 'PRD-SEED-001', quantity_packets: 60, movement_type: 'PRODUCTION_IN' }
    },
    RESOLVE_LEGACY_BATCH_COST: { production_id: 'PB-SEED-001', unit_cost_per_kg: 92.5 },

    // Group 05 & 06: Packaging, Quality, Lots, Returns, Complaints
    RECORD_PACKAGING_PENDING_REVIEW: { production_id: 'PB-SEED-001', product_id: 'PRD-SEED-001', packet_count: 50, status: 'PENDING_REVIEW' },
    RECONCILE_PACKAGING_BATCH: { packaging_id: 'PKB-SEED-001', packet_count: 80, status: 'RECONCILED' },
    RECORD_PACKAGING_BATCH: { production_id: 'PB-SEED-001', product_id: 'PRD-SEED-001', packet_count: 40, status: 'APPROVED' },
    RECOVER_PACKAGING: { packaging_id: 'PKB-SEED-001', product_id: 'PRD-SEED-001', packet_count: 80, status: 'APPROVED' },
    APPROVE_PACKAGING_DISCREPANCY: {
      packaging_id: 'PKB-SEED-001',
      discrepancy_approved: true,
      stock_movements: [{ product_id: 'PRD-SEED-001', quantity_packets: 2, movement_type: 'DISCREPANCY_ADJ' }]
    },
    CREATE_QUALITY_CHECK: {
      lot_id: 'LOT-SEED-001',
      item_name: 'Moong Papad 500g',
      decision: 'APPROVED',
      status: 'COMPLETED',
      lot_status_update: { lot_id: 'LOT-SEED-001', quality_status: 'APPROVED' }
    },
    CREATE_PRODUCT_LOT: { product_id: 'PRD-SEED-001', batch_id: 'PB-SEED-001', quantity_packets: 40, quality_status: 'PENDING_QC' },
    UPDATE_LOT_STATUS: { lot_id: 'LOT-SEED-001', quality_status: 'RELEASED', notes: 'QC passed' },
    CREATE_CUSTOMER_RETURN: {
      sale_id: 'INV-SEED-OPEN',
      customer_id: 'CUST-SEED-001',
      return_date: '2026-11-10',
      reason: 'Transit damage',
      total_refund: 240,
      items: [{ product_id: 'PRD-SEED-001', quantity_packets: 2, unit_price: 120, condition: 'DAMAGED' }]
    },
    CREATE_COMPLAINT_OR_RECALL: {
      report_type: 'COMPLAINT',
      product_id: 'PRD-SEED-001',
      lot_id: 'LOT-SEED-001',
      severity: 'HIGH',
      status: 'OPEN',
      description: 'Seal issue',
      lot_quarantine_update: { lot_id: 'LOT-SEED-001', quality_status: 'QUARANTINED' }
    },
    CLOSE_COMPLAINT: { complaint_id: 'CMP-SEED-001', status: 'CLOSED', closure_date: '2026-11-10', corrective_action: 'Re-calibrated sealer' },

    // Group 07 & 09: Sales, Logistics, Van Stock, Closing, Expenses
    CREATE_SALE: {
      customer_id: 'CUST-SEED-001',
      salesman_user_id: 'USR-SALES-001',
      bill_total: 600,
      bill_status: 'ISSUED',
      txn_status: 'COMPLETE',
      sale_items: [{ product_id: 'PRD-SEED-001', quantity_packets: 5, actual_unit_price: 120, line_total: 600 }],
      payment: { payment_method: 'CASH', amount: 600, payment_status: 'RECEIVED' }
    },
    CREATE_SALES_INVOICE: {
      customer_id: 'CUST-SEED-001',
      salesman_user_id: 'USR-SALES-001',
      bill_total: 360,
      bill_status: 'ISSUED',
      items: [{ product_id: 'PRD-SEED-001', quantity_packets: 3, actual_unit_price: 120, line_total: 360 }]
    },
    CREATE_SALES_ORDER: {
      customer_id: 'CUST-SEED-001',
      order_date: '2026-11-10',
      total_amount: 1200,
      items: [{ product_id: 'PRD-SEED-001', quantity_packets: 10, unit_price: 120 }]
    },
    CREATE_LEGACY_SALES_ORDER: {
      order: { customer_id: 'CUST-SEED-001', salesman_user_id: 'USR-SALES-001', bill_total: 480, bill_status: 'DRAFT' },
      items: [{ product_id: 'PRD-SEED-001', quantity_packets: 4, actual_unit_price: 120, line_total: 480 }]
    },
    CONFIRM_SALES_ORDER: {
      sale_id: 'INV-SEED-DRAFT',
      bill_status: 'ISSUED',
      delivery_status: 'DELIVERED',
      stock_ledger_rows: [{ salesman_user_id: 'USR-SALES-001', product_id: 'PRD-SEED-001', txn_type: 'SOLD_DELIVERY', quantity: -10 }]
    },
    MARK_SALE_COMPLETE: { sale_id: 'INV-SEED-OPEN', txn_status: 'COMPLETE' },
    RESUME_SALE: {
      sale_id: 'INV-SEED-OPEN',
      txn_status: 'COMPLETE',
      sale_items: [{ product_id: 'PRD-SEED-001', quantity_packets: 2, actual_unit_price: 120, line_total: 240 }]
    },
    CANCEL_SALE: { sale_id: 'INV-SEED-CANCEL', bill_status: 'CANCELLED', reason: 'Customer cancelled' },
    RECORD_SALE_PAYMENT: { sale_id: 'INV-SEED-OPEN', payment_method: 'UPI', amount: 1200, payment_status: 'RECEIVED', reference_number: 'UPI-VM-101' },
    LOG_SHOP_VISIT: { customer_id: 'CUST-SEED-001', salesman_user_id: 'USR-SALES-001', visit_datetime: '2026-11-10T11:00:00Z', notes: 'Routine beat visit' },
    SUBMIT_EXPENSE: { salesman_user_id: 'USR-SALES-001', category: 'FUEL', amount: 350, approval_status: 'PENDING', notes: 'Diesel' },
    REVIEW_EXPENSE: { expense_id: 'EXP-SEED-001', approval_status: 'APPROVED', notes: 'Bill verified' },
    SUBMIT_DAILY_CLOSING: { closing_date: '2026-11-10', salesman_user_id: 'USR-SALES-001', cash_collected: 1800, closing_status: 'SUBMITTED', qualifying_expense_ids: ['EXP-SEED-001'] },
    REVIEW_DAILY_CLOSING: { closing_id: 'DCL-SEED-001', closing_status: 'APPROVED' },
    RECORD_STOCK_MOVEMENT: { salesman_user_id: 'USR-SALES-001', product_id: 'PRD-SEED-001', txn_type: 'VAN_LOAD', quantity: 10 },
    SUBMIT_STOCK_DISCREPANCY: { product_id: 'PRD-SEED-001', salesman_user_id: 'USR-SALES-001', quantity_diff: -1, status: 'PENDING', reason: 'Damaged seal' },
    REVIEW_STOCK_DISCREPANCY: { discrepancy_id: 'DISC-SEED-001', status: 'APPROVED', adjustment_movement: { salesman_user_id: 'USR-SALES-001', product_id: 'PRD-SEED-001', txn_type: 'ADJUSTMENT', quantity: -2 } },
    REQUEST_STOCK_ADJUSTMENT: { product_id: 'PRD-SEED-001', ledger_type: 'PRODUCTION', adjustment_qty: -3, reason: 'Physical audit variance', status: 'PENDING_OWNER_APPROVAL' },
    RECONCILE_FACTORY_STOCK: { product_id: 'PRD-SEED-001', movement_type: 'RECONCILIATION', quantity_packets: 1, notes: 'Cycle count' },
    RECONCILE_WAREHOUSE_STOCK: { salesman_user_id: 'WAREHOUSE', product_id: 'PRD-SEED-001', txn_type: 'RECONCILIATION', quantity: 2 },
    RECONCILE_SALESMAN_STOCK: { salesman_user_id: 'USR-SALES-001', product_id: 'PRD-SEED-001', txn_type: 'RECONCILIATION', quantity: -1 },
    CREATE_VAN_LOADING_PASS: { salesman_user_id: 'USR-SALES-001', status: 'PENDING_ACCEPTANCE', items_json: '[{"product_id":"PRD-SEED-001","qty":10}]' },
    ACCEPT_VAN_LOADING_PASS: {
      pass_id: 'VLP-SEED-ACC',
      pass_number: 'VLP-001',
      status: 'ACCEPTED',
      ledger_movements: [{ salesman_user_id: 'USR-SALES-001', product_id: 'PRD-SEED-001', txn_type: 'VAN_LOAD', quantity: 10, reference_id: 'VLP-001' }]
    },
    REPORT_VAN_LOADING_DISCREPANCY: {
      pass_id: 'VLP-SEED-DISC',
      status: 'DISCREPANCY_REPORTED',
      discrepancy: { product_id: 'PRD-SEED-001', salesman_user_id: 'USR-SALES-001', quantity_diff: -1, status: 'PENDING', reason: 'Short loaded' }
    },
    CANCEL_VAN_LOADING_PASS: { pass_id: 'VLP-SEED-CAN', status: 'CANCELLED' },
    PRODUCTION_STOCK_DISPATCH: { product_id: 'PRD-SEED-001', quantity_packets: 15, destination: 'WAREHOUSE' },
    RECONCILE_DISPATCH: { dispatch_id: 'DSP-SEED-001', status: 'RECONCILED' },
    RECORD_DISTRIBUTION_DISPATCH: { product_id: 'PRD-SEED-001', quantity_packets: 12, destination: 'VAN_ROUTE_1' },

    // Group 08: Channels
    RECORD_MARKETPLACE_SETTLEMENT: { channel: 'AMAZON', settlement_date: '2026-11-10', gross_amount: 5000, net_amount: 4350 },

    // Group 10: Accounting
    POST_JOURNAL_VOUCHER: {
      voucher_date: '2026-11-10',
      description: 'Cash sales posting',
      status: 'POSTED',
      lines: [
        { account_code: '1110', debit: 500, credit: 0, description: 'Cash Dr' },
        { account_code: '4100', debit: 0, credit: 500, description: 'Sales Cr' }
      ]
    },
    REVERSE_JOURNAL_VOUCHER: {
      original_journal_id: 'JV-SEED-001',
      voucher_date: '2026-11-10',
      description: 'Reversal of JV-SEED-001',
      lines: [
        { account_code: '4100', debit: 1000, credit: 0, description: 'Rev Sales Dr' },
        { account_code: '1110', debit: 0, credit: 1000, description: 'Rev Cash Cr' }
      ]
    },
    CLOSE_ACCOUNTING_PERIOD: { period_id: 'PER-2026-12', is_closed: true, status: 'CLOSED' },

    // Group 11: Workforce, Attendance, Payroll, Incentives, Advances
    CREATE_WORKER: { worker_name: 'Suresh Mill Operator', phone: '9000000001', daily_wage: 500, active: true },
    RECORD_WORKER_ATTENDANCE: { worker_id: 'WRK-SEED-001', attendance_date: '2026-11-10', status: 'PRESENT' },
    RECORD_BULK_WORKER_ATTENDANCE: {
      attendance_date: '2026-11-11',
      records: [
        { worker_id: 'WRK-SEED-001', status: 'PRESENT' },
        { worker_id: 'WRK-SEED-002', status: 'HALF_DAY' }
      ]
    },
    CORRECT_WORKER_ATTENDANCE: { attendance_id: 'ATT-SEED-CORR', status: 'HALF_DAY', notes: 'Left early' },
    REMOVE_DUPLICATE_ATTENDANCE: { attendance_id: 'ATT-SEED-DUP' },
    CHECK_IN_ATTENDANCE: { user_id: 'USR-EMP-001', attendance_date: '2026-11-10', check_in_time: '2026-11-10T09:00:00Z', status: 'CHECKED_IN' },
    CHECK_OUT_ATTENDANCE: { attendance_id: 'EATT-SEED-001', check_out_time: '2026-11-10T18:00:00Z', status: 'CHECKED_OUT' },
    ASSIGN_TASK: { title: 'Clean flour sifter', assigned_to: 'USR-EMP-001', status: 'ASSIGNED' },
    UPDATE_TASK: { task_id: 'TSK-SEED-001', notes: 'In progress' },
    SUBMIT_TASK: { task_id: 'TSK-SEED-001', status: 'SUBMITTED' },
    REVIEW_TASK: { task_id: 'TSK-SEED-001', status: 'APPROVED' },
    CREATE_PROJECT: { project_name: 'Packaging Artwork 2026', freelancer_name: 'Studio Bhopal', budget: 12000, status: 'ACTIVE' },
    CREATE_MILESTONE: { project_id: 'PRJ-SEED-001', title: 'Print Proof', amount: 4000, status: 'PENDING' },
    SUBMIT_MILESTONE: { milestone_id: 'MLS-SEED-001', status: 'SUBMITTED' },
    REVIEW_MILESTONE: { milestone_id: 'MLS-SEED-001', status: 'APPROVED' },
    CREATE_LABOUR: { labour_name: 'Mahesh Loader', phone: '9000000002', rate: 400, active: true },
    UPDATE_LABOUR: { labour_id: 'LAB-SEED-001', rate: 475 },
    BULK_LABOUR_ATTENDANCE: {
      attendance_date: '2026-11-10',
      inserts: [{ labour_id: 'LAB-SEED-001', status: 'PRESENT' }],
      updates: [{ attendance_id: 'LAT-SEED-001', labour_id: 'LAB-SEED-001', status: 'HALF_DAY' }]
    },
    CREATE_WORK_ENTRY: { worker_id: 'WRK-SEED-001', work_date: '2026-11-10', activity_name: 'Sorting', units_completed: 15, piece_rate: 10, status: 'RECORDED' },
    SUBMIT_GIG_WORK_ENTRY: { worker_id: 'WRK-SEED-001', work_date: '2026-11-10', activity_name: 'Rolling', units_completed: 25, piece_rate: 12, status: 'SUBMITTED' },
    VERIFY_GIG_WORK_ENTRY: { entry_id: 'LWE-SEED-SUB', target_status: 'VERIFIED', notes: 'Counted ok' },
    PAY_GIG_WORK_ENTRY: { entry_id: 'LWE-SEED-VER', target_status: 'PAID', payment_method: 'CASH', payment_reference: 'CASH-GIG-1' },
    UPSERT_SALARY_STRUCTURE: { user_id: 'USR-EMP-001', base_salary: 18000, active: true, update_user_structure_id: true },
    CALCULATE_PAYROLL: {
      month: '2026-12',
      status: 'DRAFT',
      total_net: 18000,
      items: [{ user_id: 'USR-EMP-001', gross_amount: 18000, net_amount: 18000, status: 'DRAFT' }]
    },
    UPDATE_PAYROLL_ITEM: { item_id: 'PYI-SEED-001', net_amount: 15500, run_totals_update: { payroll_run_id: 'PAY-SEED-001', total_net: 15500 } },
    APPROVE_PAYROLL: { payroll_run_id: 'PAY-SEED-001', status: 'APPROVED' },
    RECORD_WORKFORCE_PAYMENT: {
      payment: { payment_date: '2026-11-10', payment_type: 'SALARY', recipient_id: 'USR-EMP-001', reference_id: 'PYI-SEED-001', amount: 15500, payment_method: 'BANK' },
      receipt: { payment_date: '2026-11-10', recipient_id: 'USR-EMP-001', amount: 15500 }
    },
    DISBURSE_APPROVED_ADVANCE: { advance_id: 'ADV-SEED-APP', payment_method: 'CASH', payment_reference: 'ADV-PAY-1' },
    CREATE_SALARY_INCENTIVE: { user_id: 'USR-SALES-001', amount: 1200, approval_status: 'PENDING' },
    APPROVE_SALARY_INCENTIVE: { record_id: 'SINC-SEED-001', approval_status: 'APPROVED' },
    PAY_SALARY_INCENTIVE: { record_id: 'SINC-SEED-001', paid_datetime: '2026-11-10T15:00:00Z', payment_reference: 'INC-PAY-1' }
  };
}

// ============================================================================
// MAIN TEST EXECUTION
// ============================================================================
let passed = 0;
function pass(label) {
  passed += 1;
  console.log(`PASS [${String(passed).padStart(3, '0')}]: ${label}`);
}

const backendRegistry = loadBackendActionRegistry();
const backendActionNames = Object.keys(backendRegistry).sort();
assert.equal(backendActionNames.length, 128, 'Backend GOVERNED_ACTION_REGISTRY must contain exactly 128 actions');

// Test 1: Exact 128:128 Registry Parity between Python action_registry.py and real Apps Script WebAppBridge.js
{
  const { ctx } = createAppsScriptVm({ initialSheets: buildCompleteWorkbookFixture() });
  const jsActionMap = vm.runInContext('KS_BRIDGE_ACTION_TARGET_TAB_MAP', ctx);
  const jsActionNames = Object.keys(jsActionMap).sort();
  assert.deepEqual(jsActionNames, backendActionNames, 'Apps Script KS_BRIDGE_ACTION_TARGET_TAB_MAP must match Python 128 actions 1:1');

  for (const act of backendActionNames) {
    assert.equal(
      jsActionMap[act],
      backendRegistry[act].target_tab,
      `Action ${act} target_tab mismatch between WebAppBridge.js and action_registry.py`
    );
  }

  const pyIdRequired = backendActionNames.filter(a => backendRegistry[a].requires_allocated_id).sort();
  const jsIdRequired = Object.keys(vm.runInContext('KS_BRIDGE_ID_REQUIRED_ACTIONS', ctx)).sort();
  assert.deepEqual(jsIdRequired, pyIdRequired, 'KS_BRIDGE_ID_REQUIRED_ACTIONS must match all 64 backend requires_allocated_id actions');

  const health = JSON.parse(ctx.doGet({ parameter: {} }).getContent());
  assert.equal(health.ok, true);
  assert.equal(health.domain_handlers_loaded, true);
  assert.equal(health.registered_action_count, 128);
  pass('Exact 128:128 action/tab/ID-required parity between action_registry.py and WebAppBridge.js');
}

// Test 2: All 5 retired legacy actions rejected explicitly (ACTION_RETIRED_USE_CANONICAL, 403)
{
  const { ctx } = createAppsScriptVm({ initialSheets: buildCompleteWorkbookFixture() });
  const retired = [
    ['CREATE_PRODUCTION_ORDER', 'ProductionOrders'],
    ['QUALITY_CHECK_DECISION', 'QualityChecks'],
    ['RECORD_CUSTOMER_PAYMENT', 'Payments'],
    ['RECORD_MATERIAL_CONSUMPTION', 'MaterialConsumption'],
    ['RECORD_PRODUCTION_OUTPUT', 'ProductionOutputs']
  ];
  for (const [act, tab] of retired) {
    const res = invokeDoPost(ctx, {
      action: act,
      target_tab: tab,
      payload: {},
      nonce: `NONCE-RET-${act}`,
      correlation_id: `CORR-RET-${act}`
    });
    assert.equal(res.status, 'REJECTED');
    assert.equal(res.error_code, 'ACTION_RETIRED_USE_CANONICAL');
    assert.equal(res.http_status, 403);
  }
  pass('All 5 retired Apps Script-only legacy actions fail closed with ACTION_RETIRED_USE_CANONICAL (403)');
}

// Test 3: Fail-closed unapproved schema tabs (AssetsMaintenance, ComplianceRecords) -> 409 zero writes
{
  const { ctx, ss } = createAppsScriptVm({ initialSheets: buildCompleteWorkbookFixture() });
  for (const [act, tab] of [['RECORD_ASSET_MAINTENANCE', 'AssetsMaintenance'], ['RECORD_COMPLIANCE_ITEM', 'ComplianceRecords']]) {
    const beforeRows = ss.getSheetByName(tab).getLastRow();
    const res = invokeDoPost(ctx, {
      action: act,
      target_tab: tab,
      payload: { status: 'OPEN' },
      nonce: `NONCE-BLK-${act}`,
      correlation_id: `CORR-BLK-${act}`
    });
    assert.equal(res.status, 'REJECTED');
    assert.equal(res.error_code, 'PENDING_OWNER_MAPPING_BLOCKED');
    assert.equal(res.http_status, 409);
    assert.equal(ss.getSheetByName(tab).getLastRow(), beforeRows, `${tab} must remain untouched`);
  }
  pass('Unapproved schema actions RECORD_ASSET_MAINTENANCE & RECORD_COMPLIANCE_ITEM fail closed (409, zero writes)');
}

// Test 4: Specialized handler missing -> fail closed (NEVER falls through to generic single-row writer)
{
  const { ctx, ss } = createAppsScriptVm({ initialSheets: buildCompleteWorkbookFixture(), includeDomainHandlers: false });
  const salesBefore = ss.getSheetByName('Sales').getLastRow();
  const res = invokeDoPost(ctx, {
    action: 'CREATE_SALE',
    target_tab: 'Sales',
    payload: { customer_id: 'CUST-SEED-001', bill_total: 100 },
    nonce: 'NONCE-NO-DOM-1',
    correlation_id: 'CORR-NO-DOM-1'
  });
  assert.equal(res.status, 'REJECTED');
  assert.equal(res.error_code, 'SPECIALIZED_HANDLER_NOT_LOADED');
  assert.equal(res.http_status, 503);
  assert.match(res.message, /SPECIALIZED_HANDLER_NOT_LOADED/);
  assert.equal(ss.getSheetByName('Sales').getLastRow(), salesBefore, 'Sales must NOT receive silent single-row fallback write');
  pass('Missing BridgeDomainHandlers.js fails closed for specialized actions (no silent single-row fallback)');
}

// Test 5: Execute ALL 125 runnable non-bootstrap governed actions through real signed doPost() + replay + conflict!
{
  const { ctx, ss } = createAppsScriptVm({ initialSheets: buildCompleteWorkbookFixture() });
  const payloads = buildPayloadsForAllActions();
  const excluded = new Set(['BOOTSTRAP_FIRST_OWNER', 'RECORD_ASSET_MAINTENANCE', 'RECORD_COMPLIANCE_ITEM']);
  const runnableActions = backendActionNames.filter(a => !excluded.has(a));
  assert.equal(runnableActions.length, 125, 'Expected exactly 125 runnable non-bootstrap actions');

  // Ensure deterministic order for actions that depend on seed state before modification (e.g., reserve -> release -> consume)
  const orderedFirst = [
    'RESERVE_CREDIT_APPROVAL',
    'RELEASE_CREDIT_APPROVAL',
    'CONSUME_CREDIT_APPROVAL',
    'VERIFY_GIG_WORK_ENTRY',
    'PAY_GIG_WORK_ENTRY',
    'CREATE_QUALITY_CHECK',
    'UPDATE_LOT_STATUS',
    'CREATE_COMPLAINT_OR_RECALL',
    'CLOSE_COMPLAINT',
    'UPDATE_CUSTOM_ROLE',
    'DELETE_CUSTOM_ROLE',
    'CORRECT_WORKER_ATTENDANCE',
    'REMOVE_DUPLICATE_ATTENDANCE'
  ];
  const orderedActions = [
    ...orderedFirst,
    ...runnableActions.filter(a => !orderedFirst.includes(a))
  ];
  assert.equal(orderedActions.length, 125);

  for (const act of orderedActions) {
    const spec = backendRegistry[act];
    const payload = payloads[act];
    assert.ok(payload, `Missing VM test payload for action ${act}`);

    const nonce = `NONCE-ALL128-${act}`;
    const corr = `CORR-ALL128-${act}`;
    const res1 = invokeDoPost(ctx, {
      action: act,
      target_tab: spec.target_tab,
      payload,
      nonce,
      correlation_id: corr
    });

    assert.equal(res1.status, 'CONFIRMED', `Action ${act} failed: ${JSON.stringify(res1)}`);
    assert.equal(res1.action, act);
    assert.equal(res1.target_tab, spec.target_tab);
    assert.equal(res1.nonce, nonce);
    assert.equal(res1.correlation_id, corr);

    if (spec.requires_allocated_id) {
      assert.ok(res1.allocated_id && res1.allocated_id.length > 0, `Action ${act} must return non-empty allocated_id`);
      assert.notEqual(res1.allocated_id, nonce, `Action ${act} must NEVER fall back to nonce as business ID`);
    }

    // Verify child rows written for key multi-table actions
    if (act === 'CREATE_PURCHASE_ORDER') {
      const poItems = ss.getSheetByName('PurchaseOrderItems')._rows.slice(1).filter(r => r[1] === res1.allocated_id);
      assert.equal(poItems.length, 1, 'CREATE_PURCHASE_ORDER must write child PurchaseOrderItems');
    }
    if (act === 'CREATE_SALE') {
      const sItems = ss.getSheetByName('SaleItems')._rows.slice(1).filter(r => r[1] === res1.allocated_id);
      const stkRows = ss.getSheetByName('SalesmanStockLedger')._rows.slice(1).filter(r => r[6] === res1.allocated_id);
      const payRows = ss.getSheetByName('Payments')._rows.slice(1).filter(r => r[1] === res1.allocated_id);
      assert.equal(sItems.length, 1, 'CREATE_SALE must write SaleItems');
      assert.equal(stkRows.length, 1, 'CREATE_SALE must write SalesmanStockLedger');
      assert.equal(payRows.length, 1, 'CREATE_SALE with payment must write Payments');
    }
    if (act === 'POST_JOURNAL_VOUCHER') {
      const jLines = ss.getSheetByName('JournalLines')._rows.slice(1).filter(r => r[3] === res1.allocated_id);
      assert.equal(jLines.length, 2, 'POST_JOURNAL_VOUCHER must write JournalLines');
    }
    if (act === 'DELETE_CUSTOM_ROLE') {
      const remaining = ss.getSheetByName('CustomRoles')._rows.slice(1).filter(r => r[0] === 'ROLE-SEED-001');
      assert.equal(remaining.length, 0, 'DELETE_CUSTOM_ROLE must delete target row');
    }
    if (act === 'REMOVE_DUPLICATE_ATTENDANCE') {
      const remaining = ss.getSheetByName('WorkerAttendance')._rows.slice(1).filter(r => r[0] === 'ATT-SEED-DUP');
      assert.equal(remaining.length, 0, 'REMOVE_DUPLICATE_ATTENDANCE must delete duplicate row');
    }
    if (act === 'CREATE_USER') {
      const authRows = ss.getSheetByName('AuthUsers')._rows.slice(1).filter(r => r[0] === res1.allocated_id);
      assert.equal(authRows.length, 1, 'CREATE_USER must write matching AuthUsers row');
    }

    // Verify exact idempotent replay produces idempotent_replay=true and zero duplicate rows
    const tabRowsBeforeReplay = ss.getSheetByName(spec.target_tab).getLastRow();
    const res2 = invokeDoPost(ctx, {
      action: act,
      target_tab: spec.target_tab,
      payload,
      nonce,
      correlation_id: `${corr}-REPLAY`
    });
    assert.equal(res2.status, 'CONFIRMED', `Replay of ${act} must confirm`);
    assert.equal(res2.idempotent_replay, true, `Replay of ${act} must flag idempotent_replay=true`);
    assert.equal(res2.allocated_id, res1.allocated_id, `Replay of ${act} must preserve allocated_id`);
    assert.equal(ss.getSheetByName(spec.target_tab).getLastRow(), tabRowsBeforeReplay, `Replay of ${act} must NOT duplicate rows`);

    // Verify mutated-payload replay with same nonce is rejected (409 NONCE_PAYLOAD_HASH_CONFLICT)
    const res3 = invokeDoPost(ctx, {
      action: act,
      target_tab: spec.target_tab,
      payload: Object.assign({}, payload, { _tampered_field: 'MUTATED' }),
      nonce,
      correlation_id: `${corr}-CONFLICT`
    });
    assert.equal(res3.status, 'REJECTED');
    assert.equal(res3.error_code, 'NONCE_PAYLOAD_HASH_CONFLICT');
    assert.equal(res3.http_status, 409);
  }

  pass('ALL 125 runnable non-bootstrap governed actions CONFIRMED + exact idempotent replay + mutated-payload 409 conflict verified (including reordered/extra physical columns)');
}

// Test 6: Security & Domain Invariants (RBAC, Unbalanced JV, Closed Period, Inactive Account, Unapproved Advance, Approval Target Failure, Read-Back Corruption Quarantine, Monotonic IDs)
{
  const hooks = {};
  const { ctx, ss } = createAppsScriptVm({ initialSheets: buildCompleteWorkbookFixture(), hooks });

  // 6a. AUDITOR blocked from all writes
  const audRes = invokeDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { shop_name: 'Blocked Shop' },
    nonce: 'NONCE-SEC-AUD',
    correlation_id: 'CORR-SEC-AUD',
    actor_user_id: 'USR-AUD-001',
    actor_role: 'AUDITOR'
  });
  assert.equal(audRes.status, 'REJECTED');
  assert.equal(audRes.error_code, 'AUDITOR_WRITE_FORBIDDEN');
  assert.equal(audRes.http_status, 403);
  pass('AUDITOR write attempt rejected fail-closed (AUDITOR_WRITE_FORBIDDEN, 403)');

  // 6b. Non-Owner blocked from sensitive governance & financial actions
  const finRes = invokeDoPost(ctx, {
    action: 'POST_JOURNAL_VOUCHER',
    target_tab: 'JournalHeaders',
    payload: { voucher_date: '2026-11-10', lines: [{ account_code: '1110', debit: 10, credit: 0 }, { account_code: '4100', debit: 0, credit: 10 }] },
    nonce: 'NONCE-SEC-FIN',
    correlation_id: 'CORR-SEC-FIN',
    actor_user_id: 'USR-SALES-001',
    actor_role: 'FIELD_SALESMAN'
  });
  assert.equal(finRes.status, 'REJECTED');
  assert.equal(finRes.error_code, 'INSUFFICIENT_ROLE_FOR_ACTION');
  assert.equal(finRes.http_status, 403);
  pass('Non-Owner FIELD_SALESMAN blocked from POST_JOURNAL_VOUCHER (INSUFFICIENT_ROLE_FOR_ACTION, 403)');

  // 6c. Unbalanced journal rejected with zero rows written
  const jhBefore = ss.getSheetByName('JournalHeaders').getLastRow();
  const unbalRes = invokeDoPost(ctx, {
    action: 'POST_JOURNAL_VOUCHER',
    target_tab: 'JournalHeaders',
    payload: {
      voucher_date: '2026-11-10',
      description: 'Unbalanced test',
      lines: [
        { account_code: '1110', debit: 500, credit: 0 },
        { account_code: '4100', debit: 0, credit: 499 }
      ]
    },
    nonce: 'NONCE-INV-UNBAL',
    correlation_id: 'CORR-INV-UNBAL'
  });
  assert.notEqual(unbalRes.status, 'CONFIRMED');
  assert.match(unbalRes.message, /UNBALANCED_JOURNAL/);
  assert.equal(ss.getSheetByName('JournalHeaders').getLastRow(), jhBefore);
  pass('Unbalanced journal voucher rejected fail-closed with zero JournalHeaders rows committed');

  // 6d. Closed accounting period rejected
  const closedRes = invokeDoPost(ctx, {
    action: 'POST_JOURNAL_VOUCHER',
    target_tab: 'JournalHeaders',
    payload: {
      voucher_date: '2026-10-15',
      description: 'Closed period test',
      lines: [
        { account_code: '1110', debit: 100, credit: 0 },
        { account_code: '4100', debit: 0, credit: 100 }
      ]
    },
    nonce: 'NONCE-INV-CLOSED',
    correlation_id: 'CORR-INV-CLOSED'
  });
  assert.notEqual(closedRes.status, 'CONFIRMED');
  assert.match(closedRes.message, /CLOSED_PERIOD_VIOLATION/);
  pass('Journal voucher in closed accounting period rejected fail-closed (CLOSED_PERIOD_VIOLATION)');

  // 6e. Inactive chart-of-accounts code rejected
  const inactRes = invokeDoPost(ctx, {
    action: 'POST_JOURNAL_VOUCHER',
    target_tab: 'JournalHeaders',
    payload: {
      voucher_date: '2026-11-10',
      description: 'Inactive account test',
      lines: [
        { account_code: '9999', debit: 100, credit: 0 },
        { account_code: '4100', debit: 0, credit: 100 }
      ]
    },
    nonce: 'NONCE-INV-INACT',
    correlation_id: 'CORR-INV-INACT'
  });
  assert.notEqual(inactRes.status, 'CONFIRMED');
  assert.match(inactRes.message, /INACTIVE_JOURNAL_ACCOUNT/);
  pass('Journal voucher targeting inactive ChartOfAccounts code rejected fail-closed');

  // 6f. Unapproved employee advance cannot be disbursed
  const advRes = invokeDoPost(ctx, {
    action: 'DISBURSE_APPROVED_ADVANCE',
    target_tab: 'EmployeeAdvances',
    payload: { advance_id: 'ADV-SEED-PEND', payment_method: 'CASH', payment_reference: 'BAD-1' },
    nonce: 'NONCE-INV-ADV',
    correlation_id: 'CORR-INV-ADV'
  });
  assert.notEqual(advRes.status, 'CONFIRMED');
  assert.match(advRes.message, /ADVANCE_NOT_APPROVED/);
  pass('Unapproved employee advance disbursement rejected fail-closed (ADVANCE_NOT_APPROVED)');

  // 6g. APPROVE_AND_EXECUTE_REQUEST must NOT mark EXECUTED when linked target write fails!
  const apprFailRes = invokeDoPost(ctx, {
    action: 'APPROVE_AND_EXECUTE_REQUEST',
    target_tab: 'ApprovalRequests',
    payload: {
      request_id: 'APR-SEED-EXEC',
      status: 'EXECUTED',
      execution: {
        request_type: 'PRODUCTION_BATCH',
        action_payload: { production_id: 'PB-MISSING-999' }
      }
    },
    nonce: 'NONCE-INV-APPR',
    correlation_id: 'CORR-INV-APPR'
  });
  assert.notEqual(apprFailRes.status, 'CONFIRMED');
  const aprRow = ss.getSheetByName('ApprovalRequests')._rows.slice(1).find(r => r[0] === 'APR-SEED-EXEC');
  assert.equal(aprRow[4], 'PENDING', 'ApprovalRequest must remain PENDING if linked execution fails');
  pass('APPROVE_AND_EXECUTE_REQUEST leaves request PENDING when linked target mutation fails');

  // 6h. Post-write read-back corruption -> quarantined as RECOVERY_REQUIRED (409) with ExceptionRegister row & no false CONFIRMED AuditLog
  const auditBefore = ss.getSheetByName('AuditLog').getLastRow();
  const excBefore = ss.getSheetByName('ExceptionRegister').getLastRow();
  hooks.corruptReadbackOnce = { tab: 'Customers', fired: false };
  const corruptRes = invokeDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { shop_name: 'Corrupt Readback Shop', phone: '9000000099' },
    nonce: 'NONCE-INV-CORRUPT',
    correlation_id: 'CORR-INV-CORRUPT'
  });
  assert.equal(corruptRes.status, 'RECOVERY_REQUIRED');
  assert.equal(corruptRes.http_status, 409);
  assert.match(corruptRes.message, /READBACK_VERIFICATION_FAILED/);
  assert.equal(ss.getSheetByName('AuditLog').getLastRow(), auditBefore, 'Corrupted read-back must NOT emit CONFIRMED AuditLog');
  assert.equal(ss.getSheetByName('ExceptionRegister').getLastRow(), excBefore + 1, 'Corrupted read-back must record ExceptionRegister quarantine row');
  pass('Post-write read-back corruption quarantined as RECOVERY_REQUIRED (409) with ExceptionRegister row and zero false CONFIRMED audit');

  // 6i. Sequential monotonic ID uniqueness across repeated allocations
  const c1 = invokeDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { shop_name: 'Monotonic Shop A' },
    nonce: 'NONCE-MONO-1',
    correlation_id: 'CORR-MONO-1'
  });
  const c2 = invokeDoPost(ctx, {
    action: 'CREATE_CUSTOMER',
    target_tab: 'Customers',
    payload: { shop_name: 'Monotonic Shop B' },
    nonce: 'NONCE-MONO-2',
    correlation_id: 'CORR-MONO-2'
  });
  assert.equal(c1.status, 'CONFIRMED');
  assert.equal(c2.status, 'CONFIRMED');
  assert.notEqual(c1.allocated_id, c2.allocated_id);
  assert.match(c1.allocated_id, /^CUST-\d{8}-\d{5}$/);
  assert.match(c2.allocated_id, /^CUST-\d{8}-\d{5}$/);
  pass(`Sequential monotonic business IDs verified (${c1.allocated_id} -> ${c2.allocated_id})`);
}

console.log(`\nALL ${passed} APPS SCRIPT 128-ACTION PARITY & SECURITY VM CHECKS PASSED (0 FAILED).`);
