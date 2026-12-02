import React from 'react';
import { useStore } from '../context/StoreContext';
import { ViewType } from '../components/Navigation';
import { WorkspaceId, getWorkspaceForRole } from '../utils/workspaces';
import { SummaryCard } from '../components/common/StatCard';
import { QuickAction } from '../components/common/QuickAction';
import { StatusBadge } from '../components/common/StatusBadge';
import {
  TrendingUp,
  Receipt,
  Factory,
  Boxes,
  Users,
  AlertTriangle,
  Clock,
  ArrowRight,
  ShieldAlert,
  CheckCircle2,
  Calendar,
  Wallet,
  Smartphone,
  MapPin,
  ShoppingCart,
  UserCheck,
  Package,
  Scale,
  FileText,
  Truck,
  ShieldCheck,
  Coins,
  Lock,
  Plus,
  Briefcase,
  RefreshCw,
} from 'lucide-react';
import type { DashboardMetrics, WorkspaceLoadState } from '../context/StoreContext';

export interface DashboardKpiDisplay {
  todaySalesValue: string;
  todaySalesSubtext: string;
  todaySalesUnavailable: boolean;
  monthlySalesValue: string;
  monthlySalesSubtext: string;
  monthlySalesUnavailable: boolean;
  pendingApprovalsValue: string | number;
  pendingApprovalsSubtext: string;
  pendingApprovalsCount: number;
  pendingApprovalsUnavailable: boolean;
  pendingExpensesValue: string | number;
  pendingExpensesSubtext: string;
  pendingExpensesCount: number;
  pendingExpensesUnavailable: boolean;
  stockSkusValue: string | number;
  stockSkusSubtext: string;
  stockSkusUnavailable: boolean;
  activeProductsValue: string | number;
  activeProductsSubtext: string;
  activeProductsUnavailable: boolean;
  customersValue: string | number;
  customersSubtext: string;
  customersUnavailable: boolean;
  generalLedgerValue: string;
  generalLedgerSubtext: string;
  generalLedgerAlert: boolean;
  generalLedgerAlertColor: 'amber' | 'red';
}

export function computeDashboardKpis(params: {
  workspaceLoadState: WorkspaceLoadState;
  workspaceFailedResources: string[];
  dashboardMetrics: DashboardMetrics | null;
  sales: any[];
  expenses: any[];
  approvalRequests: any[];
  companyStockSummary: any[];
  products: any[];
  customers: any[];
  todayStr: string;
}): DashboardKpiDisplay {
  const {
    workspaceLoadState,
    workspaceFailedResources,
    dashboardMetrics,
    sales,
    expenses,
    approvalRequests,
    companyStockSummary,
    products,
    customers,
    todayStr,
  } = params;
  const currentMonthStr = todayStr.slice(0, 7);
  const failedSet = new Set(workspaceFailedResources || []);
  const totalFailed = workspaceLoadState === 'failed' || failedSet.has('*');
  const isInitialLoading =
    (workspaceLoadState === 'idle' || workspaceLoadState === 'loading') && !dashboardMetrics;

  const resourceUnavailable = (res: string) => totalFailed || failedSet.has(res);
  const dashboardUnavailable = resourceUnavailable('dashboard');

  const safeSales = Array.isArray(sales) ? sales : [];
  const safeExpenses = Array.isArray(expenses) ? expenses : [];
  const safeApprovals = Array.isArray(approvalRequests) ? approvalRequests : [];
  const safeStockItems = Array.isArray(companyStockSummary) ? companyStockSummary : [];
  const safeProducts = Array.isArray(products) ? products : [];
  const safeCustomers = Array.isArray(customers) ? customers : [];

  const validSales = safeSales.filter(
    (s) =>
      String(s?.txn_status || 'COMPLETE').toUpperCase() !== 'INCOMPLETE' &&
      String(s?.bill_status || 'ISSUED').toUpperCase() !== 'CANCELLED'
  );
  const todaySalesList = validSales.filter((s) => String(s?.sale_datetime || '').slice(0, 10) === todayStr);
  const monthSalesList = validSales.filter((s) => String(s?.sale_datetime || '').slice(0, 7) === currentMonthStr);

  const salesAndDashboardUnavailable = dashboardUnavailable && resourceUnavailable('sales');

  // Today's Sales — prefer authoritative backend dashboardMetrics.today_sales
  const todayBillsCount =
    typeof dashboardMetrics?.total_bills_today === 'number'
      ? dashboardMetrics.total_bills_today
      : todaySalesList.length;
  const todayRevenue =
    typeof dashboardMetrics?.today_sales === 'number'
      ? Number(dashboardMetrics.today_sales)
      : todaySalesList.reduce((sum, s) => sum + (Number(s?.bill_total) || 0), 0);

  // Monthly Sales — prefer authoritative backend dashboardMetrics.monthly_sales consistently
  const monthBillsCount =
    typeof dashboardMetrics?.total_bills_month === 'number'
      ? dashboardMetrics.total_bills_month
      : monthSalesList.length;
  const monthRevenue =
    typeof dashboardMetrics?.monthly_sales === 'number'
      ? Number(dashboardMetrics.monthly_sales)
      : monthSalesList.reduce((sum, s) => sum + (Number(s?.bill_total) || 0), 0);

  // Pending approvals
  const approvalsUnavailable = resourceUnavailable('approval_requests') && dashboardUnavailable;
  const pendingApprovalReqs = safeApprovals.filter(
    (r) => String(r?.status || '').toUpperCase() === 'PENDING'
  ).length;
  const pendingApprovalsCount =
    pendingApprovalReqs + Number(dashboardMetrics?.pending_production_approvals || 0);

  // Pending expenses — prefer authoritative backend dashboardMetrics.pending_expenses when available
  const expensesUnavailable = resourceUnavailable('expenses') && dashboardUnavailable;
  const pendingExpenseRows = safeExpenses.filter((e) =>
    ['PENDING', 'PENDING_APPROVAL', 'SUBMITTED'].includes(String(e?.approval_status || '').toUpperCase())
  ).length;
  const pendingExpensesCount =
    typeof dashboardMetrics?.pending_expenses === 'number'
      ? Number(dashboardMetrics.pending_expenses)
      : pendingExpenseRows;

  const stockUnavailable = resourceUnavailable('stock');
  const productsUnavailable = resourceUnavailable('products');
  const customersUnavailable = resourceUnavailable('customers');

  const formatMoney = (n: number) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
  const unavailableLabel = isInitialLoading ? 'Loading…' : 'Unavailable';
  const unavailableSub = isInitialLoading ? 'Syncing with Google Sheets…' : 'Data unavailable — retry sync';

  // Authoritative General Ledger status (never hardcoded)
  let generalLedgerValue = unavailableLabel;
  let generalLedgerSubtext = unavailableSub;
  let generalLedgerAlert = totalFailed || dashboardUnavailable;
  let generalLedgerAlertColor: 'amber' | 'red' = totalFailed ? 'red' : 'amber';

  if (!isInitialLoading && !dashboardUnavailable && dashboardMetrics) {
    const glStatus = String(dashboardMetrics.general_ledger_status || 'UNAVAILABLE').toUpperCase();
    const glCount = Number(dashboardMetrics.general_ledger_entries_count || 0);
    const glDiff = Number(dashboardMetrics.general_ledger_difference || 0);
    if (glStatus === 'BALANCED') {
      generalLedgerValue = 'Balanced';
      generalLedgerSubtext = `${glCount} posted journal ${glCount === 1 ? 'entry' : 'entries'} verified`;
      generalLedgerAlert = false;
    } else if (glStatus === 'NO_ENTRIES') {
      generalLedgerValue = 'No Entries';
      generalLedgerSubtext = 'No posted journal vouchers yet';
      generalLedgerAlert = false;
    } else if (glStatus === 'OUT_OF_BALANCE') {
      generalLedgerValue = 'Out of Balance';
      generalLedgerSubtext = `Variance ₹${glDiff.toLocaleString('en-IN', { maximumFractionDigits: 2 })} — review required`;
      generalLedgerAlert = true;
      generalLedgerAlertColor = 'red';
    } else {
      generalLedgerValue = 'Unavailable';
      generalLedgerSubtext = 'Trial balance status unavailable';
      generalLedgerAlert = true;
      generalLedgerAlertColor = 'amber';
    }
  }

  return {
    todaySalesValue: isInitialLoading || salesAndDashboardUnavailable ? '—' : formatMoney(todayRevenue),
    todaySalesSubtext:
      isInitialLoading || salesAndDashboardUnavailable
        ? unavailableSub
        : `${todayBillsCount} bills generated today`,
    todaySalesUnavailable: salesAndDashboardUnavailable,

    monthlySalesValue: isInitialLoading || salesAndDashboardUnavailable ? '—' : formatMoney(monthRevenue),
    monthlySalesSubtext:
      isInitialLoading || salesAndDashboardUnavailable
        ? unavailableSub
        : `${monthBillsCount} total orders this month`,
    monthlySalesUnavailable: salesAndDashboardUnavailable,

    pendingApprovalsValue: isInitialLoading || approvalsUnavailable ? '—' : pendingApprovalsCount,
    pendingApprovalsSubtext:
      isInitialLoading || approvalsUnavailable
        ? unavailableSub
        : 'Production & discrepancy reviews',
    pendingApprovalsCount: isInitialLoading || approvalsUnavailable ? 0 : pendingApprovalsCount,
    pendingApprovalsUnavailable: approvalsUnavailable,

    pendingExpensesValue: isInitialLoading || expensesUnavailable ? '—' : pendingExpensesCount,
    pendingExpensesSubtext:
      isInitialLoading || expensesUnavailable
        ? unavailableSub
        : 'Staff claims awaiting approval',
    pendingExpensesCount: isInitialLoading || expensesUnavailable ? 0 : pendingExpensesCount,
    pendingExpensesUnavailable: expensesUnavailable,

    stockSkusValue: isInitialLoading || stockUnavailable ? '—' : safeStockItems.length,
    stockSkusSubtext:
      isInitialLoading || stockUnavailable ? unavailableSub : 'Warehouse stock items',
    stockSkusUnavailable: stockUnavailable,

    activeProductsValue: isInitialLoading || productsUnavailable ? '—' : safeProducts.length,
    activeProductsSubtext:
      isInitialLoading || productsUnavailable ? unavailableSub : 'Approved master catalog',
    activeProductsUnavailable: productsUnavailable,

    customersValue: isInitialLoading || customersUnavailable ? '—' : safeCustomers.length,
    customersSubtext:
      isInitialLoading || customersUnavailable ? unavailableSub : 'Active retail & wholesale stores',
    customersUnavailable: customersUnavailable,

    generalLedgerValue,
    generalLedgerSubtext,
    generalLedgerAlert,
    generalLedgerAlertColor,
  };
}

interface DashboardViewProps {
  onNavigate: (view: ViewType) => void;
  activeWorkspaceId?: WorkspaceId;
}

export const DashboardView: React.FC<DashboardViewProps> = ({
  onNavigate,
  activeWorkspaceId,
}) => {
  const {
    currentUser,
    sales,
    expenses,
    dailyClosings,
    stockTransactions,
    customers,
    shopVisits,
    dashboardMetrics,
    products,
    companyStockSummary,
    salesmanStockSummary,
    approvalRequests,
    workspaceLoadState,
    workspaceFailedResources,
    syncError,
    isRefreshing,
    retryWorkspaceLoad,
  } = useStore();

  const role = currentUser?.role;
  const workspaceConfig = activeWorkspaceId
    ? { id: activeWorkspaceId }
    : getWorkspaceForRole(role);

  const todayStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());
  const currentMonthStr = todayStr.slice(0, 7);

  const safeSales = Array.isArray(sales) ? sales : [];
  const safeExpenses = Array.isArray(expenses) ? expenses : [];
  const safeClosings = Array.isArray(dailyClosings) ? dailyClosings : [];
  const safeCustomers = Array.isArray(customers) ? customers : [];
  const safeVisits = Array.isArray(shopVisits) ? shopVisits : [];
  const safeProducts = Array.isArray(products) ? products : [];
  const safeStockItems = Array.isArray(companyStockSummary) ? companyStockSummary : [];

  const kpis = computeDashboardKpis({
    workspaceLoadState,
    workspaceFailedResources,
    dashboardMetrics,
    sales: safeSales,
    expenses: safeExpenses,
    approvalRequests: Array.isArray(approvalRequests) ? approvalRequests : [],
    companyStockSummary: safeStockItems,
    products: safeProducts,
    customers: safeCustomers,
    todayStr,
  });

  // Derived numeric helpers for sub-workspace views
  const todaySales = safeSales.filter(
    (s) =>
      String(s?.sale_datetime || '').slice(0, 10) === todayStr &&
      String(s?.txn_status || 'COMPLETE').toUpperCase() !== 'INCOMPLETE' &&
      String(s?.bill_status || 'ISSUED').toUpperCase() !== 'CANCELLED'
  );
  const monthSales = safeSales.filter(
    (s) =>
      String(s?.sale_datetime || '').slice(0, 7) === currentMonthStr &&
      String(s?.txn_status || 'COMPLETE').toUpperCase() !== 'INCOMPLETE' &&
      String(s?.bill_status || 'ISSUED').toUpperCase() !== 'CANCELLED'
  );
  const todayRevenue = Number(
    dashboardMetrics?.today_sales ??
    todaySales.reduce((sum, s) => sum + (Number(s?.bill_total) || 0), 0) ??
    0
  );
  const monthRevenue = Number(
    dashboardMetrics?.monthly_sales ??
    monthSales.reduce((sum, s) => sum + (Number(s?.bill_total) || 0), 0) ??
    0
  );
  const pendingApprovals = kpis.pendingApprovalsCount;
  const pendingExpenses = kpis.pendingExpensesCount;

  // ==========================================================================
  // 1. SALESMAN DASHBOARD (Mobile-first, large tap targets)
  // ==========================================================================
  if (['salesman', 'field_salesman'].includes(workspaceConfig.id)) {
    const todayVisits = safeVisits.filter(
      (v) =>
        String(v?.visit_datetime || '').slice(0, 10) === todayStr &&
        v?.salesman_user_id === currentUser?.user_id
    );
    const myTodaySales = safeSales.filter(
      (s) =>
        String(s?.sale_datetime || '').slice(0, 10) === todayStr &&
        (s?.salesman_user_id === currentUser?.user_id || s?.entered_by_user_id === currentUser?.user_id)
    );
    const mySalesRevenue = myTodaySales.reduce((sum, s) => sum + (Number(s?.bill_total) || 0), 0);

    return (
      <div className="space-y-6 max-w-4xl mx-auto">
        {/* Salesman Welcome Header */}
        <div className="bg-emerald-900 text-white rounded-2xl p-6 sm:p-7 shadow-xs">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <div className="text-[11px] font-bold tracking-wider uppercase text-emerald-300">
                Field Sales Workspace
              </div>
              <h1 className="text-2xl sm:text-3xl font-bold tracking-tight mt-1 text-white m-0">
                Namaste, {currentUser?.full_name || 'Sales Officer'} 👋
              </h1>
              <p className="text-xs sm:text-sm text-emerald-100/90 mt-1.5 mb-0 max-w-lg leading-relaxed">
                Take orders, record customer visits, issue bills, and complete daily cash closing.
              </p>
            </div>
            <div className="shrink-0 bg-emerald-800/80 border border-emerald-700/60 rounded-xl px-4 py-2.5 text-center">
              <div className="text-[10px] text-emerald-300 font-semibold uppercase tracking-wider">Today</div>
              <div className="text-sm font-bold text-white">
                {new Date().toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' })}
              </div>
            </div>
          </div>
        </div>

        {/* Live Daily Progress */}
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 sm:gap-4">
          <SummaryCard
            title="Today's Sales"
            value={`₹${mySalesRevenue.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`}
            subtext={`${myTodaySales.length} bills generated today`}
            icon={<Wallet size={16} />}
          />
          <SummaryCard
            title="Shop Visits"
            value={todayVisits.length}
            subtext="Retail stores logged"
            icon={<MapPin size={16} />}
          />
          <SummaryCard
            title="Orders Taken"
            value={myTodaySales.length}
            subtext="Delivered & billed"
            icon={<ShoppingCart size={16} />}
          />
        </div>

        {/* Primary Field Action Buttons */}
        <div>
          <h2 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-3">
            Quick Actions
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <QuickAction
              title="New Order & Bill"
              description="Record sale, select items, and issue bill receipt"
              icon={<Plus size={20} />}
              primary
              onClick={() => onNavigate('sales')}
            />
            <QuickAction
              title="Add Customer"
              description="Register a new retail shop or wholesaler"
              icon={<Users size={20} />}
              onClick={() => onNavigate('customers')}
            />
            <QuickAction
              title="Record Shop Visit"
              description="Log visit notes and shopkeeper interaction"
              icon={<MapPin size={20} />}
              onClick={() => onNavigate('visits')}
            />
            <QuickAction
              title="My Van Stock"
              description="Check current packets loaded in your delivery vehicle"
              icon={<Boxes size={20} />}
              onClick={() => onNavigate('stock')}
            />
            <QuickAction
              title="Submit Expense"
              description="Claim fuel, travel or meals with instant receipt"
              icon={<Receipt size={20} />}
              onClick={() => onNavigate('expenses')}
            />
            <QuickAction
              title="Daily Cash Closing"
              description="Reconcile cash collections and submit day-end balance"
              icon={<Lock size={20} />}
              onClick={() => onNavigate('closing')}
            />
          </div>
        </div>
      </div>
    );
  }

  // ==========================================================================
  // 2. PA DASHBOARD (Daily Operations & Priorities)
  // ==========================================================================
  if (workspaceConfig.id === 'pa') {
    return (
      <div className="space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200">
          <div>
            <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-700">
              Personal Assistant Workspace
            </div>
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight m-0">
              Daily Operations & Priorities
            </h1>
            <p className="text-xs text-slate-500 mt-1 mb-0">
              Monitor team activities, pending approvals, purchase requests, and daily closings.
            </p>
          </div>
          <div className="text-xs font-medium text-slate-500">
            {new Date().toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}
          </div>
        </div>

        {/* Priority Summary Cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
          <SummaryCard
            title="Pending Approvals"
            value={pendingApprovals}
            subtext="Batches & adjustments awaiting sign-off"
            icon={<CheckCircle2 size={16} />}
            alert={pendingApprovals > 0}
            onClick={() => onNavigate('approvals')}
          />
          <SummaryCard
            title="Expenses to Review"
            value={pendingExpenses}
            subtext="Staff expense claims pending"
            icon={<Receipt size={16} />}
            alert={pendingExpenses > 0}
            onClick={() => onNavigate('expenses')}
          />
          <SummaryCard
            title="Today's Orders"
            value={todaySales.length}
            subtext={`₹${todayRevenue.toLocaleString('en-IN', { maximumFractionDigits: 0 })} billing`}
            icon={<ShoppingCart size={16} />}
            onClick={() => onNavigate('sales')}
          />
          <SummaryCard
            title="Daily Closings"
            value={safeClosings.length}
            subtext="Field cash closings received"
            icon={<Lock size={16} />}
            onClick={() => onNavigate('closing')}
          />
        </div>

        {/* Action Grid */}
        <div>
          <h2 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-3">
            Today's Operational Actions
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <QuickAction
              title="Review Approvals"
              description="Approve production yields and packaging batches"
              icon={<CheckCircle2 size={20} />}
              badge={pendingApprovals > 0 ? pendingApprovals : undefined}
              primary={pendingApprovals > 0}
              onClick={() => onNavigate('approvals')}
            />
            <QuickAction
              title="Purchase Materials"
              description="Receive raw whole dal, flour, spices and packaging pouches"
              icon={<Truck size={20} />}
              onClick={() => onNavigate('purchasing')}
            />
            <QuickAction
              title="Production Batches"
              description="Inspect recipe batches and intermediate bulk papad yields"
              icon={<Factory size={20} />}
              onClick={() => onNavigate('production')}
            />
            <QuickAction
              title="Worker Attendance"
              description="Record daily factory attendance and calculate labour wages"
              icon={<UserCheck size={20} />}
              onClick={() => onNavigate('attendance')}
            />
            <QuickAction
              title="Team & Work Assignments"
              description="Assign tasks to salesmen, PA assistants and freelancers"
              icon={<Briefcase size={20} />}
              onClick={() => onNavigate('workforce')}
            />
            <QuickAction
              title="Reports & Exports"
              description="Download sales summaries, stock registers and CSV exports"
              icon={<FileText size={20} />}
              onClick={() => onNavigate('reports')}
            />
          </div>
        </div>
      </div>
    );
  }

  // ==========================================================================
  // 3. FACTORY WORKSPACE (Production, Packaging, Materials, Quality)
  // ==========================================================================
  if (['factory', 'production', 'packaging', 'quality', 'store', 'labour_supervisor'].includes(workspaceConfig.id)) {
    return (
      <div className="space-y-6 max-w-5xl mx-auto">
        <div className="bg-slate-900 text-white rounded-2xl p-6 sm:p-7 shadow-xs">
          <div className="text-[11px] font-bold tracking-wider uppercase text-emerald-400">
            Factory & Production Floor
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight mt-1 text-white m-0">
            Factory Work & Daily Production
          </h1>
          <p className="text-xs sm:text-sm text-slate-300 mt-1.5 mb-0 max-w-xl leading-relaxed">
            Record raw dal milling, dough mixing, papad rolling batches, packaging runs, and quality tests.
          </p>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 sm:gap-4">
          <SummaryCard
            title="Active Products"
            value={safeProducts.length}
            subtext="Catalog SKUs"
            icon={<Boxes size={16} />}
            onClick={() => onNavigate('products')}
          />
          <SummaryCard
            title="Today's Production"
            value={`${dashboardMetrics?.today_production_kg || 0} kg`}
            subtext="Yield produced today"
            icon={<Factory size={16} />}
            onClick={() => onNavigate('production')}
          />
          <SummaryCard
            title="Finished Packets"
            value={`${dashboardMetrics?.available_finished_packets || 0} pkts`}
            subtext="Available finished stock"
            icon={<Package size={16} />}
            onClick={() => onNavigate('stock')}
          />
          <SummaryCard
            title="Workers Present"
            value={dashboardMetrics?.workers_present_today || 0}
            subtext="Labour checked in today"
            icon={<UserCheck size={16} />}
            onClick={() => onNavigate('attendance')}
          />
        </div>

        <div>
          <h2 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-3">
            Factory Floor Step-by-Step Actions
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <QuickAction
              title="1. Raw Dal Milling"
              description="Convert whole chana/moong grain into fine flour"
              icon={<Truck size={20} />}
              onClick={() => onNavigate('production')}
            />
            <QuickAction
              title="2. Production Batch"
              description="Mix dough with recipe formula and record yield in kg"
              icon={<Factory size={20} />}
              primary
              onClick={() => onNavigate('production')}
            />
            <QuickAction
              title="3. Packaging Entry"
              description="Pack bulk papad into 200g, 500g or 1kg pouches"
              icon={<Package size={20} />}
              onClick={() => onNavigate('packaging')}
            />
            <QuickAction
              title="4. Quality Inspection"
              description="Log moisture, crispness, seal integrity & batch test"
              icon={<ShieldCheck size={20} />}
              onClick={() => onNavigate('quality')}
            />
            <QuickAction
              title="5. Factory Attendance"
              description="Mark worker check-in and daily piece-rate entries"
              icon={<UserCheck size={20} />}
              onClick={() => onNavigate('attendance')}
            />
            <QuickAction
              title="6. Stock Ledger"
              description="Check available warehouse stock and material balances"
              icon={<Boxes size={20} />}
              onClick={() => onNavigate('stock')}
            />
          </div>
        </div>
      </div>
    );
  }

  // ==========================================================================
  // 4. ACCOUNTING WORKSPACE (Finance, Ledger, Payments)
  // ==========================================================================
  if (['accountant', 'accounts'].includes(workspaceConfig.id)) {
    return (
      <div className="space-y-6 max-w-5xl mx-auto">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200">
          <div>
            <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-700">
              Finance & Commercial Accounts
            </div>
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight m-0">
              Accounts & Payments Workspace
            </h1>
            <p className="text-xs text-slate-500 mt-1 mb-0">
              Double-entry general ledger, customer receivables, supplier payables, and trial balance.
            </p>
          </div>
          <button
            onClick={() => onNavigate('accounting')}
            className="px-4 py-2 bg-emerald-800 hover:bg-emerald-900 text-white rounded-lg text-xs font-semibold shadow-xs transition-colors cursor-pointer"
          >
            Open General Ledger
          </button>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
          <SummaryCard
            title="Total Revenue (MTD)"
            value={`₹${monthRevenue.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`}
            subtext={`${monthSales.length} billed orders this month`}
            icon={<TrendingUp size={16} />}
          />
          <SummaryCard
            title="Expenses to Review"
            value={pendingExpenses}
            subtext="Operational expenses pending"
            icon={<Receipt size={16} />}
            alert={pendingExpenses > 0}
            onClick={() => onNavigate('expenses')}
          />
          <SummaryCard
            title="Receivables"
            value="Open Ledger"
            subtext="Review customer credit ledgers"
            icon={<Scale size={16} />}
            onClick={() => onNavigate('accounting')}
          />
          <SummaryCard
            title="Trial Balance"
            value="Verify Live"
            subtext="Run live debit/credit reconciliation"
            icon={<CheckCircle2 size={16} />}
            onClick={() => onNavigate('accounting')}
          />
        </div>

        <div>
          <h2 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-3">
            Accounting Actions
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <QuickAction
              title="Post Journal Voucher"
              description="Create balanced double-entry vouchers with auto-validation"
              icon={<Scale size={20} />}
              primary
              onClick={() => onNavigate('accounting')}
            />
            <QuickAction
              title="Supplier Bills & Payments"
              description="Record vendor invoices, payments, and advance allocations"
              icon={<Truck size={20} />}
              onClick={() => onNavigate('purchasing')}
            />
            <QuickAction
              title="Process Expenses"
              description="Review staff travel, factory fuel and operational expenses"
              icon={<Receipt size={20} />}
              onClick={() => onNavigate('expenses')}
            />
            <QuickAction
              title="Marketplace Settlements"
              description="Reconcile Amazon, Flipkart and channel payouts"
              icon={<ShoppingCart size={20} />}
              onClick={() => onNavigate('channels')}
            />
            <QuickAction
              title="Daily Cash Handover"
              description="Verify daily cash collections submitted by field salesmen"
              icon={<Lock size={20} />}
              onClick={() => onNavigate('closing')}
            />
            <QuickAction
              title="Financial Reports"
              description="Generate Profit & Loss, Trial Balance and Balance Sheet"
              icon={<FileText size={20} />}
              onClick={() => onNavigate('reports')}
            />
          </div>
        </div>
      </div>
    );
  }

  // ==========================================================================
  // 4b. INTERNAL AUDITOR WORKSPACE (Strictly Read-Only Inspection)
  // ==========================================================================
  if (workspaceConfig.id === 'auditor') {
    return (
      <div className="space-y-6 max-w-5xl mx-auto">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200">
          <div>
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-600">
              Internal Audit (Read-Only)
            </div>
            <h1 className="text-2xl font-bold text-slate-900 tracking-tight m-0">
              Compliance, Ledger & Audit Trail
            </h1>
            <p className="text-xs text-slate-500 mt-1 mb-0">
              Read-only inspection across financial reports, stock ledgers, quality lots, CA policies, and audit trails.
            </p>
          </div>
          <button
            onClick={() => onNavigate('audit')}
            className="px-4 py-2 bg-slate-800 hover:bg-slate-900 text-white rounded-lg text-xs font-semibold shadow-xs transition-colors cursor-pointer"
          >
            Open Audit Log
          </button>
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
          <SummaryCard
            title="Today Sales"
            value={`₹${todayRevenue.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`}
            subtext={`${todaySales.length} issued bills today`}
            icon={<TrendingUp size={16} />}
            onClick={() => onNavigate('reports')}
          />
          <SummaryCard
            title="Revenue (MTD)"
            value={`₹${monthRevenue.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`}
            subtext={`${monthSales.length} billed orders`}
            icon={<FileText size={16} />}
            onClick={() => onNavigate('reports')}
          />
          <SummaryCard
            title="Active Products"
            value={safeProducts.filter((p) => p.active).length}
            subtext={`${safeStockItems.length} stock records tracked`}
            icon={<Boxes size={16} />}
            onClick={() => onNavigate('stock')}
          />
          <SummaryCard
            title="Pending Expenses"
            value={pendingExpenses}
            subtext="Awaiting management review"
            icon={<Receipt size={16} />}
            onClick={() => onNavigate('accounting')}
          />
        </div>

        <div>
          <h2 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-3">
            Read-Only Audit Modules
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <QuickAction
              title="Financial & Management Reports"
              description="Inspect Trial Balance, P&L, Stock Status, and Receivables"
              icon={<FileText size={20} />}
              primary
              onClick={() => onNavigate('reports')}
            />
            <QuickAction
              title="General Ledger & Vouchers"
              description="Verify double-entry journals and account balances (read-only)"
              icon={<Scale size={20} />}
              onClick={() => onNavigate('accounting')}
            />
            <QuickAction
              title="System Audit Trail"
              description="Inspect immutable audit events across all ERP operations"
              icon={<ShieldAlert size={20} />}
              onClick={() => onNavigate('audit')}
            />
            <QuickAction
              title="Stock & Discrepancy Ledgers"
              description="Audit company warehouse and salesman stock movements"
              icon={<Boxes size={20} />}
              onClick={() => onNavigate('stock')}
            />
            <QuickAction
              title="Quality & Lot Traceability"
              description="Inspect QC logs, lot holds, customer returns, and recalls"
              icon={<ShieldCheck size={20} />}
              onClick={() => onNavigate('quality')}
            />
            <QuickAction
              title="Control & CA Policies"
              description="Review schema governance, reconciliation status, and open decisions"
              icon={<Lock size={20} />}
              onClick={() => onNavigate('control_policies')}
            />
          </div>
        </div>
      </div>
    );
  }

  // ==========================================================================
  // 5. EMPLOYEE / FREELANCER / MARKETING / HR DASHBOARD (My Work)
  // ==========================================================================
  if (['employee', 'freelancer', 'marketing', 'ecommerce', 'hr'].includes(workspaceConfig.id)) {
    return (
      <div className="space-y-6 max-w-4xl mx-auto">
        <div className="bg-emerald-900 text-white rounded-2xl p-6 sm:p-7 shadow-xs">
          <div className="text-[11px] font-bold tracking-wider uppercase text-emerald-300">
            Personal Workspace
          </div>
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight mt-1 text-white m-0">
            Welcome, {currentUser?.full_name || currentUser?.username} 👋
          </h1>
          <p className="text-xs sm:text-sm text-emerald-100/90 mt-1.5 mb-0 max-w-lg leading-relaxed">
            Check in for today's shift, view assigned tasks, submit project work, and access salary receipts.
          </p>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
          <SummaryCard
            title="Today's Shift"
            value="Active"
            subtext="Check-in & hours tracked"
            icon={<UserCheck size={16} />}
            onClick={() => onNavigate('attendance')}
          />
          <SummaryCard
            title="My Tasks"
            value="View"
            subtext="Deliverables & assignments"
            icon={<Briefcase size={16} />}
            onClick={() => onNavigate('workforce')}
          />
          <SummaryCard
            title="My Receipts"
            value="Available"
            subtext="Payment vouchers & salary"
            icon={<Coins size={16} />}
            onClick={() => onNavigate('workforce')}
          />
        </div>

        <div>
          <h2 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-3">
            Quick Actions
          </h2>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <QuickAction
              title="My Work & Tasks"
              description="View pending tasks, submit completed work, and see review notes"
              icon={<Briefcase size={20} />}
              primary
              onClick={() => onNavigate('workforce')}
            />
            <QuickAction
              title="Mark Attendance"
              description="Record check-in time and check-out notes for today"
              icon={<UserCheck size={20} />}
              onClick={() => onNavigate('attendance')}
            />
          </div>
        </div>
      </div>
    );
  }

  // ==========================================================================
  // 6. OWNER / DEFAULT EXECUTIVE DASHBOARD (Complete Business Overview)
  // ==========================================================================
  return (
    <div className="space-y-6">
      {/* Top Banner / Summary */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-slate-200">
        <div>
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-700">
              Executive Control Center
            </span>
            {currentUser && (
              <span
                data-testid="owner-role-badge"
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-bold uppercase tracking-wider bg-emerald-50 text-emerald-900 border border-emerald-200"
              >
                <ShieldCheck size={11} className="text-emerald-700" />
                {String(currentUser.role || '').toUpperCase() === 'OWNER'
                  ? 'OWNER_ADMIN'
                  : String(currentUser.role || 'OWNER_ADMIN').toUpperCase()}
              </span>
            )}
          </div>
          <h1 className="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight leading-tight m-0 mt-0.5">
            Business Overview
          </h1>
          <p
            data-testid="owner-identity-summary"
            className="text-xs sm:text-sm text-slate-500 mt-1 mb-0 max-w-xl"
          >
            {currentUser
              ? `Signed in as ${currentUser.full_name} (@${currentUser.username || currentUser.user_id}) · Live operational status across sales, manufacturing, inventory, team, and finance.`
              : 'Live operational status across sales, manufacturing, inventory, team, and finance.'}
          </p>
        </div>

        <div className="flex items-center gap-2.5 flex-wrap">
          <button
            type="button"
            onClick={() => onNavigate('sales')}
            className="px-3.5 py-2 bg-emerald-800 hover:bg-emerald-900 text-white rounded-lg text-xs font-bold shadow-xs transition-colors cursor-pointer flex items-center gap-1.5"
          >
            <Plus size={15} />
            <span>New Sale</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('production')}
            className="px-3.5 py-2 bg-white border border-slate-300 hover:bg-slate-50 text-slate-700 rounded-lg text-xs font-semibold shadow-2xs transition-colors cursor-pointer flex items-center gap-1.5"
          >
            <Factory size={15} />
            <span>New Batch</span>
          </button>
        </div>
      </div>

      {(workspaceLoadState === 'failed' || workspaceLoadState === 'partial') && (
        <div
          role="alert"
          data-testid="dashboard-sync-alert"
          className={`rounded-xl border px-4 py-3 flex items-center justify-between gap-3 flex-wrap text-xs ${
            workspaceLoadState === 'failed'
              ? 'bg-red-50 border-red-200 text-red-900'
              : 'bg-amber-50 border-amber-200 text-amber-900'
          }`}
        >
          <div className="flex items-center gap-2">
            <AlertTriangle
              size={16}
              className={workspaceLoadState === 'failed' ? 'text-red-600 shrink-0' : 'text-amber-600 shrink-0'}
            />
            <div>
              <span className="font-bold">
                {workspaceLoadState === 'failed'
                  ? 'Operational dashboard data could not be loaded.'
                  : 'Some workspace data sections failed to sync.'}
              </span>{' '}
              <span>
                {syncError || 'Unavailable cards are shown as "—" instead of zero until sync succeeds.'}
              </span>
            </div>
          </div>
          <button
            type="button"
            disabled={isRefreshing}
            onClick={() => void retryWorkspaceLoad()}
            className="px-3 py-1.5 rounded-lg bg-white border border-current/25 font-semibold flex items-center gap-1.5 hover:bg-white/80 cursor-pointer disabled:opacity-50"
          >
            <RefreshCw size={13} className={isRefreshing ? 'animate-spin' : ''} />
            <span>{isRefreshing ? 'Retrying…' : 'Retry Sync'}</span>
          </button>
        </div>
      )}

      {/* Key Executive Metrics Grid */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <SummaryCard
          title="Today's Sales"
          value={kpis.todaySalesValue}
          subtext={kpis.todaySalesSubtext}
          icon={<Wallet size={16} />}
          alert={kpis.todaySalesUnavailable}
          alertColor="amber"
          onClick={() => onNavigate('sales')}
        />
        <SummaryCard
          title="Monthly Sales (MTD)"
          value={kpis.monthlySalesValue}
          subtext={kpis.monthlySalesSubtext}
          icon={<TrendingUp size={16} />}
          alert={kpis.monthlySalesUnavailable}
          alertColor="amber"
          onClick={() => onNavigate('sales')}
        />
        <SummaryCard
          title="Pending Approvals"
          value={kpis.pendingApprovalsValue}
          subtext={kpis.pendingApprovalsSubtext}
          icon={<CheckCircle2 size={16} />}
          alert={kpis.pendingApprovalsUnavailable || kpis.pendingApprovalsCount > 0}
          alertColor="amber"
          onClick={() => onNavigate('approvals')}
        />
        <SummaryCard
          title="Expenses to Review"
          value={kpis.pendingExpensesValue}
          subtext={kpis.pendingExpensesSubtext}
          icon={<Receipt size={16} />}
          alert={kpis.pendingExpensesUnavailable || kpis.pendingExpensesCount > 0}
          alertColor="amber"
          onClick={() => onNavigate('expenses')}
        />
      </div>

      {/* Second Row: Inventory & Manufacturing Status */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <SummaryCard
          title="Stock SKUs"
          value={kpis.stockSkusValue}
          subtext={kpis.stockSkusSubtext}
          icon={<Boxes size={16} />}
          alert={kpis.stockSkusUnavailable}
          alertColor="amber"
          onClick={() => onNavigate('stock')}
        />
        <SummaryCard
          title="Active Products"
          value={kpis.activeProductsValue}
          subtext={kpis.activeProductsSubtext}
          icon={<Factory size={16} />}
          alert={kpis.activeProductsUnavailable}
          alertColor="amber"
          onClick={() => onNavigate('products')}
        />
        <SummaryCard
          title="Customers"
          value={kpis.customersValue}
          subtext={kpis.customersSubtext}
          icon={<Users size={16} />}
          alert={kpis.customersUnavailable}
          alertColor="amber"
          onClick={() => onNavigate('customers')}
        />
        <SummaryCard
          title="General Ledger"
          value={kpis.generalLedgerValue}
          subtext={kpis.generalLedgerSubtext}
          icon={<Scale size={16} />}
          alert={kpis.generalLedgerAlert}
          alertColor={kpis.generalLedgerAlertColor}
          onClick={() => onNavigate('accounting')}
        />
      </div>

      {/* Primary Management Workflows */}
      <div>
        <h2 className="text-xs font-bold text-slate-500 uppercase tracking-wider mb-3">
          Core Workflows & Quick Actions
        </h2>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          <QuickAction
            title="Sales & Billing"
            description="Create instant customer invoice, apply wholesale discounts, and collect payment"
            icon={<ShoppingCart size={20} />}
            primary
            onClick={() => onNavigate('sales')}
          />
          <QuickAction
            title="Production & Recipes"
            description="Execute dal milling, bulk dough formulation batches, and check material yields"
            icon={<Factory size={20} />}
            onClick={() => onNavigate('production')}
          />
          <QuickAction
            title="Packaging & Stock"
            description="Package bulk papad into consumer SKUs and verify inventory ledgers"
            icon={<Package size={20} />}
            onClick={() => onNavigate('packaging')}
          />
          <QuickAction
            title="Approvals & Quality"
            description="Inspect pending batch variances, packaging discrepancies, and quality tests"
            icon={<CheckCircle2 size={20} />}
            badge={pendingApprovals > 0 ? pendingApprovals : undefined}
            onClick={() => onNavigate('approvals')}
          />
          <QuickAction
            title="Workforce & Payroll"
            description="Manage staff tasks, attendance muster, monthly salary runs, and payouts"
            icon={<Briefcase size={20} />}
            onClick={() => onNavigate('workforce')}
          />
          <QuickAction
            title="General Ledger & Accounts"
            description="View real-time trial balance, journal entries, cash and bank reconciliation"
            icon={<Scale size={20} />}
            onClick={() => onNavigate('accounting')}
          />
        </div>
      </div>
    </div>
  );
};
