import React, { useState, useEffect } from 'react';
import { useStore } from '../context/StoreContext';
import { apiFetch } from '../services/api';
import { EmployeeViewType } from './types';
import { EmployeeHeader } from './components/EmployeeHeader';
import { EmployeeSidebar } from './components/EmployeeSidebar';
import { EmployeeOverviewView } from './views/EmployeeOverviewView';
import { MyTasksView } from './views/MyTasksView';
import { MyAttendanceView } from './views/MyAttendanceView';
import { MySalaryView } from './views/MySalaryView';
import { MyProjectsView } from './views/MyProjectsView';
import { MyProfileView } from './views/MyProfileView';
import { WifiOff } from 'lucide-react';

interface EmployeePortalProps {
  onExitPreview?: () => void;
  isOwnerPreviewing?: boolean;
}

export const EmployeePortal: React.FC<EmployeePortalProps> = ({
  onExitPreview,
  isOwnerPreviewing = false,
}) => {
  const { isBrowserOffline, isCachedDataPotentiallyStale, lastWorkspaceSyncedAt } = useStore();
  const [currentView, setCurrentView] = useState<EmployeeViewType>('overview');
  const [isOpenMobile, setIsOpenMobile] = useState(false);
  const [pendingTasksCount, setPendingTasksCount] = useState(0);

  useEffect(() => {
    const fetchPendingCount = async () => {
      try {
        const res = await apiFetch('/api/workforce/my-tasks');
        if (res.ok) {
          const tasks = await res.json();
          const count = (tasks || []).filter(
            (t: any) => t.status === 'PENDING' || t.status === 'IN_PROGRESS'
          ).length;
          setPendingTasksCount(count);
        }
      } catch (err) {
        // silent
      }
    };
    fetchPendingCount();
  }, [currentView]);

  const renderView = () => {
    switch (currentView) {
      case 'overview':
        return <EmployeeOverviewView onNavigate={(v) => setCurrentView(v)} />;
      case 'tasks':
        return <MyTasksView />;
      case 'attendance':
        return <MyAttendanceView />;
      case 'salary':
        return <MySalaryView />;
      case 'projects':
        return <MyProjectsView />;
      case 'profile':
        return <MyProfileView />;
      default:
        return <EmployeeOverviewView onNavigate={(v) => setCurrentView(v)} />;
    }
  };

  return (
    <div className="min-h-screen bg-slate-50 flex flex-col antialiased text-slate-800">
      <EmployeeHeader
        onToggleMobileNav={() => setIsOpenMobile((prev) => !prev)}
        onExitPreview={onExitPreview}
        isOwnerPreviewing={isOwnerPreviewing}
      />

      {(isBrowserOffline || isCachedDataPotentiallyStale) && (
        <div
          role="status"
          data-testid="employee-stale-cache-banner"
          className="bg-slate-800 text-slate-100 px-4 py-2 flex items-center gap-2 text-xs border-b border-slate-700"
        >
          <WifiOff size={14} className="text-amber-300 shrink-0" />
          <span>
            <strong>
              {isBrowserOffline ? 'Offline — Cached Data May Be Stale:' : 'Storage Interrupted — Data May Be Stale:'}
            </strong>{' '}
            {lastWorkspaceSyncedAt
              ? `Last sync ${new Date(lastWorkspaceSyncedAt).toLocaleTimeString()}. `
              : ''}
            Read-only records remain visible; write submissions are locked until live storage reconnects.
          </span>
        </div>
      )}

      <div className="flex-1 flex w-full">
        <EmployeeSidebar
          currentView={currentView}
          onSelectView={setCurrentView}
          isOpenMobile={isOpenMobile}
          onCloseMobile={() => setIsOpenMobile(false)}
          pendingTasksCount={pendingTasksCount}
        />

        <main className="flex-1 min-w-0 pb-12 overflow-y-auto">
          {renderView()}
        </main>
      </div>
    </div>
  );
};
