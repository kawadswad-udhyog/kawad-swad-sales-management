import React from 'react';
import { ShieldAlert, Loader2 } from 'lucide-react';
import type { StorageInitStatus } from '../../services/api';

interface StorageWriteLockNoticeProps {
  storageInitStatus: StorageInitStatus;
  className?: string;
}

export const StorageWriteLockNotice: React.FC<StorageWriteLockNoticeProps> = ({
  storageInitStatus,
  className = '',
}) => {
  const isInitializing = storageInitStatus === 'initializing';

  return (
    <div
      data-testid="storage-write-lock-notice"
      className={`rounded-xl border px-4 py-3 text-sm flex items-start gap-2.5 ${
        isInitializing
          ? 'bg-amber-50 border-amber-200 text-amber-900'
          : 'bg-rose-50 border-rose-200 text-rose-900'
      } ${className}`}
    >
      {isInitializing ? (
        <Loader2 className="w-4 h-4 mt-0.5 shrink-0 animate-spin text-amber-600" />
      ) : (
        <ShieldAlert className="w-4 h-4 mt-0.5 shrink-0 text-rose-600" />
      )}
      <div>
        <span className="font-semibold">
          {isInitializing
            ? 'Connecting to Google Sheets… '
            : 'Persistent Storage Locked: '}
        </span>
        <span>
          {isInitializing
            ? 'Write actions are temporarily disabled until Google Sheets storage finishes initializing. Read-only views remain accessible.'
            : 'Write actions are disabled because Google Sheets persistent storage is currently disconnected. Read-only views remain accessible.'}
        </span>
      </div>
    </div>
  );
};
