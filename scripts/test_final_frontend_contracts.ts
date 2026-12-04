/**
 * KAWAD SWAD ERP — Final Frontend & Cross-Layer Contract Regression Tests
 *
 * Verifies:
 *  1. StoreContext.tsx never synthesizes payment_id from bill_number.
 *  2. StoreContext.tsx isolates localActivityHints from authoritative server auditLogs.
 *  3. StoreContext.tsx clears stale users and approval_requests when workspace returns [].
 *  4. AuditView.tsx reads only authoritative server auditLogs (never localActivityHints).
 *  5. FastAPI backend structured reconciliation, unapproved opening balance flags, and
 *     CREATE_LEGACY_SALES_ORDER audit action alignment.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const storeSrc = fs.readFileSync(path.join(ROOT, 'src/context/StoreContext.tsx'), 'utf8');
const auditViewSrc = fs.readFileSync(path.join(ROOT, 'src/views/AuditView.tsx'), 'utf8');
const v2RouterSrc = fs.readFileSync(path.join(ROOT, 'backend/app/routers/v2_erp.py'), 'utf8');
const reconSrc = fs.readFileSync(path.join(ROOT, 'backend/app/accounting/reconciliation.py'), 'utf8');
const salesRouterSrc = fs.readFileSync(path.join(ROOT, 'backend/app/routers/sales.py'), 'utf8');

let passed = 0;
function pass(msg: string) {
  passed += 1;
  console.log(`PASS [${passed}]: ${msg}`);
}

// 1. No synthetic payment_id fallback to bill_number
assert.equal(
  storeSrc.includes('res.payment_id || newSale.bill_number'),
  false,
  'StoreContext.tsx must NOT synthesize payment_id from newSale.bill_number'
);
assert.equal(
  storeSrc.includes('const serverPaymentId = String(res.payment_id || \'\').trim();'),
  true,
  'StoreContext.tsx must derive serverPaymentId strictly from res.payment_id'
);
assert.equal(
  storeSrc.includes('if (input.payment_method && serverPaymentId)'),
  true,
  'StoreContext.tsx must only append payment record when serverPaymentId is returned'
);
pass('No synthetic payment_id fallback to bill_number in StoreContext.tsx');

// 2. addAuditLog writes ONLY to localActivityHints and NEVER mutates authoritative auditLogs
const addAuditMatch = storeSrc.match(/const addAuditLog = \([\s\S]*?\n  \};/);
assert.ok(addAuditMatch, 'addAuditLog definition must exist');
assert.equal(
  addAuditMatch[0].includes('setAuditLogs'),
  false,
  'addAuditLog must NEVER write into authoritative auditLogs state'
);
assert.equal(
  addAuditMatch[0].includes('setLocalActivityHints'),
  true,
  'addAuditLog must write only into isolated localActivityHints state'
);
assert.equal(
  storeSrc.includes('setLocalActivityHints([]);'),
  true,
  'clearBusinessState must reset localActivityHints'
);
pass('Local UI activity hints are strictly isolated from authoritative server auditLogs');

// 3. Stale users and approval_requests are cleared when workspace returns empty arrays
assert.equal(
  storeSrc.includes('workspace.users.length > 0'),
  false,
  'Workspace hydration must NOT guard setUsers behind workspace.users.length > 0'
);
assert.equal(
  storeSrc.includes("!failedResources.has('users') && workspace.users !== null && workspace.users !== undefined"),
  true,
  'Workspace hydration must replace users whenever server returns non-null array (including [])'
);
assert.equal(
  storeSrc.includes("!failedResources.has('approval_requests') && workspace.approval_requests !== null && workspace.approval_requests !== undefined"),
  true,
  'Workspace hydration must replace approval_requests whenever server returns non-null array (including [])'
);
pass('Workspace hydration clears stale users and approval_requests on authoritative empty arrays');

// 4. AuditView displays only server-verified authoritative auditLogs
assert.equal(auditViewSrc.includes('localActivityHints'), false, 'AuditView.tsx must not mix localActivityHints into AuditLog table');
assert.equal(auditViewSrc.includes('Authoritative server-verified audit records'), true, 'AuditView.tsx must label records as authoritative server-verified');
pass('AuditView.tsx strictly renders and exports authoritative server AuditLog records');

// 5. Backend structured Owner reconciliation & unapproved opening-balance markers & audit action parity
assert.equal(v2RouterSrc.includes('owner_approval_confirmed'), true, 'reconcile_v2_transaction must require owner_approval_confirmed');
assert.equal(v2RouterSrc.includes('evidence_reference'), true, 'reconcile_v2_transaction must require evidence_reference');
assert.equal(v2RouterSrc.includes('CONFIRMED_IN_SHEET'), true, 'reconcile_v2_transaction must enforce structured disposition');
assert.equal(reconSrc.includes('UNAPPROVED_PROPOSAL_DO_NOT_POST'), true, 'propose_opening_balances must flag UNAPPROVED_PROPOSAL_DO_NOT_POST');
assert.equal(reconSrc.includes('"approved_for_posting": False'), true, 'propose_opening_balances must set approved_for_posting=False');
assert.equal(salesRouterSrc.includes('db.log_audit(user_id, "CREATE_LEGACY_SALES_ORDER"'), true, 'sales.py must log CREATE_LEGACY_SALES_ORDER matching bridge action');
pass('Backend structured reconciliation, unapproved opening-balance guard, and sales audit action verified');

console.log(`\nALL ${passed} FINAL FRONTEND & CROSS-LAYER CONTRACT TESTS PASSED.`);
