/**
 * Kawad Swad ERP — Mission 25 Frontend Workspace Hydration, Dashboard KPI & Write-Lock Regression Tests.
 *
 * Verifies:
 *  1. createWorkspaceHydrator handles legitimate empty DB and populated DB cleanly.
 *  2. Complete workspace failure transitions to state='failed' with visible syncError & failedResources=['*'].
 *  3. Partial workspace failure transitions to state='partial' and preserves failed resources list.
 *  4. Single-flight deduplication ensures concurrent load/retry calls issue exactly one request.
 *  5. Post-initialization readiness recovery triggers exactly ONE guarded reload upon disconnected -> connected,
 *     zero extra reloads on repeated connected ticks, and clean reset() on logout.
 *  6. computeDashboardKpis distinguishes legitimate empty DB (₹0 / No Entries) from loading & unavailable (— / Unavailable).
 *  7. computeDashboardKpis aligns Monthly Sales with authoritative dashboardMetrics.monthly_sales & total_bills_month,
 *     and renders Balanced / Out of Balance / Unavailable truthfully without hardcoded "100% Balanced".
 *  8. All 8 Phase 4 views enforce persistentWritesEnabled & isGoogleSheetsConnected write locks with StorageWriteLockNotice,
 *     and ApprovalsView has no misleading "IN-MEMORY FALLBACK" / "In-memory test mode" labels.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createWorkspaceHydrator,
  WorkspacePayload,
  WorkspaceHydrationOutcome,
} from '../src/context/StoreContext.tsx';
import { computeDashboardKpis } from '../src/views/DashboardView.tsx';
import type { DashboardMetrics } from '../src/types/index.ts';

function makeEmptyWorkspacePayload(overrides: Partial<WorkspacePayload> = {}): WorkspacePayload {
  return {
    products: [],
    customers: [],
    sales: [],
    payments: [],
    stock: { company_stock: [], salesman_stock: [] },
    stock_transactions: [],
    expenses: [],
    visits: [],
    closings: [],
    salary: [],
    stock_discrepancies: [],
    users: [],
    audit_logs: [],
    approval_requests: [],
    dashboard: {
      today_sales: 0,
      today_cash: 0,
      pending_expenses: 0,
      low_stock_items: 0,
      active_salesmen: 0,
      total_bills_today: 0,
      total_bills_month: 0,
      monthly_sales: 0,
      general_ledger_status: 'NO_ENTRIES',
      general_ledger_is_balanced: true,
      general_ledger_entries_count: 0,
      general_ledger_difference: 0,
      role: 'OWNER_ADMIN',
    },
    _sync_errors: [],
    _failed_resources: [],
    ...overrides,
  };
}

function makeDashboardMetrics(overrides: Partial<DashboardMetrics> = {}): DashboardMetrics {
  return {
    today_sales: 0,
    today_cash: 0,
    pending_expenses: 0,
    low_stock_items: 0,
    active_salesmen: 0,
    total_bills_today: 0,
    total_bills_month: 0,
    monthly_sales: 0,
    pending_production_approvals: 0,
    general_ledger_status: 'NO_ENTRIES',
    general_ledger_is_balanced: true,
    general_ledger_entries_count: 0,
    general_ledger_difference: 0,
    role: 'OWNER_ADMIN',
    ...overrides,
  };
}

async function runTests() {
  let passed = 0;

  // ---------------------------------------------------------------------------
  // Test 1: Legitimate empty database hydrates as 'loaded' with no syncError
  // ---------------------------------------------------------------------------
  {
    let capturedOutcome: WorkspaceHydrationOutcome | null = null;
    const hydrator = createWorkspaceHydrator({
      fetchWorkspace: async () => makeEmptyWorkspacePayload(),
      onSuccess: (_payload, outcome) => {
        capturedOutcome = outcome;
      },
      onFailure: () => {
        assert.fail('onFailure must not be called for legitimate empty workspace');
      },
    });

    const outcome = await hydrator.load('initial');
    assert.equal(outcome.state, 'loaded');
    assert.deepEqual(outcome.failedResources, []);
    assert.equal(outcome.syncError, null);
    assert.equal(hydrator.getState(), 'loaded');
    assert.equal(capturedOutcome?.state, 'loaded');
    passed++;
  }

  // ---------------------------------------------------------------------------
  // Test 2: Complete failure sets state='failed', visible syncError, failedResources=['*']
  // ---------------------------------------------------------------------------
  {
    let failureCalled = false;
    const hydrator = createWorkspaceHydrator({
      fetchWorkspace: async () => {
        throw new Error('HTTP 503 Storage unavailable');
      },
      onSuccess: () => {
        assert.fail('onSuccess must not be called when fetch throws');
      },
      onFailure: (outcome) => {
        failureCalled = true;
        assert.equal(outcome.state, 'failed');
        assert.deepEqual(outcome.failedResources, ['*']);
        assert.ok(outcome.syncError && outcome.syncError.includes('HTTP 503 Storage unavailable'));
      },
    });

    const outcome = await hydrator.load('initial');
    assert.equal(failureCalled, true);
    assert.equal(outcome.state, 'failed');
    assert.deepEqual(hydrator.getFailedResources(), ['*']);
    passed++;
  }

  // ---------------------------------------------------------------------------
  // Test 3: Partial resource failure sets state='partial' & preserves failed resources
  // ---------------------------------------------------------------------------
  {
    const hydrator = createWorkspaceHydrator({
      fetchWorkspace: async () =>
        makeEmptyWorkspacePayload({
          expenses: null,
          _sync_errors: [{ resource: 'expenses', message: 'Quota exceeded' }],
          _failed_resources: ['expenses'],
        }),
      onSuccess: () => {},
      onFailure: () => {
        assert.fail('Partial failure must invoke onSuccess with partial outcome');
      },
    });

    const outcome = await hydrator.load('initial');
    assert.equal(outcome.state, 'partial');
    assert.deepEqual(outcome.failedResources, ['expenses']);
    assert.ok(outcome.syncError && outcome.syncError.includes('expenses: Quota exceeded'));
    assert.equal(hydrator.getState(), 'partial');
    passed++;
  }

  // ---------------------------------------------------------------------------
  // Test 4: Single-flight deduplication on concurrent retry calls
  // ---------------------------------------------------------------------------
  {
    let fetchCalls = 0;
    let resolveFetch!: (val: WorkspacePayload) => void;
    const hydrator = createWorkspaceHydrator({
      fetchWorkspace: () => {
        fetchCalls++;
        return new Promise<WorkspacePayload>((resolve) => {
          resolveFetch = resolve;
        });
      },
      onSuccess: () => {},
      onFailure: () => {},
    });

    const p1 = hydrator.load('retry');
    const p2 = hydrator.load('retry');
    const p3 = hydrator.load('initial');
    assert.equal(hydrator.isInFlight(), true);
    assert.equal(fetchCalls, 1, 'Concurrent load/retry calls must share a single in-flight fetch');

    resolveFetch(makeEmptyWorkspacePayload());
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.equal(r1.state, 'loaded');
    assert.equal(r2.state, 'loaded');
    assert.equal(r3.state, 'loaded');
    assert.equal(hydrator.isInFlight(), false);
    passed++;
  }

  // ---------------------------------------------------------------------------
  // Test 5: Post-initialization recovery triggers exactly ONE guarded reload + reset()
  // ---------------------------------------------------------------------------
  {
    let fetchCalls = 0;
    let shouldFail = true;
    const hydrator = createWorkspaceHydrator({
      fetchWorkspace: async () => {
        fetchCalls++;
        if (shouldFail) {
          throw new Error('Sheets still initializing');
        }
        return makeEmptyWorkspacePayload();
      },
      onSuccess: () => {},
      onFailure: () => {},
    });

    // Initial load during cold start fails
    const initial = await hydrator.load('initial');
    assert.equal(initial.state, 'failed');
    assert.equal(fetchCalls, 1);

    // Health reports initializing (not connected yet) -> no reload
    const rInit = await hydrator.onReadinessChange({
      authenticated: true,
      sheetsConnected: false,
      storageInitStatus: 'initializing',
    });
    assert.equal(rInit, null);
    assert.equal(fetchCalls, 1);

    // Storage connects -> triggers exactly ONE recovery reload
    shouldFail = false;
    const rRecovered = await hydrator.onReadinessChange({
      authenticated: true,
      sheetsConnected: true,
      storageInitStatus: 'connected',
    });
    assert.ok(rRecovered !== null);
    assert.equal(rRecovered.state, 'loaded');
    assert.equal(fetchCalls, 2);

    // Repeated connected health ticks must trigger ZERO additional reloads
    const rTick2 = await hydrator.onReadinessChange({
      authenticated: true,
      sheetsConnected: true,
      storageInitStatus: 'connected',
    });
    assert.equal(rTick2, null);
    assert.equal(fetchCalls, 2);

    // Reset on logout clears state cleanly
    hydrator.reset();
    assert.equal(hydrator.getState(), 'idle');
    assert.deepEqual(hydrator.getFailedResources(), []);
    passed++;
  }

  // ---------------------------------------------------------------------------
  // Test 6: computeDashboardKpis — legitimate empty DB shows ₹0 & "No Entries"
  // ---------------------------------------------------------------------------
  {
    const kpis = computeDashboardKpis({
      workspaceLoadState: 'loaded',
      workspaceFailedResources: [],
      dashboardMetrics: makeDashboardMetrics(),
      sales: [],
      expenses: [],
      approvalRequests: [],
      companyStockSummary: [],
      products: [],
      customers: [],
      todayStr: '2026-12-02',
    });

    assert.equal(kpis.todaySalesValue, '₹0');
    assert.equal(kpis.todaySalesSubtext, '0 bills generated today');
    assert.equal(kpis.monthlySalesValue, '₹0');
    assert.equal(kpis.monthlySalesSubtext, '0 total orders this month');
    assert.equal(kpis.activeProductsValue, 0);
    assert.equal(kpis.customersValue, 0);
    assert.equal(kpis.stockSkusValue, 0);
    assert.equal(kpis.generalLedgerValue, 'No Entries');
    assert.equal(kpis.generalLedgerAlert, false);
    passed++;
  }

  // ---------------------------------------------------------------------------
  // Test 7: computeDashboardKpis — populated DB aligns Monthly Sales & GL status
  // ---------------------------------------------------------------------------
  {
    const balancedKpis = computeDashboardKpis({
      workspaceLoadState: 'loaded',
      workspaceFailedResources: [],
      dashboardMetrics: makeDashboardMetrics({
        today_sales: 1500,
        total_bills_today: 1,
        monthly_sales: 18450,
        total_bills_month: 7,
        pending_expenses: 2,
        pending_production_approvals: 1,
        general_ledger_status: 'BALANCED',
        general_ledger_is_balanced: true,
        general_ledger_entries_count: 14,
        general_ledger_difference: 0,
      }),
      // Intentionally pass fewer client sales rows to prove authoritative dashboardMetrics wins
      sales: [{ sale_id: 'SAL-1', sale_datetime: '2026-12-02T10:00:00', bill_total: 1500 }],
      expenses: [],
      approvalRequests: [{ request_id: 'APR-1', status: 'PENDING' }],
      companyStockSummary: [{ product_id: 'P1' }, { product_id: 'P2' }],
      products: [{ product_id: 'P1' }],
      customers: [{ customer_id: 'C1' }, { customer_id: 'C2' }, { customer_id: 'C3' }],
      todayStr: '2026-12-02',
    });

    assert.equal(balancedKpis.todaySalesValue, '₹1,500');
    assert.equal(balancedKpis.monthlySalesValue, '₹18,450');
    assert.equal(balancedKpis.monthlySalesSubtext, '7 total orders this month');
    assert.equal(balancedKpis.pendingApprovalsValue, 2);
    assert.equal(balancedKpis.pendingExpensesValue, 2);
    assert.equal(balancedKpis.generalLedgerValue, 'Balanced');
    assert.equal(balancedKpis.generalLedgerSubtext, '14 posted journal entries verified');
    assert.equal(balancedKpis.generalLedgerAlert, false);

    // Out-of-balance ledger surfaces red alert and variance
    const unbalancedKpis = computeDashboardKpis({
      workspaceLoadState: 'loaded',
      workspaceFailedResources: [],
      dashboardMetrics: makeDashboardMetrics({
        general_ledger_status: 'OUT_OF_BALANCE',
        general_ledger_is_balanced: false,
        general_ledger_entries_count: 3,
        general_ledger_difference: 125.5,
      }),
      sales: [],
      expenses: [],
      approvalRequests: [],
      companyStockSummary: [],
      products: [],
      customers: [],
      todayStr: '2026-12-02',
    });
    assert.equal(unbalancedKpis.generalLedgerValue, 'Out of Balance');
    assert.equal(unbalancedKpis.generalLedgerAlert, true);
    assert.equal(unbalancedKpis.generalLedgerAlertColor, 'red');
    assert.ok(unbalancedKpis.generalLedgerSubtext.includes('125.5'));
    passed++;
  }

  // ---------------------------------------------------------------------------
  // Test 8: computeDashboardKpis — loading, partial & complete failure never show fake zeros
  // ---------------------------------------------------------------------------
  {
    const loadingKpis = computeDashboardKpis({
      workspaceLoadState: 'loading',
      workspaceFailedResources: [],
      dashboardMetrics: null,
      sales: [],
      expenses: [],
      approvalRequests: [],
      companyStockSummary: [],
      products: [],
      customers: [],
      todayStr: '2026-12-02',
    });
    assert.equal(loadingKpis.todaySalesValue, '—');
    assert.equal(loadingKpis.monthlySalesValue, '—');
    assert.equal(loadingKpis.generalLedgerValue, 'Loading…');

    const failedKpis = computeDashboardKpis({
      workspaceLoadState: 'failed',
      workspaceFailedResources: ['*'],
      dashboardMetrics: null,
      sales: [],
      expenses: [],
      approvalRequests: [],
      companyStockSummary: [],
      products: [],
      customers: [],
      todayStr: '2026-12-02',
    });
    assert.equal(failedKpis.todaySalesValue, '—');
    assert.equal(failedKpis.monthlySalesValue, '—');
    assert.equal(failedKpis.activeProductsValue, '—');
    assert.equal(failedKpis.customersValue, '—');
    assert.equal(failedKpis.stockSkusValue, '—');
    assert.equal(failedKpis.generalLedgerValue, 'Unavailable');
    assert.equal(failedKpis.generalLedgerAlert, true);
    assert.equal(failedKpis.generalLedgerAlertColor, 'red');

    // Partial failure: only products failed; customers still show exact count
    const partialKpis = computeDashboardKpis({
      workspaceLoadState: 'partial',
      workspaceFailedResources: ['products'],
      dashboardMetrics: makeDashboardMetrics({ general_ledger_status: 'NO_ENTRIES' }),
      sales: [],
      expenses: [],
      approvalRequests: [],
      companyStockSummary: [],
      products: [],
      customers: [{ customer_id: 'C1' }],
      todayStr: '2026-12-02',
    });
    assert.equal(partialKpis.activeProductsValue, '—');
    assert.equal(partialKpis.activeProductsUnavailable, true);
    assert.equal(partialKpis.customersValue, 1);
    assert.equal(partialKpis.customersUnavailable, false);
    passed++;
  }

  // ---------------------------------------------------------------------------
  // Test 9: Static regression check on all 8 Phase 4 views + ApprovalsView wording
  // ---------------------------------------------------------------------------
  {
    const rootDir = process.cwd();
    const lockedViews = [
      'src/views/ClosingView.tsx',
      'src/views/CustomersView.tsx',
      'src/views/ProductsView.tsx',
      'src/views/PurchasingView.tsx',
      'src/views/QualityView.tsx',
      'src/views/StockView.tsx',
      'src/views/UsersView.tsx',
      'src/views/WorkforceView.tsx',
    ];

    for (const relPath of lockedViews) {
      const src = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
      assert.ok(
        src.includes('StorageWriteLockNotice'),
        `${relPath} must render StorageWriteLockNotice`
      );
      assert.ok(
        src.includes('persistentWritesEnabled') && src.includes('isGoogleSheetsConnected'),
        `${relPath} must check persistentWritesEnabled and isGoogleSheetsConnected`
      );
      assert.ok(
        src.includes('isStorageWriteLocked'),
        `${relPath} must derive and enforce isStorageWriteLocked`
      );
    }

    const approvalsSrc = fs.readFileSync(path.join(rootDir, 'src/views/ApprovalsView.tsx'), 'utf8');
    assert.ok(
      !approvalsSrc.includes('IN-MEMORY FALLBACK'),
      'ApprovalsView.tsx must not display "IN-MEMORY FALLBACK"'
    );
    assert.ok(
      !approvalsSrc.includes('In-memory test mode'),
      'ApprovalsView.tsx must not display "In-memory test mode"'
    );
    assert.ok(
      approvalsSrc.includes('storageInitStatus'),
      'ApprovalsView.tsx must read storageInitStatus from useStore()'
    );

    const dashboardSrc = fs.readFileSync(path.join(rootDir, 'src/views/DashboardView.tsx'), 'utf8');
    assert.ok(
      !dashboardSrc.includes('100% Balanced'),
      'DashboardView.tsx must not hardcode "100% Balanced"'
    );
    passed++;
  }

  console.log(`PASS: All ${passed} Mission 25 frontend workspace, dashboard, and write-lock tests passed.`);
}

runTests().catch((err) => {
  console.error('FAIL: Mission 25 frontend tests failed:', err);
  process.exit(1);
});
