import React, { useState, useEffect, useMemo, lazy, Suspense } from 'react';
import { useStore, StoreProvider } from './context/StoreContext';
import { StorageInitStatus } from './services/api';
import { Header } from './components/Header';
import { Navigation, ViewType } from './components/Navigation';
import { LoginModal } from './components/LoginModal';
import { ErrorBoundary } from './components/ErrorBoundary';
import { WorkspaceId, WORKSPACES, getWorkspaceForRole } from './utils/workspaces';
import { AlertTriangle, AlertCircle, RefreshCw, X, ShieldAlert, Clock, WifiOff } from 'lucide-react';

export type StorageBannerMode =
  | 'NONE'
  | 'BACKEND_UNAVAILABLE'
  | 'INITIALIZING_SHEETS'
  | 'STORAGE_LOCKED_DISCONNECTED'
  | 'BRIDGE_PENDING';

export function resolveStorageBannerMode(params: {
  isBackendConnected: boolean;
  isGoogleSheetsConnected: boolean;
  persistentWritesEnabled: boolean;
  storageInitStatus: StorageInitStatus;
  appsScriptBridgeConfigured: boolean;
}): StorageBannerMode {
  if (!params.isBackendConnected) {
    return 'BACKEND_UNAVAILABLE';
  }
  if (!params.isGoogleSheetsConnected) {
    return params.storageInitStatus === 'initializing' || params.storageInitStatus === 'not_started'
      ? 'INITIALIZING_SHEETS'
      : 'STORAGE_LOCKED_DISCONNECTED';
  }
  if (!params.persistentWritesEnabled) {
    return !params.appsScriptBridgeConfigured
      ? 'BRIDGE_PENDING'
      : 'STORAGE_LOCKED_DISCONNECTED';
  }
  return 'NONE';
}

const DashboardView = lazy(() => import('./views/DashboardView').then((m) => ({ default: m.DashboardView })));
const ProductsView = lazy(() => import('./views/ProductsView').then((m) => ({ default: m.ProductsView })));
const CustomersView = lazy(() => import('./views/CustomersView').then((m) => ({ default: m.CustomersView })));
const SalesView = lazy(() => import('./views/SalesView').then((m) => ({ default: m.SalesView })));
const StockView = lazy(() => import('./views/StockView').then((m) => ({ default: m.StockView })));
const ExpensesView = lazy(() => import('./views/ExpensesView').then((m) => ({ default: m.ExpensesView })));
const VisitsView = lazy(() => import('./views/VisitsView').then((m) => ({ default: m.VisitsView })));
const ClosingView = lazy(() => import('./views/ClosingView').then((m) => ({ default: m.ClosingView })));
const SalaryView = lazy(() => import('./views/SalaryView').then((m) => ({ default: m.SalaryView })));
const ReportsView = lazy(() => import('./views/ReportsView').then((m) => ({ default: m.ReportsView })));
const AuditView = lazy(() => import('./views/AuditView').then((m) => ({ default: m.AuditView })));
const UsersView = lazy(() => import('./views/UsersView').then((m) => ({ default: m.UsersView })));
const ProductionView = lazy(() => import('./views/ProductionView').then((m) => ({ default: m.ProductionView })));
const AttendanceView = lazy(() => import('./views/AttendanceView').then((m) => ({ default: m.AttendanceView })));
const ApprovalsView = lazy(() => import('./views/ApprovalsView').then((m) => ({ default: m.ApprovalsView })));
const AccountingView = lazy(() => import('./views/AccountingView').then((m) => ({ default: m.AccountingView })));
const PurchasingView = lazy(() => import('./views/PurchasingView').then((m) => ({ default: m.PurchasingView })));
const QualityView = lazy(() => import('./views/QualityView').then((m) => ({ default: m.QualityView })));
const WorkforceView = lazy(() => import('./views/WorkforceView').then((m) => ({ default: m.WorkforceView })));
const EmployeePortal = lazy(() => import('./employee/EmployeePortal').then((m) => ({ default: m.EmployeePortal })));
const ErpOperationsHubView = lazy(() => import('./views/ErpOperationsHubView').then((m) => ({ default: m.ErpOperationsHubView })));

const ViewLoadingFallback: React.FC = () => (
  <div className="py-16 flex flex-col items-center justify-center text-slate-500 text-xs">
    <div className="w-8 h-8 rounded-full border-2 border-emerald-700 border-t-transparent animate-spin mb-3" />
    <span>Loading module…</span>
  </div>
);

const MainAppContent: React.FC = () => {
  const {
    currentUser,
    syncError,
    workspaceLoadState,
    clearSyncError,
    refreshData,
    retryWorkspaceLoad,
    isLoading,
    isRefreshing,
    isBackendConnected,
    isGoogleSheetsConnected,
    persistentWritesEnabled,
    storageInitStatus,
    appsScriptBridgeConfigured,
    capabilities,
    connectionError,
    reconnectGoogleSheets,
    inactivityWarningSeconds,
    staySignedIn,
    logout,
    isBrowserOffline,
    lastWorkspaceSyncedAt,
    isCachedDataPotentiallyStale,
  } = useStore();

  const [activeWorkspaceOverride, setActiveWorkspaceOverride] = useState<WorkspaceId | null>(null);
  const [isReconnecting, setIsReconnecting] = useState(false);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState(false);
  const [isPreviewingEmployeePortal, setIsPreviewingEmployeePortal] = useState(false);

  // Active workspace calculation
  const role = String(currentUser?.role || '').toUpperCase();
  const isOwner = ['OWNER', 'OWNER_ADMIN', 'ADMIN'].includes(role);

  const activeWorkspace = useMemo(() => {
    if (isOwner && activeWorkspaceOverride && WORKSPACES[activeWorkspaceOverride]) {
      return WORKSPACES[activeWorkspaceOverride];
    }
    return getWorkspaceForRole(currentUser?.role);
  }, [currentUser?.role, isOwner, activeWorkspaceOverride]);

  // View state with strict authorization enforcement
  const [currentView, setCurrentView] = useState<ViewType>(() => {
    if (typeof window !== 'undefined') {
      const saved = sessionStorage.getItem('ks_current_view') as ViewType | null;
      if (saved) return saved;
    }
    return 'dashboard';
  });

  // Ensure currentView is always valid and authorized for the active workspace,
  // and clear any workspace overrides immediately upon logout.
  useEffect(() => {
    if (!currentUser) {
      setActiveWorkspaceOverride(null);
      setIsPreviewingEmployeePortal(false);
      setCurrentView('dashboard');
      return;
    }
    if (activeWorkspace) {
      if (!activeWorkspace.allowedViews.includes(currentView)) {
        setCurrentView(activeWorkspace.defaultView);
        if (typeof window !== 'undefined') {
          sessionStorage.setItem('ks_current_view', activeWorkspace.defaultView);
        }
      }
    }
  }, [currentUser, activeWorkspace, currentView]);

  const handleSelectView = (v: ViewType) => {
    // Only allow selecting views permitted in the active workspace
    if (activeWorkspace.allowedViews.includes(v)) {
      setCurrentView(v);
      setIsMobileNavOpen(false);
      if (typeof window !== 'undefined') {
        sessionStorage.setItem('ks_current_view', v);
      }
    } else {
      setCurrentView(activeWorkspace.defaultView);
    }
  };

  const handleWorkspaceChange = (wId: WorkspaceId) => {
    setActiveWorkspaceOverride(wId);
    const targetWs = WORKSPACES[wId];
    if (targetWs) {
      if (!targetWs.allowedViews.includes(currentView)) {
        handleSelectView(targetWs.defaultView);
      }
    }
  };

  const handleExitWorkspacePreview = () => {
    setActiveWorkspaceOverride(null);
    const ownerWs = WORKSPACES.owner;
    handleSelectView(ownerWs.defaultView);
  };

  // Dedicated Employee Portal for employee-only roles or when explicitly requested
  const isEmployeeOnlyRole = [
    'FREELANCER',
    'SOCIAL_MEDIA_ECOMMERCE_MANAGER',
    'SOCIAL_MEDIA_MANAGER',
    'ECOMMERCE_MANAGER',
  ].includes(role);

  if (isLoading && !currentUser) {
    return (
      <div className="min-h-screen bg-slate-50 flex flex-col">
        <Header />
        <main className="flex-1 flex flex-col items-center justify-center p-6 text-center">
          <div className="w-12 h-12 rounded-2xl bg-emerald-800 text-white flex items-center justify-center font-extrabold text-lg mb-4 shadow-sm animate-pulse">
            KS
          </div>
          <h2 className="text-base font-bold text-slate-900 m-0">Kawad Swad Udhyog</h2>
          <p className="text-xs text-slate-500 mt-1 max-w-xs">
            Restoring session and initializing secure ERP workspace…
          </p>
        </main>
      </div>
    );
  }

  if (!currentUser) {
    return <LoginModal />;
  }

  const formatCountdown = (seconds: number): string => {
    const safe = Math.max(0, Math.floor(seconds));
    const mins = Math.floor(safe / 60);
    const secs = safe % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  };

  const inactivityWarningModal =
    inactivityWarningSeconds !== null ? (
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="inactivity-warning-title"
        data-testid="inactivity-warning-modal"
        className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4"
      >
        <div className="bg-white rounded-2xl border border-amber-300 shadow-2xl max-w-md w-full p-6 space-y-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-amber-100 text-amber-800 flex items-center justify-center shrink-0">
              <Clock size={20} />
            </div>
            <div className="min-w-0">
              <h3
                id="inactivity-warning-title"
                className="text-base font-bold text-slate-900 m-0"
              >
                Session Inactivity Warning
              </h3>
              <p className="text-xs text-slate-600 mt-1 mb-0 leading-relaxed">
                For security, you will be automatically signed out in{' '}
                <strong className="text-amber-800 font-mono">
                  {formatCountdown(inactivityWarningSeconds)}
                </strong>{' '}
                due to inactivity. Select <strong>Stay Signed In</strong> to continue working.
              </p>
            </div>
          </div>
          <div className="flex items-center justify-end gap-2.5 pt-2">
            <button
              type="button"
              onClick={() =>
                void logout({
                  reason: 'You signed out from the inactivity warning prompt.',
                  noticeType: 'info',
                })
              }
              className="px-3.5 py-2 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-50 text-xs font-semibold cursor-pointer"
            >
              Sign Out Now
            </button>
            <button
              type="button"
              data-testid="stay-signed-in-btn"
              onClick={staySignedIn}
              className="px-4 py-2 rounded-lg bg-emerald-800 hover:bg-emerald-900 text-white text-xs font-bold shadow-xs cursor-pointer"
            >
              Stay Signed In
            </button>
          </div>
        </div>
      </div>
    ) : null;

  if ((isEmployeeOnlyRole && !activeWorkspaceOverride) || isPreviewingEmployeePortal) {
    return (
      <>
        {inactivityWarningModal}
        <Suspense fallback={<ViewLoadingFallback />}>
          <EmployeePortal
            isOwnerPreviewing={isPreviewingEmployeePortal}
            onExitPreview={() => setIsPreviewingEmployeePortal(false)}
          />
        </Suspense>
      </>
    );
  }

  const renderView = () => {
    switch (currentView) {
      case 'dashboard':
        return (
          <DashboardView
            onNavigate={(v) => handleSelectView(v)}
            activeWorkspaceId={activeWorkspace.id}
          />
        );
      case 'purchasing':
        return <PurchasingView />;
      case 'production':
        return <ProductionView initialTab="production" />;
      case 'attendance':
        return <AttendanceView />;
      case 'packaging':
        return <ProductionView initialTab="packaging" />;
      case 'quality':
        return <QualityView />;
      case 'stock':
        return <StockView />;
      case 'sales':
        return <SalesView />;
      case 'approvals':
        return <ApprovalsView />;
      case 'customers':
        return <CustomersView onNavigate={(v) => handleSelectView(v)} />;
      case 'products':
        return <ProductsView />;
      case 'expenses':
        return <ExpensesView />;
      case 'visits':
        return <VisitsView />;
      case 'closing':
        return <ClosingView />;
      case 'salary':
        return <SalaryView />;
      case 'workforce':
        return (
          <WorkforceView
            onPreviewEmployeePortal={() => setIsPreviewingEmployeePortal(true)}
          />
        );
      case 'reports':
        return <ReportsView />;
      case 'accounting':
        return <AccountingView />;
      case 'logistics':
        return <ErpOperationsHubView initialModule="logistics" />;
      case 'channels':
        return <ErpOperationsHubView initialModule="channels" />;
      case 'compliance_assets':
        return <ErpOperationsHubView initialModule="compliance_assets" />;
      case 'control_policies':
        return <ErpOperationsHubView initialModule="control_policies" />;
      case 'audit':
        return <AuditView />;
      case 'users':
        return <UsersView />;
      default:
        return (
          <DashboardView
            onNavigate={(v) => handleSelectView(v)}
            activeWorkspaceId={activeWorkspace.id}
          />
        );
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col antialiased">
      {inactivityWarningModal}
      <Header
        currentView={currentView}
        onToggleMobileNav={() => setIsMobileNavOpen((prev) => !prev)}
        onNavigate={handleSelectView}
        activeWorkspaceId={activeWorkspace.id}
        onChangeWorkspace={handleWorkspaceChange}
        isOwnerPreviewing={Boolean(activeWorkspaceOverride)}
        onExitWorkspacePreview={handleExitWorkspacePreview}
      />

      {isCachedDataPotentiallyStale && (
        <div
          role="status"
          data-testid="stale-cache-banner"
          className="bg-slate-800 text-slate-100 px-4 py-2 flex items-center justify-between text-xs flex-wrap gap-2 border-b border-slate-700"
        >
          <div className="flex items-center gap-2">
            <WifiOff size={15} className="text-amber-300 shrink-0" />
            <div>
              <span className="font-bold">
                {isBrowserOffline ? 'Offline Mode — Cached Data May Be Stale:' : 'Storage Interrupted — Showing Last Synced View:'}
              </span>{' '}
              <span>
                Last verified sync:{' '}
                <strong className="font-mono">
                  {lastWorkspaceSyncedAt ? new Date(lastWorkspaceSyncedAt).toLocaleTimeString() : 'Unknown'}
                </strong>
                . Read-only cached records remain visible while your session is valid; all writes remain locked until live storage reconnects.
              </span>
            </div>
          </div>
          {!isBrowserOffline && (
            <button
              type="button"
              disabled={isRefreshing}
              onClick={() => void refreshData()}
              className="flex items-center gap-1.5 px-3 py-1 rounded bg-slate-700 hover:bg-slate-600 font-semibold text-xs transition-colors shrink-0 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw size={12} className={isRefreshing ? 'animate-spin' : ''} />
              <span>{isRefreshing ? 'Revalidating…' : 'Revalidate Now'}</span>
            </button>
          )}
        </div>
      )}

      {/* Critical Status Banners */}
      {(() => {
        const bannerMode = resolveStorageBannerMode({
          isBackendConnected,
          isGoogleSheetsConnected,
          persistentWritesEnabled,
          storageInitStatus,
          appsScriptBridgeConfigured,
        });

        if (bannerMode === 'BACKEND_UNAVAILABLE') {
          return (
            <div className="bg-amber-900 text-amber-50 px-4 py-2.5 flex items-center justify-between text-xs flex-wrap gap-2 border-b border-amber-700">
              <div className="flex items-center gap-2">
                <AlertTriangle size={16} className="text-amber-300 shrink-0" />
                <div>
                  <span className="font-bold">Backend API Unavailable (Fail-Closed Mode):</span> Cannot reach authoritative backend service right now.
                  <span className="text-amber-200 ml-1.5 hidden sm:inline">
                    Operations are locked with zero local mock persistence.
                    {connectionError ? ` (${connectionError})` : ''}
                  </span>
                </div>
              </div>
              <button
                disabled={isRefreshing}
                onClick={() => refreshData()}
                className="flex items-center gap-1.5 px-3 py-1 rounded bg-amber-700 hover:bg-amber-600 font-semibold text-xs transition-colors shrink-0 cursor-pointer disabled:opacity-50"
              >
                <RefreshCw size={13} className={isRefreshing ? 'animate-spin' : ''} />
                <span>{isRefreshing ? 'Connecting…' : 'Retry Connection'}</span>
              </button>
            </div>
          );
        }

        if (bannerMode === 'INITIALIZING_SHEETS') {
          return (
            <div className="bg-amber-800 text-amber-50 px-4 py-2.5 flex items-center justify-between text-xs flex-wrap gap-2 border-b border-amber-700">
              <div className="flex items-center gap-2">
                <RefreshCw size={15} className="text-amber-200 shrink-0 animate-spin" />
                <div>
                  <span className="font-bold">Connecting to Google Sheets storage…</span>
                  <span className="text-amber-200 ml-1.5 hidden sm:inline">
                    Verifying persistent storage readiness. Governed writes remain temporarily locked until confirmed.
                  </span>
                </div>
              </div>
            </div>
          );
        }

        if (bannerMode === 'STORAGE_LOCKED_DISCONNECTED') {
          return (
            <div className="bg-red-900 text-red-50 px-4 py-2.5 flex items-center justify-between text-xs flex-wrap gap-2 border-b border-red-700">
              <div className="flex items-center gap-2">
                <ShieldAlert size={16} className="text-red-300 shrink-0" />
                <div>
                  <span className="font-bold">Persistent Storage Locked:</span> Google Sheets is currently disconnected from the backend.
                  <span className="text-red-200 ml-1.5 hidden sm:inline">
                    New sales, production approvals, and payment writes are paused to prevent silent data loss.
                  </span>
                </div>
              </div>
              {['OWNER', 'OWNER_ADMIN', 'ADMIN', 'PA', 'PERSONAL_ASSISTANT'].includes(role) && (
                <button
                  disabled={isReconnecting}
                  onClick={async () => {
                    setIsReconnecting(true);
                    try {
                      const res = await reconnectGoogleSheets();
                      if (res.success) {
                        await refreshData();
                      }
                    } finally {
                      setIsReconnecting(false);
                    }
                  }}
                  className="flex items-center gap-1.5 px-3 py-1 rounded bg-red-700 hover:bg-red-600 font-semibold text-xs transition-colors shrink-0 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw size={13} className={isReconnecting ? 'animate-spin' : ''} />
                  <span>{isReconnecting ? 'Reconnecting…' : 'Reconnect Sheets'}</span>
                </button>
              )}
            </div>
          );
        }

        if (bannerMode === 'BRIDGE_PENDING' || (isBackendConnected && isGoogleSheetsConnected && capabilities && !appsScriptBridgeConfigured)) {
          return (
            <div className="bg-amber-800 text-amber-50 px-4 py-2 flex items-center justify-between text-xs flex-wrap gap-2 border-b border-amber-700">
              <div className="flex items-center gap-2">
                <ShieldAlert size={15} className="text-amber-300 shrink-0" />
                <div>
                  <span className="font-bold">Persistent Storage Locked — Apps Script Gateway Pending (BLOCKED_PENDING_OWNER_SETUP):</span> Reads from Google Sheets remain active; all governed mutations fail closed until <code className="font-mono">SALES_APPS_SCRIPT_ENABLED</code>, <code className="font-mono">SALES_APPS_SCRIPT_WEBAPP_URL</code> &amp; <code className="font-mono">SALES_APPS_SCRIPT_SHARED_SECRET</code> are configured.
                </div>
              </div>
            </div>
          );
        }

        return null;
      })()}

      {syncError && isBackendConnected && (
        <div
          role="alert"
          data-testid="workspace-sync-banner"
          className={`border-b px-4 py-2 flex items-center justify-between text-xs gap-2 flex-wrap ${
            workspaceLoadState === 'failed'
              ? 'bg-red-50 border-red-200 text-red-900'
              : 'bg-amber-50 border-amber-200 text-amber-800'
          }`}
        >
          <div className="flex items-center gap-2">
            <AlertCircle
              size={15}
              className={workspaceLoadState === 'failed' ? 'text-red-600 shrink-0' : 'text-amber-600 shrink-0'}
            />
            <span>
              <strong>{workspaceLoadState === 'failed' ? 'Workspace Sync Failed:' : 'Sync Warning:'}</strong>{' '}
              {syncError}
            </span>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isRefreshing || workspaceLoadState === 'loading'}
              onClick={() => void retryWorkspaceLoad()}
              className="flex items-center gap-1 px-2.5 py-1 rounded bg-white border border-current/25 text-xs font-semibold hover:bg-white/80 cursor-pointer disabled:opacity-50"
            >
              <RefreshCw size={12} className={isRefreshing || workspaceLoadState === 'loading' ? 'animate-spin' : ''} />
              <span>{isRefreshing || workspaceLoadState === 'loading' ? 'Retrying…' : 'Retry'}</span>
            </button>
            <button
              type="button"
              onClick={clearSyncError}
              aria-label="Dismiss sync notice"
              className="p-1 opacity-75 hover:opacity-100 cursor-pointer"
            >
              <X size={14} />
            </button>
          </div>
        </div>
      )}

      {/* Main ERP Layout: Sidebar on Left, Content Area on Right */}
      <div className="flex-1 flex overflow-hidden">
        <Navigation
          currentView={currentView}
          onSelectView={handleSelectView}
          isOpenMobile={isMobileNavOpen}
          onCloseMobile={() => setIsMobileNavOpen(false)}
          activeWorkspaceId={activeWorkspace.id}
        />
        <main className="flex-1 overflow-y-auto p-4 sm:p-6 lg:p-8 max-w-7xl w-full mx-auto">
          <ErrorBoundary>
            <Suspense fallback={<ViewLoadingFallback />}>
              {renderView()}
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>

      <footer className="bg-white border-t border-slate-200 py-3 px-6 text-center text-xs text-slate-400">
        Kawad Swad Udhyog · Sales & Factory Management ERP · Nimar, Madhya Pradesh
      </footer>
    </div>
  );
};

export const App: React.FC = () => {
  return (
    <ErrorBoundary>
      <StoreProvider>
        <MainAppContent />
      </StoreProvider>
    </ErrorBoundary>
  );
};

export default App;
