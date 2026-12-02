import React, { useState, useEffect } from 'react';
import { useStore } from '../context/StoreContext';
import {
  getAuthToken,
  apiFetch,
  createSubmissionNonce,
  extractUnknownOutcomeInfo,
  isUnknownOutcomeError,
  UNKNOWN_OUTCOME_STANDARD_MSG,
} from '../services/api';
import { resolveCanonical12Role } from '../utils/permissions';
import { UnknownOutcomeBanner } from '../components/common/UnknownOutcomeBanner';
import { StorageWriteLockNotice } from '../components/common/StorageWriteLockNotice';
import {
  useUnknownOutcomeGuard,
  shouldBlockDraftNonceReset,
} from '../utils/unknownOutcomeLock';
import {
  Users,
  UserPlus,
  Briefcase,
  Coins,
  Clock,
  CheckSquare,
  CheckCircle2,
  AlertCircle,
  FileCheck,
  Download,
  Filter,
  Plus,
  Search,
  ExternalLink,
  Shield,
  Eye,
  Calendar,
  CreditCard,
  Building,
  RefreshCw,
  Send,
  X,
} from 'lucide-react';
import { generateSalaryReceiptPdf } from '../utils/generateSalaryReceiptPdf';
import {
  FormLayout,
  FormSection,
  FormField,
  MoneyInput,
  QuantityInput,
  TextInput,
  SelectInput,
  DateInput,
  TextArea,
  FormActions,
  SaveButton,
  CancelButton,
  CalculationPreview,
} from '../components/common/FormComponents';

type WorkforceTab =
  | 'overview'
  | 'employees'
  | 'labour'
  | 'labour_attendance'
  | 'labour_work'
  | 'tasks'
  | 'projects'
  | 'payroll'
  | 'receipts'
  | 'audit';

import { EmployeeRegistrationWizard } from '../components/workforce/EmployeeRegistrationWizard';

interface WorkforceViewProps {
  onPreviewEmployeePortal?: () => void;
}

const UNKNOWN_OUTCOME_MSG = UNKNOWN_OUTCOME_STANDARD_MSG;

async function parseApiFetchJson(
  res: Response
): Promise<{ is504: boolean; isUnknown: boolean; isRecoveryRequired: boolean; data: any }> {
  const rawText = await res.text();
  let data: any = {};
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch {
    data = {};
  }
  const detailObj = data?.detail && typeof data.detail === 'object' ? data.detail : data;
  const txState = String(detailObj?.transaction_state || '').toUpperCase();
  const errCode = String(detailObj?.error_code || '').toUpperCase();
  const statusStr = String(detailObj?.status || '').toUpperCase();
  const is504 = res.status === 504;
  const isRecoveryRequired =
    res.status === 409 &&
    (txState === 'RECOVERY_REQUIRED' ||
      errCode === 'RECOVERY_REQUIRED' ||
      statusStr === 'RECOVERY_REQUIRED');
  const isPendingUnknown =
    res.status === 409 && (statusStr === 'PENDING_UNKNOWN' || txState === 'UNKNOWN');
  return {
    is504,
    isRecoveryRequired,
    isUnknown: is504 || isRecoveryRequired || isPendingUnknown,
    data,
  };
}

export const WorkforceView: React.FC<WorkforceViewProps> = ({ onPreviewEmployeePortal }) => {
  const { currentUser, users, createUser, persistentWritesEnabled, isGoogleSheetsConnected, storageInitStatus } = useStore();
  const isStorageWriteLocked = !persistentWritesEnabled || !isGoogleSheetsConnected;
  const token = getAuthToken();
  const [activeTab, setActiveTab] = useState<WorkforceTab>('overview');
  const [isLoading, setIsLoading] = useState(false);

  // Data states
  const [metrics, setMetrics] = useState<any>(null);
  const [employees, setEmployees] = useState<any[]>([]);
  const [labourList, setLabourList] = useState<any[]>([]);
  const [tasks, setTasks] = useState<any[]>([]);
  const [projects, setProjects] = useState<any[]>([]);
  const [payrollRuns, setPayrollRuns] = useState<any[]>([]);
  const [receipts, setReceipts] = useState<any[]>([]);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);

  // Search & Filter
  const [searchTerm, setSearchTerm] = useState('');

  // Modals
  const [showAddEmployeeModal, setShowAddEmployeeModal] = useState(false);
  const [showAddLabourModal, setShowAddLabourModal] = useState(false);
  const [showAssignTaskModal, setShowAssignTaskModal] = useState(false);
  const [showCreateProjectModal, setShowCreateProjectModal] = useState(false);
  const [showAddMilestoneModal, setShowAddMilestoneModal] = useState(false);
  const [selectedProjectId, setSelectedProjectId] = useState('');
  const [showCalcPayrollModal, setShowCalcPayrollModal] = useState(false);
  const [showDisburseModal, setShowDisburseModal] = useState(false);
  const [selectedDisburseItem, setSelectedDisburseItem] = useState<any>(null);
  const [reviewTaskTarget, setReviewTaskTarget] = useState<any>(null);
  const [reviewMilestoneTarget, setReviewMilestoneTarget] = useState<any>(null);
  const [selectedPayrollRun, setSelectedPayrollRun] = useState<any>(null);
  const [payrollItems, setPayrollItems] = useState<any[]>([]);

  // Feedback notifications
  const [actionSuccess, setActionSuccess] = useState('');
  const [actionError, setActionError] = useState('');

  // Stable idempotency nonces & per-action guards
  const [bulkAttNonce, setBulkAttNonce] = useState('');
  const [workEntryNonce, setWorkEntryNonce] = useState('');
  const [calcPayrollNonce, setCalcPayrollNonce] = useState('');
  const [approvePayrollNonces, setApprovePayrollNonces] = useState<Record<string, string>>({});
  const [approvingRunId, setApprovingRunId] = useState<string | null>(null);
  const [approveRunTargetId, setApproveRunTargetId] = useState<string | null>(null);
  const [disburseNonce, setDisburseNonce] = useState('');

  // TX-FINAL-04 & 51B-1R-F: Persistent UNKNOWN-outcome lock, nonce & payload fingerprint enforcement
  const {
    unknownOutcome,
    isOutcomeLocked,
    setUnknownOutcome,
    clearAfterVerifiedResolution,
    fingerprintMismatchError,
    verifyPayloadMatchesLock,
  } = useUnknownOutcomeGuard('workforce_view');
  const isWriteDisabled = isOutcomeLocked || isStorageWriteLocked;
  const [pendingUnknownAction, setPendingUnknownAction] = useState<
    | { type: 'bulk_att' }
    | { type: 'work_entry' }
    | { type: 'calc_payroll' }
    | { type: 'approve_payroll'; runId: string }
    | { type: 'disburse' }
    | null
  >(null);

  const canonicalRole = resolveCanonical12Role(currentUser?.role);
  const isOwner = canonicalRole === 'OWNER_ADMIN';
  const isAuditor = canonicalRole === 'AUDITOR';

  // Loaders
  const loadMetrics = async () => {
    try {
      const res = await apiFetch('/api/workforce/dashboard-metrics');
      if (res.ok) setMetrics(await res.json());
    } catch (err) {}
  };

  const loadEmployees = async () => {
    try {
      const res = await apiFetch('/api/workforce/employees');
      if (res.ok) setEmployees(await res.json());
    } catch (err) {}
  };

  const loadLabour = async () => {
    try {
      const res = await apiFetch('/api/workforce/labour');
      if (res.ok) setLabourList(await res.json());
    } catch (err) {}
  };

  const loadTasks = async () => {
    try {
      const res = await apiFetch('/api/workforce/tasks');
      if (res.ok) setTasks(await res.json());
    } catch (err) {}
  };

  const loadProjects = async () => {
    try {
      const res = await apiFetch('/api/workforce/projects');
      if (res.ok) setProjects(await res.json());
    } catch (err) {}
  };

  const loadPayroll = async () => {
    try {
      const res = await apiFetch('/api/workforce/payroll');
      if (res.ok) setPayrollRuns(await res.json());
    } catch (err) {}
  };

  const loadReceipts = async () => {
    try {
      const res = await apiFetch('/api/workforce/receipts');
      if (res.ok) setReceipts(await res.json());
    } catch (err) {}
  };

  const loadAuditLogs = async () => {
    try {
      const res = await apiFetch('/api/workforce/audit-logs');
      if (res.ok) setAuditLogs(await res.json());
    } catch (err) {}
  };

  const refreshAll = () => {
    loadMetrics();
    loadEmployees();
    loadLabour();
    loadTasks();
    loadProjects();
    if (isOwner) {
      loadPayroll();
      loadReceipts();
    }
    loadAuditLogs();
  };

  useEffect(() => {
    refreshAll();
  }, [token, isOwner]);

  // Labour Attendance State for Bulk Entry
  const [attDate, setAttDate] = useState(new Date().toISOString().slice(0, 10));
  const [attendanceDraft, setAttendanceDraft] = useState<Record<string, { status: string; hours: number; notes: string }>>({});

  useEffect(() => {
    if (labourList.length > 0) {
      const draft: Record<string, { status: string; hours: number; notes: string }> = {};
      labourList.forEach((l) => {
        draft[l.labour_id] = { status: 'PRESENT', hours: 8, notes: '' };
      });
      setAttendanceDraft(draft);
    }
  }, [labourList]);

  const handleSaveBulkAttendance = async (allowSameNonceRecoveryRetry = false) => {
    if (isStorageWriteLocked) {
      setActionError('Persistent Storage Locked: Google Sheets is currently disconnected or initializing.');
      return;
    }
    if (isAuditor || isLoading) return;
    if (isOutcomeLocked && !allowSameNonceRecoveryRetry) {
      setActionError(UNKNOWN_OUTCOME_MSG);
      return;
    }
    const activeNonce =
      bulkAttNonce ||
      (pendingUnknownAction?.type === 'bulk_att' ? unknownOutcome?.nonce : '') ||
      createSubmissionNonce('WF-ATT');
    if (!bulkAttNonce) setBulkAttNonce(activeNonce);
    setIsLoading(true);
    setActionSuccess('');
    setActionError('');
    const records = Object.entries(attendanceDraft).map(([lid, d]) => ({
      labour_id: lid,
      attendance_date: attDate,
      status: d.status,
      hours_worked: Number(d.hours) || 8,
      overtime_hours: Math.max(0, (Number(d.hours) || 8) - 8),
      notes: d.notes,
    }));
    if (allowSameNonceRecoveryRetry) {
      const fpCheck = verifyPayloadMatchesLock({ attendance_date: attDate, records }, activeNonce);
      if (!fpCheck.ok) {
        setIsLoading(false);
        setActionError(fpCheck.error);
        return;
      }
    }
    try {
      const res = await apiFetch('/api/workforce/labour/attendance/bulk', {
        method: 'POST',
        idempotencyKey: activeNonce,
        body: JSON.stringify({
          attendance_date: attDate,
          records,
        }),
      });
      const { isUnknown, isRecoveryRequired, data } = await parseApiFetchJson(res);
      if (isUnknown) {
        setPendingUnknownAction({ type: 'bulk_att' });
        setUnknownOutcome(
          {
            nonce: activeNonce,
            message: UNKNOWN_OUTCOME_MSG,
            actionLabel: 'Save Daily Labour Attendance',
            recoveryRequired: isRecoveryRequired,
            transactionState: isRecoveryRequired ? 'RECOVERY_REQUIRED' : 'UNKNOWN',
          },
          { attendance_date: attDate, records }
        );
        setActionError(UNKNOWN_OUTCOME_MSG);
        return;
      }
      if (res.ok) {
        setBulkAttNonce('');
        setPendingUnknownAction(null);
        clearAfterVerifiedResolution();
        setActionSuccess(data.message || 'Labour attendance saved successfully!');
        loadMetrics();
      } else {
        setActionError(data.detail || 'Failed to save labour attendance.');
      }
    } catch (err) {
      const unknownInfo = extractUnknownOutcomeInfo(err, activeNonce, 'Save Daily Labour Attendance');
      if (unknownInfo) {
        setPendingUnknownAction({ type: 'bulk_att' });
        setUnknownOutcome(unknownInfo, { attendance_date: attDate, records });
      }
      setActionError(
        isUnknownOutcomeError(err)
          ? UNKNOWN_OUTCOME_MSG
          : 'Network error while saving attendance.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  // Labour Work Entry State
  const [showLogWorkModal, setShowLogWorkModal] = useState(false);
  const [workLabourId, setWorkLabourId] = useState('');
  const [workActivity, setWorkActivity] = useState('');
  const [workUnits, setWorkUnits] = useState('');
  const [workUom, setWorkUom] = useState('KG');
  const [workPieceRate, setWorkPieceRate] = useState('');
  const [workNotes, setWorkNotes] = useState('');

  const executeSaveWorkEntry = async (allowSameNonceRecoveryRetry = false) => {
    if (isStorageWriteLocked) {
      setActionError('Persistent Storage Locked: Google Sheets is currently disconnected or initializing.');
      return;
    }
    if (isAuditor || isLoading) return;
    if (isOutcomeLocked && !allowSameNonceRecoveryRetry) {
      setActionError(UNKNOWN_OUTCOME_MSG);
      return;
    }
    const activeNonce =
      workEntryNonce ||
      (pendingUnknownAction?.type === 'work_entry' ? unknownOutcome?.nonce : '') ||
      createSubmissionNonce('WF-WRK');
    if (!workEntryNonce) setWorkEntryNonce(activeNonce);
    setIsLoading(true);
    setActionSuccess('');
    setActionError('');
    const payload = {
      labour_id: workLabourId,
      entry_date: attDate,
      activity_name: workActivity,
      units_completed: Number(workUnits) || 0,
      unit_of_measure: workUom,
      piece_rate: Number(workPieceRate) || 0,
      notes: workNotes,
    };
    if (allowSameNonceRecoveryRetry) {
      const fpCheck = verifyPayloadMatchesLock(payload, activeNonce);
      if (!fpCheck.ok) {
        setIsLoading(false);
        setActionError(fpCheck.error);
        return;
      }
    }
    try {
      const res = await apiFetch('/api/workforce/labour/work-entries', {
        method: 'POST',
        idempotencyKey: activeNonce,
        body: JSON.stringify(payload),
      });
      const { isUnknown, isRecoveryRequired, data } = await parseApiFetchJson(res);
      if (isUnknown) {
        setPendingUnknownAction({ type: 'work_entry' });
        setUnknownOutcome(
          {
            nonce: activeNonce,
            message: UNKNOWN_OUTCOME_MSG,
            actionLabel: 'Log Labour Work Entry',
            recoveryRequired: isRecoveryRequired,
            transactionState: isRecoveryRequired ? 'RECOVERY_REQUIRED' : 'UNKNOWN',
          },
          payload
        );
        setActionError(UNKNOWN_OUTCOME_MSG);
        return;
      }
      if (res.ok) {
        setWorkEntryNonce('');
        setPendingUnknownAction(null);
        clearAfterVerifiedResolution();
        setActionSuccess(data.message || 'Work entry logged successfully!');
        setShowLogWorkModal(false);
        setWorkActivity('');
        setWorkUnits('');
        setWorkPieceRate('');
      } else {
        setActionError(data.detail || 'Failed to log work entry.');
      }
    } catch (err) {
      const unknownInfo = extractUnknownOutcomeInfo(err, activeNonce, 'Log Labour Work Entry');
      if (unknownInfo) {
        setPendingUnknownAction({ type: 'work_entry' });
        setUnknownOutcome(unknownInfo, payload);
      }
      setActionError(
        isUnknownOutcomeError(err)
          ? UNKNOWN_OUTCOME_MSG
          : 'Network error logging work entry.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  const handleSaveWorkEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    await executeSaveWorkEntry(false);
  };

  // Payroll Calculation State
  const [calcMonth, setCalcMonth] = useState(new Date().toISOString().slice(0, 7));

  const handleCalculatePayroll = async (allowSameNonceRecoveryRetry = false) => {
    if (isStorageWriteLocked) {
      setActionError('Persistent Storage Locked: Google Sheets is currently disconnected or initializing.');
      return;
    }
    if (!isOwner || isAuditor || isLoading) return;
    if (isOutcomeLocked && !allowSameNonceRecoveryRetry) {
      setActionError(UNKNOWN_OUTCOME_MSG);
      return;
    }
    const activeNonce =
      calcPayrollNonce ||
      (pendingUnknownAction?.type === 'calc_payroll' ? unknownOutcome?.nonce : '') ||
      createSubmissionNonce('WF-PAYCALC');
    if (!calcPayrollNonce) setCalcPayrollNonce(activeNonce);
    setIsLoading(true);
    setActionSuccess('');
    setActionError('');
    if (allowSameNonceRecoveryRetry) {
      const fpCheck = verifyPayloadMatchesLock({ month: calcMonth }, activeNonce);
      if (!fpCheck.ok) {
        setIsLoading(false);
        setActionError(fpCheck.error);
        return;
      }
    }
    try {
      const res = await apiFetch('/api/workforce/payroll/calculate', {
        method: 'POST',
        idempotencyKey: activeNonce,
        body: JSON.stringify({
          month: calcMonth,
        }),
      });
      const { isUnknown, isRecoveryRequired, data } = await parseApiFetchJson(res);
      if (isUnknown) {
        setPendingUnknownAction({ type: 'calc_payroll' });
        setUnknownOutcome(
          {
            nonce: activeNonce,
            message: UNKNOWN_OUTCOME_MSG,
            actionLabel: `Calculate Payroll (${calcMonth})`,
            recoveryRequired: isRecoveryRequired,
            transactionState: isRecoveryRequired ? 'RECOVERY_REQUIRED' : 'UNKNOWN',
          },
          { month: calcMonth }
        );
        setActionError(UNKNOWN_OUTCOME_MSG);
        return;
      }
      if (res.ok) {
        setCalcPayrollNonce('');
        setPendingUnknownAction(null);
        clearAfterVerifiedResolution();
        setActionSuccess(data.message || 'Draft payroll calculated!');
        setShowCalcPayrollModal(false);
        loadPayroll();
        setSelectedPayrollRun(data.payroll_run);
        setPayrollItems(data.items || []);
      } else {
        setActionError(data.detail || 'Failed to calculate payroll.');
      }
    } catch (err) {
      const unknownInfo = extractUnknownOutcomeInfo(err, activeNonce, `Calculate Payroll (${calcMonth})`);
      if (unknownInfo) {
        setPendingUnknownAction({ type: 'calc_payroll' });
        setUnknownOutcome(unknownInfo, { month: calcMonth });
      }
      setActionError(
        isUnknownOutcomeError(err)
          ? UNKNOWN_OUTCOME_MSG
          : 'Network error calculating payroll.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  const handleApprovePayroll = async (runId: string, allowSameNonceRecoveryRetry = false) => {
    if (isStorageWriteLocked) {
      setActionError('Persistent Storage Locked: Google Sheets is currently disconnected or initializing.');
      return;
    }
    if (!isOwner || isAuditor || isLoading || approvingRunId) return;
    if (isOutcomeLocked && !allowSameNonceRecoveryRetry) {
      setActionError(UNKNOWN_OUTCOME_MSG);
      return;
    }
    const activeNonce =
      approvePayrollNonces[runId] ||
      (pendingUnknownAction?.type === 'approve_payroll' && pendingUnknownAction.runId === runId
        ? unknownOutcome?.nonce
        : '') ||
      createSubmissionNonce('WF-PAYAPP');
    if (!approvePayrollNonces[runId]) {
      setApprovePayrollNonces((prev) => ({ ...prev, [runId]: activeNonce }));
    }
    setApprovingRunId(runId);
    setIsLoading(true);
    setActionSuccess('');
    setActionError('');
    if (allowSameNonceRecoveryRetry) {
      const fpCheck = verifyPayloadMatchesLock({ runId }, activeNonce);
      if (!fpCheck.ok) {
        setApprovingRunId(null);
        setIsLoading(false);
        setActionError(fpCheck.error);
        return;
      }
    }
    try {
      const res = await apiFetch(`/api/workforce/payroll/${runId}/approve`, {
        method: 'POST',
        idempotencyKey: activeNonce,
      });
      const { isUnknown, isRecoveryRequired, data } = await parseApiFetchJson(res);
      if (isUnknown) {
        setPendingUnknownAction({ type: 'approve_payroll', runId });
        setUnknownOutcome(
          {
            nonce: activeNonce,
            message: UNKNOWN_OUTCOME_MSG,
            actionLabel: `Approve Payroll Run ${runId}`,
            recoveryRequired: isRecoveryRequired,
            transactionState: isRecoveryRequired ? 'RECOVERY_REQUIRED' : 'UNKNOWN',
          },
          { runId }
        );
        setActionError(UNKNOWN_OUTCOME_MSG);
        return;
      }
      if (res.ok) {
        setApprovePayrollNonces((prev) => {
          const next = { ...prev };
          delete next[runId];
          return next;
        });
        setPendingUnknownAction(null);
        clearAfterVerifiedResolution();
        setApproveRunTargetId(null);
        setActionSuccess(data.message || 'Payroll approved successfully!');
        loadPayroll();
      } else {
        setActionError(data.detail || 'Failed to approve payroll.');
      }
    } catch (err) {
      const unknownInfo = extractUnknownOutcomeInfo(err, activeNonce, `Approve Payroll Run ${runId}`);
      if (unknownInfo) {
        setPendingUnknownAction({ type: 'approve_payroll', runId });
        setUnknownOutcome(unknownInfo, { runId });
      }
      setActionError(
        isUnknownOutcomeError(err)
          ? UNKNOWN_OUTCOME_MSG
          : 'Network error approving payroll.'
      );
    } finally {
      setApprovingRunId(null);
      setIsLoading(false);
    }
  };

  const handleOpenRunItems = async (run: any) => {
    setSelectedPayrollRun(run);
    try {
      const res = await apiFetch(`/api/workforce/payroll/${run.payroll_run_id}/items`);
      if (res.ok) {
        setPayrollItems(await res.json());
      }
    } catch (err) {}
  };

  // Disburse Payment Handler
  const [disburseMethod, setDisburseMethod] = useState('BANK_TRANSFER');
  const [disburseRef, setDisburseRef] = useState('');
  const [disburseNotes, setDisburseNotes] = useState('');

  const executeRecordPayment = async (allowSameNonceRecoveryRetry = false) => {
    if (isStorageWriteLocked) {
      setActionError('Persistent Storage Locked: Google Sheets is currently disconnected or initializing.');
      return;
    }
    if (!isOwner || isAuditor || !selectedDisburseItem || isLoading) return;
    if (isOutcomeLocked && !allowSameNonceRecoveryRetry) {
      setActionError(UNKNOWN_OUTCOME_MSG);
      return;
    }
    const activeNonce =
      disburseNonce ||
      (pendingUnknownAction?.type === 'disburse' ? unknownOutcome?.nonce : '') ||
      createSubmissionNonce('WF-PAYDISB');
    if (!disburseNonce) setDisburseNonce(activeNonce);
    setIsLoading(true);
    setActionSuccess('');
    setActionError('');
    const payload = {
      reference_id: selectedDisburseItem.id,
      payment_type: selectedDisburseItem.type,
      recipient_id: selectedDisburseItem.recipient_id,
      recipient_name: selectedDisburseItem.recipient_name,
      amount: selectedDisburseItem.amount,
      payment_method: disburseMethod,
      payment_reference: disburseRef,
      notes: disburseNotes,
    };
    if (allowSameNonceRecoveryRetry) {
      const fpCheck = verifyPayloadMatchesLock(payload, activeNonce);
      if (!fpCheck.ok) {
        setIsLoading(false);
        setActionError(fpCheck.error);
        return;
      }
    }
    try {
      const res = await apiFetch('/api/workforce/payments', {
        method: 'POST',
        idempotencyKey: activeNonce,
        body: JSON.stringify(payload),
      });
      const { isUnknown, isRecoveryRequired, data } = await parseApiFetchJson(res);
      if (isUnknown) {
        setPendingUnknownAction({ type: 'disburse' });
        setUnknownOutcome(
          {
            nonce: activeNonce,
            message: UNKNOWN_OUTCOME_MSG,
            actionLabel: 'Disburse Payroll Payment',
            recoveryRequired: isRecoveryRequired,
            transactionState: isRecoveryRequired ? 'RECOVERY_REQUIRED' : 'UNKNOWN',
          },
          payload
        );
        setActionError(UNKNOWN_OUTCOME_MSG);
        return;
      }
      if (res.ok) {
        setDisburseNonce('');
        setPendingUnknownAction(null);
        clearAfterVerifiedResolution();
        setActionSuccess(data.message || 'Payment recorded and official receipt generated!');
        setShowDisburseModal(false);
        loadReceipts();
        loadPayroll();
        if (selectedPayrollRun) handleOpenRunItems(selectedPayrollRun);
      } else {
        setActionError(data.detail || 'Failed to record payment.');
      }
    } catch (err) {
      const unknownInfo = extractUnknownOutcomeInfo(err, activeNonce, 'Disburse Payroll Payment');
      if (unknownInfo) {
        setPendingUnknownAction({ type: 'disburse' });
        setUnknownOutcome(unknownInfo, payload);
      }
      setActionError(
        isUnknownOutcomeError(err)
          ? UNKNOWN_OUTCOME_MSG
          : 'Network error recording payment.'
      );
    } finally {
      setIsLoading(false);
    }
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    await executeRecordPayment(false);
  };

  const handleRetryUnknownAction = () => {
    if (!pendingUnknownAction) return;
    if (pendingUnknownAction.type === 'bulk_att') {
      handleSaveBulkAttendance(true);
    } else if (pendingUnknownAction.type === 'work_entry') {
      executeSaveWorkEntry(true);
    } else if (pendingUnknownAction.type === 'calc_payroll') {
      handleCalculatePayroll(true);
    } else if (pendingUnknownAction.type === 'approve_payroll') {
      handleApprovePayroll(pendingUnknownAction.runId, true);
    } else if (pendingUnknownAction.type === 'disburse') {
      executeRecordPayment(true);
    }
  };

  const handleVerifiedUnlock = () => {
    setBulkAttNonce('');
    setWorkEntryNonce('');
    setCalcPayrollNonce('');
    setDisburseNonce('');
    setPendingUnknownAction(null);
    setShowCalcPayrollModal(false);
    setShowDisburseModal(false);
    setApproveRunTargetId(null);
    clearAfterVerifiedResolution();
    setActionSuccess('✅ Workforce transaction confirmed in Google Sheets. Controls unlocked safely.');
    refreshAll();
  };

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-6">
      {/* 1. Header Banner */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-xl sm:text-2xl font-black text-slate-900 m-0">
              Workforce, Labour & Payroll
            </h1>
            <span className="bg-emerald-100 text-emerald-800 border border-emerald-200 text-xs font-bold px-2.5 py-0.5 rounded-full">
              ERP Master
            </span>
          </div>
          <p className="text-xs sm:text-sm text-slate-500 mt-1">
            Complete management of Salaried Staff, Factory Labourers, Freelance Specialists & Double-Entry Payroll.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {onPreviewEmployeePortal && (
            <button
              onClick={onPreviewEmployeePortal}
              className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
            >
              <Eye size={15} />
              <span>Preview Staff Portal</span>
            </button>
          )}

          <button
            onClick={refreshAll}
            className="p-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 transition-colors cursor-pointer"
            title="Refresh Workforce Data"
          >
            <RefreshCw size={15} className={isLoading ? 'animate-spin' : ''} />
          </button>
        </div>
      </div>

      {/* Notifications */}
      {isStorageWriteLocked && (
        <StorageWriteLockNotice storageInitStatus={storageInitStatus} />
      )}
      <UnknownOutcomeBanner
        outcome={unknownOutcome}
        fingerprintMismatchError={fingerprintMismatchError}
        onRetry={pendingUnknownAction ? handleRetryUnknownAction : undefined}
        onConfirmedRecorded={handleVerifiedUnlock}
        onDismiss={clearAfterVerifiedResolution}
      />

      {actionSuccess && (
        <div className="p-3.5 rounded-xl bg-emerald-50 text-emerald-800 text-xs border border-emerald-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 size={16} className="text-emerald-600 shrink-0" />
            <span>{actionSuccess}</span>
          </div>
          <button onClick={() => setActionSuccess('')} className="text-emerald-700 hover:text-emerald-900">
            <X size={14} />
          </button>
        </div>
      )}

      {actionError && (
        <div className="p-3.5 rounded-xl bg-red-50 text-red-700 text-xs border border-red-200 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle size={16} className="text-red-600 shrink-0" />
            <span>{actionError}</span>
          </div>
          <button onClick={() => setActionError('')} className="text-red-700 hover:text-red-900">
            <X size={14} />
          </button>
        </div>
      )}

      {/* 2. Sub-Tabs Bar */}
      <div className="border-b border-slate-200 flex items-center gap-1 overflow-x-auto pb-1 text-xs font-semibold">
        {[
          { id: 'overview', label: 'Team Overview', icon: <Users size={15} /> },
          { id: 'employees', label: 'Staff Directory', icon: <Building size={15} /> },
          { id: 'labour', label: 'Labour Register', icon: <Briefcase size={15} /> },
          { id: 'labour_attendance', label: 'Daily Labour Attendance', icon: <Clock size={15} /> },
          { id: 'tasks', label: 'Work Assignments', icon: <CheckSquare size={15} /> },
          { id: 'projects', label: 'Freelancer Projects', icon: <FileCheck size={15} /> },
          ...(isOwner
            ? [
                { id: 'payroll', label: 'Salary & Wages (Owner)', icon: <Coins size={15} /> },
                { id: 'receipts', label: 'Salary Slips (Owner)', icon: <Download size={15} /> },
              ]
            : []),
          { id: 'audit', label: 'Audit Register', icon: <Shield size={15} /> },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id as WorkforceTab)}
            className={`px-3.5 py-2.5 rounded-xl whitespace-nowrap transition-all flex items-center gap-1.5 cursor-pointer ${
              activeTab === tab.id
                ? 'bg-emerald-700 text-white font-bold shadow-xs'
                : 'text-slate-600 hover:text-slate-900 hover:bg-slate-100'
            }`}
          >
            {tab.icon}
            <span>{tab.label}</span>
          </button>
        ))}
      </div>

      {/* 3. TAB CONTENT */}

      {/* TAB 1: OVERVIEW & KPIS */}
      {activeTab === 'overview' && (
        <div className="space-y-6">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs">
              <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Active Employees</span>
              <div className="text-2xl font-black text-slate-900 mt-1">
                {metrics?.active_employees_count ?? employees.length}
              </div>
              <p className="text-[11px] text-slate-400 mt-1">Salaried & field specialists</p>
            </div>

            <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs">
              <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Active Labour</span>
              <div className="text-2xl font-black text-slate-900 mt-1">
                {metrics?.active_labour_count ?? labourList.length}
              </div>
              <p className="text-[11px] text-slate-400 mt-1">Rolling, packing & roasting</p>
            </div>

            <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs">
              <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Labour Present Today</span>
              <div className="text-2xl font-black text-emerald-700 mt-1">
                {metrics?.labour_present_today ?? 0}
              </div>
              <p className="text-[11px] text-slate-400 mt-1">Daily punch verified</p>
            </div>

            <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs">
              <span className="text-xs font-semibold text-slate-500 uppercase tracking-wider">Pending Task Reviews</span>
              <div className="text-2xl font-black text-amber-600 mt-1">
                {metrics?.submitted_tasks_for_review ?? 0}
              </div>
              <p className="text-[11px] text-slate-400 mt-1">Submissions awaiting sign-off</p>
            </div>
          </div>

          {/* Quick Action Hub */}
          {isOwner && !isAuditor && (
            <div className="bg-gradient-to-r from-slate-900 to-slate-950 rounded-2xl p-6 text-white border border-slate-800 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div>
                <h3 className="text-base font-bold text-white m-0">Monthly Payroll & Wage Processing</h3>
                <p className="text-xs text-slate-300 mt-1 max-w-xl">
                  Kawad Swad double-entry engine automatically computes attendance pro-rata wages, applies salesman 100kg-slab incentives, and generates auditable voucher receipts.
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  disabled={isWriteDisabled}
                  onClick={() => {
                    if (isWriteDisabled) return;
                    setActiveTab('payroll');
                    setShowCalcPayrollModal(true);
                  }}
                  className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs shadow-xs transition-colors cursor-pointer flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <Coins size={15} />
                  <span>Run Monthly Payroll</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: EMPLOYEE DIRECTORY */}
      {activeTab === 'employees' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="p-4 border-b border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <Search size={15} className="text-slate-400" />
              <input
                type="text"
                placeholder="Search by employee name, role, department…"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="text-xs p-1.5 rounded-lg border border-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-600 w-64"
              />
            </div>
            <div className="flex items-center gap-3">
              <span className="text-xs text-slate-500 font-semibold">{employees.length} registered staff</span>
              {isOwner && (
                <button
                  type="button"
                  disabled={isWriteDisabled}
                  onClick={() => { if (!isWriteDisabled) setShowAddEmployeeModal(true); }}
                  className="px-3.5 py-1.5 rounded-xl bg-emerald-800 hover:bg-emerald-700 text-white font-bold text-xs shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <UserPlus size={14} />
                  <span>Register Staff</span>
                </button>
              )}
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                <tr>
                  <th className="py-3 px-4">User ID</th>
                  <th className="py-3 px-4">Name & Username</th>
                  <th className="py-3 px-4">System Role</th>
                  <th className="py-3 px-4">Designation</th>
                  <th className="py-3 px-4">Department</th>
                  {isOwner && <th className="py-3 px-4 text-right">Base Pay</th>}
                  <th className="py-3 px-4">Contact</th>
                  <th className="py-3 px-4 text-center">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {employees
                  .filter(
                    (e) =>
                      !searchTerm ||
                      e.full_name?.toLowerCase().includes(searchTerm.toLowerCase()) ||
                      e.role?.toLowerCase().includes(searchTerm.toLowerCase())
                  )
                  .map((emp) => (
                    <tr key={emp.user_id} className="hover:bg-slate-50/60">
                      <td className="py-3 px-4 font-mono font-bold text-slate-900">{emp.user_id}</td>
                      <td className="py-3 px-4 font-semibold text-slate-900">
                        {emp.full_name}
                        <span className="block text-[10px] text-slate-400 font-normal">@{emp.username}</span>
                      </td>
                      <td className="py-3 px-4">
                        <span className="font-semibold text-emerald-800 bg-emerald-50 px-2 py-0.5 rounded-md">
                          {emp.role}
                        </span>
                      </td>
                      <td className="py-3 px-4">{emp.designation || emp.role}</td>
                      <td className="py-3 px-4">{emp.department || 'Operations'}</td>
                      {isOwner && (
                        <td className="py-3 px-4 text-right font-bold text-slate-900">
                          ₹{Number(emp.basic_salary || 0).toLocaleString('en-IN')}
                        </td>
                      )}
                      <td className="py-3 px-4 text-slate-500">{emp.mobile || emp.email || '--'}</td>
                      <td className="py-3 px-4 text-center">
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                            emp.active ? 'bg-emerald-100 text-emerald-800' : 'bg-red-100 text-red-800'
                          }`}
                        >
                          {emp.active ? 'ACTIVE' : 'INACTIVE'}
                        </span>
                      </td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: LABOUR REGISTER */}
      {activeTab === 'labour' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900 m-0">Permanent Factory & Packaging Labour Master</h2>
            <button
              disabled={isWriteDisabled}
              onClick={() => { if (!isWriteDisabled) setShowAddLabourModal(true); }}
              className="px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Plus size={15} />
              <span>Register Labour Worker</span>
            </button>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                  <tr>
                    <th className="py-3 px-4">Labour ID</th>
                    <th className="py-3 px-4">Worker Name</th>
                    <th className="py-3 px-4">Station / Category</th>
                    <th className="py-3 px-4">Wage Type</th>
                    <th className="py-3 px-4 text-right">Standard Rate</th>
                    <th className="py-3 px-4">Contact</th>
                    <th className="py-3 px-4 text-center">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700">
                  {labourList.map((l) => (
                    <tr key={l.labour_id} className="hover:bg-slate-50/60">
                      <td className="py-3 px-4 font-mono font-bold text-slate-900">{l.labour_id}</td>
                      <td className="py-3 px-4 font-bold text-slate-900">{l.full_name}</td>
                      <td className="py-3 px-4 font-semibold text-slate-800">{l.category}</td>
                      <td className="py-3 px-4">{l.wage_type}</td>
                      <td className="py-3 px-4 text-right font-black text-emerald-800">
                        ₹{Number(l.base_rate || 0).toFixed(2)}
                      </td>
                      <td className="py-3 px-4 text-slate-500">{l.mobile || '--'}</td>
                      <td className="py-3 px-4 text-center">
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800">
                          {l.active ? 'ACTIVE' : 'INACTIVE'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 4: DAILY LABOUR ATTENDANCE */}
      {activeTab === 'labour_attendance' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-6 space-y-4">
          <fieldset
            disabled={isWriteDisabled}
            data-tx-form-locked={isOutcomeLocked ? 'true' : 'false'}
            style={{ border: 0, padding: 0, margin: 0, minWidth: 0, opacity: isWriteDisabled ? 0.72 : 1 }}
            className="space-y-4"
          >
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
            <div>
              <h2 className="text-sm font-bold text-slate-900 m-0">Bulk Daily Labour Attendance Punch</h2>
              <p className="text-xs text-slate-500 mt-0.5">
                Mark daily attendance and log hours worked for rolling, roasting, and packaging labour.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <label className="text-xs font-bold text-slate-600">Date:</label>
              <input
                type="date"
                value={attDate}
                onChange={(e) => {
                  if (shouldBlockDraftNonceReset(unknownOutcome)) return;
                  setAttDate(e.target.value);
                }}
                className="text-xs p-1.5 rounded-lg border border-slate-200 focus:outline-none focus:ring-1 focus:ring-emerald-600 font-semibold"
              />
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                <tr>
                  <th className="py-3 px-4">Labour ID</th>
                  <th className="py-3 px-4">Worker Name</th>
                  <th className="py-3 px-4">Category</th>
                  <th className="py-3 px-4">Daily Rate</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4">Hours</th>
                  <th className="py-3 px-4 text-right">Earned Wage</th>
                  <th className="py-3 px-4">Notes</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {labourList.map((l) => {
                  const draft = attendanceDraft[l.labour_id] || { status: 'PRESENT', hours: 8, notes: '' };
                  const rate = Number(l.base_rate) || 0;
                  let wage = 0;
                  if (draft.status === 'PRESENT') wage = rate;
                  else if (draft.status === 'HALF_DAY') wage = rate * 0.5;

                  return (
                    <tr key={l.labour_id} className="hover:bg-slate-50/60">
                      <td className="py-3 px-4 font-mono font-bold text-slate-900">{l.labour_id}</td>
                      <td className="py-3 px-4 font-bold text-slate-900">{l.full_name}</td>
                      <td className="py-3 px-4 text-slate-600">{l.category}</td>
                      <td className="py-3 px-4 font-semibold text-slate-800">₹{rate.toFixed(2)}</td>
                      <td className="py-3 px-4">
                        <select
                          value={draft.status}
                          onChange={(e) => {
                            if (shouldBlockDraftNonceReset(unknownOutcome)) return;
                            const val = e.target.value;
                            setAttendanceDraft((prev) => ({
                              ...prev,
                              [l.labour_id]: { ...draft, status: val, hours: val === 'HALF_DAY' ? 4 : val === 'ABSENT' ? 0 : 8 },
                            }));
                          }}
                          className="text-xs p-1 rounded-md border border-slate-200 font-semibold"
                        >
                          <option value="PRESENT">PRESENT</option>
                          <option value="HALF_DAY">HALF_DAY</option>
                          <option value="ABSENT">ABSENT</option>
                        </select>
                      </td>
                      <td className="py-3 px-4">
                        <input
                          type="number"
                          value={draft.hours}
                          onChange={(e) => {
                            if (shouldBlockDraftNonceReset(unknownOutcome)) return;
                            const val = Number(e.target.value);
                            setAttendanceDraft((prev) => ({
                              ...prev,
                              [l.labour_id]: { ...draft, hours: val },
                            }));
                          }}
                          className="w-16 text-xs p-1 rounded-md border border-slate-200 text-center font-bold"
                          min={0}
                          max={24}
                        />
                      </td>
                      <td className="py-3 px-4 text-right font-black text-emerald-800">
                        ₹{wage.toFixed(2)}
                      </td>
                      <td className="py-3 px-4">
                        <input
                          type="text"
                          value={draft.notes}
                          placeholder="Optional remarks…"
                          onChange={(e) => {
                            if (shouldBlockDraftNonceReset(unknownOutcome)) return;
                            const val = e.target.value;
                            setAttendanceDraft((prev) => ({
                              ...prev,
                              [l.labour_id]: { ...draft, notes: val },
                            }));
                          }}
                          className="text-xs p-1 rounded-md border border-slate-200 w-full"
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="pt-3 border-t border-slate-100 flex justify-end">
            <button
              onClick={() => handleSaveBulkAttendance(false)}
              disabled={isLoading || isWriteDisabled}
              className="px-6 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <CheckCircle2 size={15} />
              <span>{isStorageWriteLocked ? 'Storage Locked' : isOutcomeLocked ? 'Locked — Check Status Above' : isLoading ? 'Saving…' : 'Save Attendance Records'}</span>
            </button>
          </div>
          </fieldset>
        </div>
      )}

      {/* TAB 5: WORK ASSIGNMENTS */}
      {activeTab === 'tasks' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900 m-0">Team Tasks & Deliverable Tracking</h2>
            <button
              disabled={isWriteDisabled}
              onClick={() => { if (!isWriteDisabled) setShowAssignTaskModal(true); }}
              className="px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Plus size={15} />
              <span>Assign New Task</span>
            </button>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                  <tr>
                    <th className="py-3 px-4">Task ID</th>
                    <th className="py-3 px-4">Title & Instructions</th>
                    <th className="py-3 px-4">Assignee</th>
                    <th className="py-3 px-4">Priority</th>
                    <th className="py-3 px-4">Due Date</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4 text-center">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-slate-700">
                  {tasks.map((task) => (
                    <tr key={task.task_id} className="hover:bg-slate-50/60">
                      <td className="py-3 px-4 font-mono font-bold text-slate-900">{task.task_id}</td>
                      <td className="py-3 px-4">
                        <span className="font-bold text-slate-900 block">{task.title}</span>
                        <span className="text-[11px] text-slate-500 line-clamp-1">{task.description}</span>
                        {task.submission_notes && (
                          <div className="mt-1 p-1.5 rounded-md bg-blue-50 text-blue-900 text-[10px]">
                            <strong>Submitted:</strong> {task.submission_notes}
                          </div>
                        )}
                      </td>
                      <td className="py-3 px-4 font-semibold text-slate-900">{task.assigned_to_name}</td>
                      <td className="py-3 px-4">
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                            task.priority === 'URGENT'
                              ? 'bg-red-100 text-red-800'
                              : task.priority === 'HIGH'
                              ? 'bg-amber-100 text-amber-800'
                              : 'bg-slate-100 text-slate-700'
                          }`}
                        >
                          {task.priority}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-slate-500">{task.due_date || '--'}</td>
                      <td className="py-3 px-4">
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                            task.status === 'COMPLETED' || task.status === 'APPROVED'
                              ? 'bg-emerald-100 text-emerald-800'
                              : task.status === 'SUBMITTED'
                              ? 'bg-blue-100 text-blue-800'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {task.status}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-center">
                        {task.status === 'SUBMITTED' && (
                          <button
                            disabled={isWriteDisabled}
                            onClick={() => { if (!isWriteDisabled) setReviewTaskTarget(task); }}
                            className="px-2.5 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-[11px] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            Review
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* TAB 6: FREELANCER PROJECTS */}
      {activeTab === 'projects' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900 m-0">Freelancer Contracts & Milestones</h2>
            <button
              disabled={isWriteDisabled}
              onClick={() => { if (!isWriteDisabled) setShowCreateProjectModal(true); }}
              className="px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-xs shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Plus size={15} />
              <span>Create Project</span>
            </button>
          </div>

          <div className="grid grid-cols-1 gap-4">
            {projects.map((proj) => (
              <div key={proj.project_id} className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-slate-100">
                  <div>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs font-bold text-slate-400">{proj.project_id}</span>
                      <h3 className="text-sm font-bold text-slate-900 m-0">{proj.title}</h3>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-100 text-indigo-800">
                        {proj.status}
                      </span>
                    </div>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Assigned to: <strong>{proj.freelancer_name}</strong> • Target: {proj.target_completion_date || 'Ongoing'}
                    </p>
                  </div>
                  <div className="flex items-center gap-3">
                    <span className="text-sm font-black text-slate-900">
                      Budget: ₹{Number(proj.total_budget || 0).toLocaleString('en-IN')}
                    </span>
                    <button
                      disabled={isWriteDisabled}
                      onClick={() => {
                        if (isWriteDisabled) return;
                        setSelectedProjectId(proj.project_id);
                        setShowAddMilestoneModal(true);
                      }}
                      className="px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-semibold cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      + Milestone
                    </button>
                  </div>
                </div>

                {/* Milestones list */}
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5">
                  {(proj.milestones || []).map((ms: any) => (
                    <div key={ms.milestone_id} className="p-3 rounded-xl border border-slate-100 bg-slate-50/60 text-xs flex flex-col justify-between">
                      <div>
                        <div className="flex items-center justify-between gap-1 mb-1">
                          <span className="font-bold text-slate-900">{ms.title}</span>
                          <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-slate-200 text-slate-800">
                            {ms.status}
                          </span>
                        </div>
                        <div className="text-[11px] font-bold text-emerald-800">
                          ₹{Number(ms.amount || 0).toLocaleString('en-IN')}
                        </div>
                        {ms.submission_notes && (
                          <div className="mt-1.5 text-[10px] text-slate-600 bg-white p-1.5 rounded border border-slate-100">
                            <strong>Deliverable:</strong> {ms.submission_notes}
                          </div>
                        )}
                      </div>

                      <div className="mt-2 pt-2 border-t border-slate-100 flex items-center justify-between">
                        {ms.status === 'SUBMITTED' ? (
                          <button
                            disabled={isWriteDisabled}
                            onClick={() => { if (!isWriteDisabled) setReviewMilestoneTarget(ms); }}
                            className="px-2 py-0.5 rounded bg-emerald-700 text-white font-bold text-[10px] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                          >
                            Review & Sign-Off
                          </button>
                        ) : ms.status === 'APPROVED' ? (
                          <button
                            disabled={isWriteDisabled}
                            onClick={() => {
                              if (isWriteDisabled || shouldBlockDraftNonceReset(unknownOutcome)) return;
                              setDisburseNonce('');
                              setSelectedDisburseItem({
                                id: ms.milestone_id,
                                type: 'FREELANCER_MILESTONE',
                                recipient_id: proj.freelancer_user_id,
                                recipient_name: proj.freelancer_name,
                                amount: Number(ms.amount || 0),
                              });
                              setShowDisburseModal(true);
                            }}
                            className="px-2 py-0.5 rounded bg-amber-600 hover:bg-amber-500 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-[10px] cursor-pointer"
                          >
                            Disburse Payment
                          </button>
                        ) : (
                          <span className="text-[10px] text-slate-400">{ms.status}</span>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* TAB 7: PAYROLL ENGINE */}
      {activeTab === 'payroll' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900 m-0">Monthly Payroll Runs & Ledger Postings</h2>
            <button
              disabled={isWriteDisabled}
              onClick={() => {
                if (isWriteDisabled) return;
                setShowCalcPayrollModal(true);
              }}
              className="px-3.5 py-2 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs shadow-xs transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <Coins size={15} />
              <span>Calculate New Run</span>
            </button>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                <tr>
                  <th className="py-3 px-4">Run ID</th>
                  <th className="py-3 px-4">Month</th>
                  <th className="py-3 px-4">Employees</th>
                  <th className="py-3 px-4 text-right">Gross Total</th>
                  <th className="py-3 px-4 text-right">Deductions</th>
                  <th className="py-3 px-4 text-right">Net Payable</th>
                  <th className="py-3 px-4">Status</th>
                  <th className="py-3 px-4 text-center">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {payrollRuns.map((run) => (
                  <tr key={run.payroll_run_id} className="hover:bg-slate-50/60">
                    <td className="py-3 px-4 font-mono font-bold text-slate-900">{run.payroll_run_id}</td>
                    <td className="py-3 px-4 font-bold text-slate-900">{run.month}</td>
                    <td className="py-3 px-4">{run.total_employees} staff</td>
                    <td className="py-3 px-4 text-right font-medium">₹{Number(run.total_gross || 0).toLocaleString('en-IN')}</td>
                    <td className="py-3 px-4 text-right font-medium text-red-600">₹{Number(run.total_deductions || 0).toLocaleString('en-IN')}</td>
                    <td className="py-3 px-4 text-right font-black text-emerald-800">
                      ₹{Number(run.total_net || 0).toLocaleString('en-IN')}
                    </td>
                    <td className="py-3 px-4">
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                          run.status === 'APPROVED' ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {run.status}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-center">
                      <button
                        onClick={() => handleOpenRunItems(run)}
                        className="px-2.5 py-1 rounded-lg border border-slate-200 hover:bg-slate-100 text-xs font-semibold cursor-pointer mr-2"
                      >
                        View Items
                      </button>
                      {run.status !== 'APPROVED' && isOwner && (
                        <button
                          onClick={() => {
                            if (isWriteDisabled) return;
                            setApproveRunTargetId(run.payroll_run_id);
                          }}
                          disabled={isLoading || isWriteDisabled || Boolean(approvingRunId)}
                          className="px-2.5 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs cursor-pointer"
                        >
                          {approvingRunId === run.payroll_run_id ? 'Approving...' : 'Approve'}
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Active Run Items View */}
          {selectedPayrollRun && (
            <div className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 space-y-3">
              <div className="flex items-center justify-between pb-3 border-b border-slate-100">
                <div>
                  <h3 className="text-sm font-bold text-slate-900 m-0">
                    Line Items for {selectedPayrollRun.month} ({selectedPayrollRun.payroll_run_id})
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Disburse individual employee salary slips and track payment vouchers.
                  </p>
                </div>
                <button
                  onClick={() => setSelectedPayrollRun(null)}
                  className="text-xs text-slate-500 hover:text-slate-800 cursor-pointer"
                >
                  Close Items
                </button>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                    <tr>
                      <th className="py-2 px-3">Employee</th>
                      <th className="py-2 px-3">Role</th>
                      <th className="py-2 px-3">Attendance</th>
                      <th className="py-2 px-3 text-right">Earned Base</th>
                      <th className="py-2 px-3 text-right">Incentives</th>
                      <th className="py-2 px-3 text-right">Deductions</th>
                      <th className="py-2 px-3 text-right">Net Payable</th>
                      <th className="py-2 px-3">Status</th>
                      <th className="py-2 px-3 text-center">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-slate-700">
                    {payrollItems.map((item) => (
                      <tr key={item.item_id} className="hover:bg-slate-50/60">
                        <td className="py-2 px-3 font-bold text-slate-900">{item.employee_name}</td>
                        <td className="py-2 px-3">{item.role}</td>
                        <td className="py-2 px-3 text-slate-600">{item.notes}</td>
                        <td className="py-2 px-3 text-right font-medium">₹{Number(item.earned_basic || 0).toFixed(2)}</td>
                        <td className="py-2 px-3 text-right font-medium text-purple-700">₹{Number(item.incentive_amount || 0).toFixed(2)}</td>
                        <td className="py-2 px-3 text-right font-medium text-red-600">-₹{Number(item.deductions || 0).toFixed(2)}</td>
                        <td className="py-2 px-3 text-right font-black text-emerald-800">₹{Number(item.net_amount || 0).toFixed(2)}</td>
                        <td className="py-2 px-3">
                          <span
                            className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                              item.payment_status === 'PAID' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {item.payment_status}
                          </span>
                        </td>
                        <td className="py-2 px-3 text-center">
                          {item.payment_status !== 'PAID' ? (
                            <button
                              disabled={isWriteDisabled}
                              onClick={() => {
                                if (isWriteDisabled || shouldBlockDraftNonceReset(unknownOutcome)) return;
                                setDisburseNonce('');
                                setSelectedDisburseItem({
                                  id: item.item_id,
                                  type: 'SALARY',
                                  recipient_id: item.user_id,
                                  recipient_name: item.employee_name,
                                  amount: Number(item.net_amount || 0),
                                });
                                setShowDisburseModal(true);
                              }}
                              className="px-2.5 py-1 rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-[11px] cursor-pointer"
                            >
                              Disburse
                            </button>
                          ) : (
                            <span className="text-[11px] text-emerald-700 font-bold">✓ Paid</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 8: SALARY RECEIPTS */}
      {activeTab === 'receipts' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="p-4 border-b border-slate-100 flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900 m-0">Verifiable Payment Receipts & Slips</h2>
            <span className="text-xs text-slate-500 font-semibold">{receipts.length} vouchers</span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                <tr>
                  <th className="py-3 px-4">Receipt #</th>
                  <th className="py-3 px-4">Recipient</th>
                  <th className="py-3 px-4">Type</th>
                  <th className="py-3 px-4">Date</th>
                  <th className="py-3 px-4">Method / Ref</th>
                  <th className="py-3 px-4 text-right">Net Amount</th>
                  <th className="py-3 px-4 text-center">PDF Download</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {receipts.map((rec) => (
                  <tr key={rec.receipt_id} className="hover:bg-slate-50/60">
                    <td className="py-3 px-4 font-mono font-bold text-slate-900">{rec.receipt_number || rec.receipt_id}</td>
                    <td className="py-3 px-4 font-bold text-slate-900">{rec.recipient_name}</td>
                    <td className="py-3 px-4">{rec.recipient_type}</td>
                    <td className="py-3 px-4">{rec.payment_date}</td>
                    <td className="py-3 px-4">
                      {rec.payment_method}
                      {rec.payment_reference && <span className="block text-[10px] text-slate-400">Ref: {rec.payment_reference}</span>}
                    </td>
                    <td className="py-3 px-4 text-right font-black text-emerald-800">
                      ₹{Number(rec.net_paid || 0).toFixed(2)}
                    </td>
                    <td className="py-3 px-4 text-center">
                      <button
                        onClick={() =>
                          generateSalaryReceiptPdf({
                            receipt_number: rec.receipt_number || rec.receipt_id,
                            recipient_id: rec.recipient_id,
                            recipient_name: rec.recipient_name,
                            recipient_type: rec.recipient_type,
                            role_or_category: rec.role_or_category,
                            period_start: rec.period_start,
                            period_end: rec.period_end,
                            payment_date: rec.payment_date,
                            payment_method: rec.payment_method,
                            payment_reference: rec.payment_reference,
                            gross_earnings: Number(rec.gross_earnings || rec.net_paid),
                            total_deductions: Number(rec.total_deductions || 0),
                            net_paid: Number(rec.net_paid || 0),
                            notes: rec.notes,
                          })
                        }
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white font-semibold text-xs transition-colors cursor-pointer"
                      >
                        <Download size={13} />
                        <span>PDF</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 9: AUDIT LOGS */}
      {activeTab === 'audit' && (
        <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
          <div className="p-4 border-b border-slate-100 flex items-center justify-between">
            <h2 className="text-sm font-bold text-slate-900 m-0">Workforce & HR Audit Trail</h2>
            <span className="text-xs text-slate-500 font-semibold">{auditLogs.length} events</span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-slate-50 text-slate-600 font-bold border-b border-slate-200">
                <tr>
                  <th className="py-3 px-4">Audit ID</th>
                  <th className="py-3 px-4">Timestamp</th>
                  <th className="py-3 px-4">Action</th>
                  <th className="py-3 px-4">Entity</th>
                  <th className="py-3 px-4">Actor</th>
                  <th className="py-3 px-4">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {auditLogs.map((log) => (
                  <tr key={log.audit_id} className="hover:bg-slate-50/60">
                    <td className="py-3 px-4 font-mono font-bold text-slate-900">{log.audit_id}</td>
                    <td className="py-3 px-4 text-slate-500">{log.created_at ? log.created_at.slice(0, 19).replace('T', ' ') : '--'}</td>
                    <td className="py-3 px-4 font-bold text-slate-800">{log.action}</td>
                    <td className="py-3 px-4">{log.entity_type} ({log.entity_id})</td>
                    <td className="py-3 px-4 font-semibold text-slate-900">{log.actor_id}</td>
                    <td className="py-3 px-4 text-slate-600 max-w-sm truncate">{log.details}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* MODAL: Register Labour Worker */}
      {showAddLabourModal && (
        <AddLabourModal
          isWriteDisabled={isWriteDisabled}
          onClose={() => setShowAddLabourModal(false)}
          onSuccess={(msg) => {
            setShowAddLabourModal(false);
            setActionSuccess(msg);
            loadLabour();
          }}
        />
      )}

      {/* MODAL: Assign Task */}
      {showAssignTaskModal && (
        <AssignTaskModal
          employees={employees}
          isWriteDisabled={isWriteDisabled}
          onClose={() => setShowAssignTaskModal(false)}
          onSuccess={(msg) => {
            setShowAssignTaskModal(false);
            setActionSuccess(msg);
            loadTasks();
          }}
        />
      )}

      {/* MODAL: Create Project */}
      {showCreateProjectModal && (
        <CreateProjectModal
          employees={employees}
          isWriteDisabled={isWriteDisabled}
          onClose={() => setShowCreateProjectModal(false)}
          onSuccess={(msg) => {
            setShowCreateProjectModal(false);
            setActionSuccess(msg);
            loadProjects();
          }}
        />
      )}

      {/* MODAL: Add Milestone */}
      {showAddMilestoneModal && (
        <AddMilestoneModal
          projectId={selectedProjectId}
          isWriteDisabled={isWriteDisabled}
          onClose={() => setShowAddMilestoneModal(false)}
          onSuccess={(msg) => {
            setShowAddMilestoneModal(false);
            setActionSuccess(msg);
            loadProjects();
          }}
        />
      )}

      {/* MODAL: 7-Step Guided Employee Registration Wizard */}
      {showAddEmployeeModal && (
        <EmployeeRegistrationWizard
          existingUsers={users || []}
          onClose={() => setShowAddEmployeeModal(false)}
          onSubmit={async (payload) => {
            if (isStorageWriteLocked) {
              setActionError('Persistent Storage Locked: Google Sheets is currently disconnected or initializing.');
              return false;
            }
            const res = await createUser(payload);
            if (res) {
              await loadEmployees();
              setActionSuccess(`Staff member ${payload.full_name} registered successfully.`);
              return true;
            }
            return false;
          }}
          isOwner={isOwner}
        />
      )}

      {/* MODAL: Calculate Payroll using FormComponents */}
      {showCalcPayrollModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs">
          <FormLayout
            title="Run Monthly Payroll"
            subtitle="Evaluate attendance records, pro-rata wages, and salesman sales commissions"
            icon={<Coins size={18} />}
            maxWidth="md"
            onSubmit={(e) => {
              e.preventDefault();
              handleCalculatePayroll(false);
            }}
            onCancel={
              isOutcomeLocked || isLoading
                ? undefined
                : () => {
                    setShowCalcPayrollModal(false);
                    setCalcPayrollNonce('');
                  }
            }
            actions={
              <FormActions>
                <CancelButton
                  disabled={isLoading || isOutcomeLocked}
                  onClick={() => {
                    if (isOutcomeLocked || isLoading) return;
                    setShowCalcPayrollModal(false);
                    setCalcPayrollNonce('');
                  }}
                  label="Cancel"
                />
                <SaveButton
                  label={isStorageWriteLocked ? 'Storage Locked' : isOutcomeLocked ? 'Locked — Check Status Above' : 'Calculate Draft Payroll'}
                  isLoading={isLoading}
                  disabled={isWriteDisabled}
                />
              </FormActions>
            }
          >
            {isOutcomeLocked && pendingUnknownAction?.type === 'calc_payroll' && (
              <UnknownOutcomeBanner
                outcome={unknownOutcome}
                onRetry={() => handleCalculatePayroll(true)}
                onConfirmedRecorded={handleVerifiedUnlock}
                onDismiss={clearAfterVerifiedResolution}
              />
            )}
            <fieldset
              disabled={isOutcomeLocked || isLoading}
              data-tx-form-locked={isOutcomeLocked ? 'true' : 'false'}
              style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
            >
              <FormField
                label="Select Processing Month (YYYY-MM)"
                required
                helpText="The engine will pro-rate basic wages against working days and compute incentives"
              >
                <input
                  type="month"
                  value={calcMonth}
                  disabled={isOutcomeLocked || isLoading}
                  onChange={(e) => {
                    if (shouldBlockDraftNonceReset(unknownOutcome)) return;
                    setCalcPayrollNonce('');
                    setCalcMonth(e.target.value);
                  }}
                  className="w-full text-xs p-2.5 rounded-xl border border-slate-300 font-bold focus:ring-2 focus:ring-[#0F2C23] disabled:bg-slate-100"
                  required
                />
              </FormField>
            </fieldset>
          </FormLayout>
        </div>
      )}

      {/* MODAL: Disburse Payment using FormComponents */}
      {showDisburseModal && selectedDisburseItem && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs">
          <FormLayout
            title="Record Payment & Generate Slip"
            subtitle={`Disbursement for ${selectedDisburseItem.recipient_name} (${selectedDisburseItem.type})`}
            icon={<CreditCard size={18} />}
            maxWidth="md"
            onSubmit={handleRecordPayment}
            onCancel={
              isOutcomeLocked || isLoading
                ? undefined
                : () => {
                    setShowDisburseModal(false);
                    setDisburseNonce('');
                  }
            }
            actions={
              <FormActions>
                <CancelButton
                  disabled={isLoading || isOutcomeLocked}
                  onClick={() => {
                    if (isOutcomeLocked || isLoading) return;
                    setShowDisburseModal(false);
                    setDisburseNonce('');
                  }}
                  label="Cancel"
                />
                <SaveButton
                  label={isStorageWriteLocked ? 'Storage Locked' : isOutcomeLocked ? 'Locked — Check Status Above' : 'Confirm & Generate Slip'}
                  isLoading={isLoading}
                  disabled={isWriteDisabled}
                />
              </FormActions>
            }
          >
            {isOutcomeLocked && pendingUnknownAction?.type === 'disburse' && (
              <UnknownOutcomeBanner
                outcome={unknownOutcome}
                onRetry={() => executeRecordPayment(true)}
                onConfirmedRecorded={handleVerifiedUnlock}
                onDismiss={clearAfterVerifiedResolution}
              />
            )}
            <fieldset
              disabled={isOutcomeLocked || isLoading}
              data-tx-form-locked={isOutcomeLocked ? 'true' : 'false'}
              style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}
              className="space-y-4"
            >
              <CalculationPreview
                items={[
                  {
                    label: 'Recipient',
                    value: selectedDisburseItem.recipient_name,
                    subtitle: selectedDisburseItem.type,
                  },
                  {
                    label: 'Disbursement Due',
                    value: `₹${selectedDisburseItem.amount.toFixed(2)}`,
                    subtitle: 'Approved payout',
                    isHighlight: true,
                    variant: 'emerald',
                  },
                ]}
              />

              <FormField label="Payment Method" required>
                <SelectInput
                  value={disburseMethod}
                  disabled={isOutcomeLocked || isLoading}
                  onChange={(e) => {
                    if (shouldBlockDraftNonceReset(unknownOutcome)) return;
                    setDisburseMethod(e.target.value);
                  }}
                  options={[
                    { value: 'BANK_TRANSFER', label: 'Bank Transfer (NEFT/RTGS/IMPS)' },
                    { value: 'UPI', label: 'UPI Direct' },
                    { value: 'CASH', label: 'Cash Disbursement' },
                    { value: 'CHEQUE', label: 'Company Cheque' },
                  ]}
                />
              </FormField>

              <FormField
                label="Transaction Reference / UTR Number"
                helpText="e.g. UTR123456789, Cheque #, or Cash Voucher ID"
              >
                <TextInput
                  value={disburseRef}
                  disabled={isOutcomeLocked || isLoading}
                  onChange={(e) => {
                    if (shouldBlockDraftNonceReset(unknownOutcome)) return;
                    setDisburseRef(e.target.value);
                  }}
                  placeholder="e.g. UTR123456789 or Cash Voucher #"
                />
              </FormField>
            </fieldset>
          </FormLayout>
        </div>
      )}

      {/* MODAL: Review Task */}
      {reviewTaskTarget && (
        <ReviewTaskModal
          task={reviewTaskTarget}
          isWriteDisabled={isWriteDisabled}
          onClose={() => setReviewTaskTarget(null)}
          onSuccess={(msg) => {
            setReviewTaskTarget(null);
            setActionSuccess(msg);
            loadTasks();
          }}
        />
      )}

      {/* MODAL: Confirm Payroll Approval */}
      {approveRunTargetId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xl max-w-md w-full p-5 space-y-4">
            <h3 className="text-base font-bold text-slate-900 m-0">Approve Payroll Run</h3>
            {isOutcomeLocked && pendingUnknownAction?.type === 'approve_payroll' && (
              <UnknownOutcomeBanner
                outcome={unknownOutcome}
                onRetry={() => handleApprovePayroll(approveRunTargetId, true)}
                onConfirmedRecorded={handleVerifiedUnlock}
                onDismiss={clearAfterVerifiedResolution}
              />
            )}
            <p className="text-xs text-slate-600 m-0">
              Approve payroll run <strong className="font-mono text-slate-900">{approveRunTargetId}</strong>? This freezes calculations for payment.
            </p>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={Boolean(approvingRunId) || isOutcomeLocked}
                onClick={() => {
                  if (isOutcomeLocked || approvingRunId) return;
                  setApproveRunTargetId(null);
                }}
                className="px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 rounded-xl cursor-pointer disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isLoading || isWriteDisabled || Boolean(approvingRunId)}
                onClick={() => handleApprovePayroll(approveRunTargetId, false)}
                className="px-4 py-2 text-xs font-bold text-white bg-emerald-700 hover:bg-emerald-800 rounded-xl cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isStorageWriteLocked ? 'Storage Locked' : isOutcomeLocked ? 'Locked — Check Status' : approvingRunId === approveRunTargetId ? 'Approving...' : 'Confirm Approval'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

// Sub-components: Add Labour Modal
const AddLabourModal: React.FC<{ isWriteDisabled: boolean; onClose: () => void; onSuccess: (msg: string) => void }> = ({
  isWriteDisabled,
  onClose,
  onSuccess,
}) => {
  const token = getAuthToken();
  const [fullName, setFullName] = useState('');
  const [category, setCategory] = useState('ROLLING');
  const [wageType, setWageType] = useState('DAILY');
  const [baseRate, setBaseRate] = useState('');
  const [mobile, setMobile] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [submitNonce, setSubmitNonce] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isWriteDisabled) {
      setError('Persistent Storage Locked: Google Sheets is currently disconnected or initializing.');
      return;
    }
    if (isSubmitting) return;
    if (!fullName.trim()) return setError('Worker full name is required.');
    const activeNonce = submitNonce || createSubmissionNonce('WF-LAB');
    if (!submitNonce) setSubmitNonce(activeNonce);
    setIsSubmitting(true);
    setError('');

    try {
      const res = await apiFetch('/api/workforce/labour', {
        method: 'POST',
        idempotencyKey: activeNonce,
        body: JSON.stringify({
          full_name: fullName.trim(),
          category,
          wage_type: wageType,
          base_rate: Number(baseRate) || 0,
          mobile: mobile.trim(),
        }),
      });
      const { is504, data } = await parseApiFetchJson(res);
      if (is504) {
        setError(UNKNOWN_OUTCOME_MSG);
        return;
      }
      if (res.ok) {
        setSubmitNonce('');
        onSuccess(data.message || 'Worker registered.');
      } else {
        setError(data.detail || 'Failed to register worker.');
      }
    } catch (err) {
      setError(
        isUnknownOutcomeError(err)
          ? UNKNOWN_OUTCOME_MSG
          : 'Network error registering labour worker.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/60 backdrop-blur-xs">
      <FormLayout
        title="Register Labour Worker"
        subtitle="Daily floor labour, piece-rate roller, or packaging worker"
        icon={<UserPlus size={18} />}
        maxWidth="md"
        onSubmit={handleSubmit}
        onCancel={onClose}
        actions={
          <FormActions
            onCancel={onClose}
            cancelLabel="Cancel"
            saveLabel={isWriteDisabled ? 'Storage Locked' : 'Register Worker'}
            isLoading={isSubmitting}
            disabled={isWriteDisabled}
          />
        }
      >
        {error && (
          <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold">
            {error}
          </div>
        )}

        <FormField label="Worker Full Name" required helpText="Official worker name">
          <TextInput
            required
            value={fullName}
            onChange={(e) => setFullName(e.target.value)}
            placeholder="e.g. Radheshyam Sharma"
          />
        </FormField>

        <div className="grid grid-cols-2 gap-3">
          <FormField label="Station / Category">
            <SelectInput
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              options={[
                { value: 'ROLLING', label: 'Papad Rolling' },
                { value: 'PACKING', label: 'Pouch Packaging' },
                { value: 'ROASTING', label: 'Roasting & Drying' },
                { value: 'CLEANING', label: 'Sanitation / Cleaning' },
                { value: 'GENERAL', label: 'General Factory' },
              ]}
            />
          </FormField>

          <FormField label="Wage Basis">
            <SelectInput
              value={wageType}
              onChange={(e) => setWageType(e.target.value)}
              options={[
                { value: 'DAILY', label: 'Daily Wage' },
                { value: 'PIECE_RATE', label: 'Piece-Rate / Per KG' },
                { value: 'HOURLY', label: 'Hourly Wage' },
                { value: 'MONTHLY', label: 'Monthly Fixed' },
              ]}
            />
          </FormField>
        </div>

        <FormField
          label="Standard Rate (₹)"
          required
          helpText="Base daily wage or piece-rate per kg"
        >
          <MoneyInput
            value={baseRate}
            onChange={(val) => setBaseRate(String(val))}
            placeholder="450.00"
            required
          />
        </FormField>

        <FormField label="Mobile Contact" helpText="10-digit mobile number for communication">
          <TextInput
            type="tel"
            value={mobile}
            onChange={(e) => setMobile(e.target.value)}
            placeholder="e.g. 9876543210"
          />
        </FormField>
      </FormLayout>
    </div>
  );
};

// Sub-components: Assign Task Modal
const AssignTaskModal: React.FC<{
  employees: any[];
  isWriteDisabled: boolean;
  onClose: () => void;
  onSuccess: (msg: string) => void;
}> = ({ employees, isWriteDisabled, onClose, onSuccess }) => {
  const token = getAuthToken();
  const [assigneeId, setAssigneeId] = useState(employees[0]?.user_id || '');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState('MEDIUM');
  const [dueDate, setDueDate] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [submitNonce, setSubmitNonce] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isWriteDisabled) {
      setError('Persistent Storage Locked: Google Sheets is currently disconnected or initializing.');
      return;
    }
    if (isSubmitting) return;
    if (!title.trim()) return setError('Task title is required.');
    const activeNonce = submitNonce || createSubmissionNonce('WF-TASK');
    if (!submitNonce) setSubmitNonce(activeNonce);
    setIsSubmitting(true);
    setError('');

    try {
      const res = await apiFetch('/api/workforce/tasks', {
        method: 'POST',
        idempotencyKey: activeNonce,
        body: JSON.stringify({
          assigned_to_user_id: assigneeId,
          title: title.trim(),
          description: description.trim(),
          priority,
          due_date: dueDate,
        }),
      });
      const { is504, data } = await parseApiFetchJson(res);
      if (is504) {
        setError(UNKNOWN_OUTCOME_MSG);
        return;
      }
      if (res.ok) {
        setSubmitNonce('');
        onSuccess(data.message || 'Task assigned.');
      } else {
        setError(data.detail || 'Failed to assign task.');
      }
    } catch (err) {
      setError(
        isUnknownOutcomeError(err)
          ? UNKNOWN_OUTCOME_MSG
          : 'Network error assigning task.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <FormLayout
      asModal
      title="Assign Work Task"
      subtitle="Delegate work orders and deliverables to employees with clear targets and due dates"
      onClose={onClose}
      maxWidth="max-w-md"
    >
      {error && <div className="p-3 rounded-xl bg-red-50 text-red-700 text-xs font-semibold mb-4 border border-red-200">{error}</div>}

      <form onSubmit={handleSubmit} className="space-y-4">
        <FormField label="Assign To Employee" required helpText="Select the staff member or field officer responsible">
          <SelectInput
            value={assigneeId}
            onChange={(e) => setAssigneeId(e.target.value)}
            options={employees.map((emp) => ({
              value: emp.user_id,
              label: `${emp.full_name} (${emp.role})`,
            }))}
          />
        </FormField>

        <FormField label="Task Title" required helpText="Concise summary of the assignment">
          <TextInput
            type="text"
            required
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Visit 10 shopkeepers in Sadar Bazaar / Create Papad banner"
          />
        </FormField>

        <FormField label="Detailed Instructions" helpText="Provide clear targets, requirements, and verification criteria">
          <TextArea
            rows={3}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Provide targets, instructions, and verification criteria…"
          />
        </FormField>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <FormField label="Priority">
            <SelectInput
              value={priority}
              onChange={(e) => setPriority(e.target.value)}
              options={[
                { value: 'LOW', label: 'Low' },
                { value: 'MEDIUM', label: 'Medium' },
                { value: 'HIGH', label: 'High' },
                { value: 'URGENT', label: 'Urgent' },
              ]}
            />
          </FormField>

          <FormField label="Due Date">
            <DateInput
              value={dueDate}
              onChange={(val) => setDueDate(val)}
            />
          </FormField>
        </div>

        <FormActions>
          <CancelButton onClick={onClose} />
          <SaveButton
            label={isWriteDisabled ? 'Storage Locked' : isSubmitting ? 'Assigning…' : 'Assign Task'}
            isLoading={isSubmitting}
            disabled={isWriteDisabled}
            variant="primary"
          />
        </FormActions>
      </form>
    </FormLayout>
  );
};

// Sub-components: Review Task Modal
const ReviewTaskModal: React.FC<{
  task: any;
  isWriteDisabled: boolean;
  onClose: () => void;
  onSuccess: (msg: string) => void;
}> = ({ task, isWriteDisabled, onClose, onSuccess }) => {
  const [status, setStatus] = useState('APPROVED');
  const [reviewNotes, setReviewNotes] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [submitNonce, setSubmitNonce] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isWriteDisabled) {
      setError('Persistent Storage Locked: Google Sheets is currently disconnected or initializing.');
      return;
    }
    if (isSubmitting) return;
    const activeNonce = submitNonce || createSubmissionNonce('WF-REV');
    if (!submitNonce) setSubmitNonce(activeNonce);
    setIsSubmitting(true);
    setError('');
    try {
      const res = await apiFetch(`/api/workforce/tasks/${task.task_id}/review`, {
        method: 'POST',
        idempotencyKey: activeNonce,
        body: JSON.stringify({
          status,
          review_notes: reviewNotes,
        }),
      });
      const { is504, data } = await parseApiFetchJson(res);
      if (is504) {
        setError(UNKNOWN_OUTCOME_MSG);
        return;
      }
      if (res.ok) {
        setSubmitNonce('');
        onSuccess(data.message || 'Task reviewed.');
      } else {
        setError(data.detail || 'Failed to submit review decision.');
      }
    } catch (err) {
      setError(
        isUnknownOutcomeError(err)
          ? UNKNOWN_OUTCOME_MSG
          : 'Network error submitting review decision.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <FormLayout
      asModal
      title="Review Task Deliverable"
      subtitle="Inspect submitted work proof and approve or request revisions"
      onClose={onClose}
      maxWidth="max-w-md"
    >
      {error && (
        <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold mb-4">
          {error}
        </div>
      )}
      <div className="bg-slate-50 p-3.5 rounded-xl border border-slate-200 text-xs space-y-1.5 mb-4">
        <div>Task: <strong className="text-slate-800">{task.title}</strong></div>
        <div>Submitted by: <strong className="text-slate-800">{task.assigned_to_name}</strong></div>
        <div>Deliverable Notes: <span className="text-slate-600">{task.submission_notes || 'No notes provided'}</span></div>
        {task.proof_url && (
          <a href={task.proof_url} target="_blank" rel="noreferrer" className="text-emerald-700 font-bold underline inline-flex items-center gap-1 mt-1">
            Open Deliverable Link <ExternalLink size={12} />
          </a>
        )}
      </div>

      <form onSubmit={handleSubmit} className="space-y-4">
        <FormField label="Decision" required helpText="Confirm if deliverable meets quality standards">
          <SelectInput
            value={status}
            onChange={(e) => setStatus(e.target.value)}
            options={[
              { value: 'APPROVED', label: 'Approve Deliverable' },
              { value: 'REJECTED', label: 'Reject / Request Revisions' },
              { value: 'COMPLETED', label: 'Mark as Completed' },
            ]}
          />
        </FormField>

        <FormField label="Review Feedback Notes" helpText="Guidance or revision requests for the employee">
          <TextArea
            rows={2}
            value={reviewNotes}
            onChange={(e) => setReviewNotes(e.target.value)}
            placeholder="Feedback for employee…"
          />
        </FormField>

        <FormActions>
          <CancelButton onClick={onClose} />
          <SaveButton
            label={isWriteDisabled ? 'Storage Locked' : isSubmitting ? 'Saving…' : 'Submit Decision'}
            isLoading={isSubmitting}
            disabled={isWriteDisabled}
            variant="primary"
          />
        </FormActions>
      </form>
    </FormLayout>
  );
};

// Sub-components: Create Project Modal
const CreateProjectModal: React.FC<{
  employees: any[];
  isWriteDisabled: boolean;
  onClose: () => void;
  onSuccess: (msg: string) => void;
}> = ({ employees, isWriteDisabled, onClose, onSuccess }) => {
  const [freelancerId, setFreelancerId] = useState(employees[0]?.user_id || '');
  const [title, setTitle] = useState('');
  const [budget, setBudget] = useState('');
  const [targetDate, setTargetDate] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [submitNonce, setSubmitNonce] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isWriteDisabled) {
      setError('Persistent Storage Locked: Google Sheets is currently disconnected or initializing.');
      return;
    }
    if (isSubmitting) return;
    const activeNonce = submitNonce || createSubmissionNonce('WF-PROJ');
    if (!submitNonce) setSubmitNonce(activeNonce);
    setIsSubmitting(true);
    setError('');
    try {
      const res = await apiFetch('/api/workforce/projects', {
        method: 'POST',
        idempotencyKey: activeNonce,
        body: JSON.stringify({
          freelancer_user_id: freelancerId,
          title: title.trim(),
          description: '',
          total_budget: Number(budget) || 0,
          target_completion_date: targetDate,
        }),
      });
      const { is504, data } = await parseApiFetchJson(res);
      if (is504) {
        setError(UNKNOWN_OUTCOME_MSG);
        return;
      }
      if (res.ok) {
        setSubmitNonce('');
        onSuccess(data.message || 'Project created.');
      } else {
        setError(data.detail || 'Failed to create project.');
      }
    } catch (err) {
      setError(
        isUnknownOutcomeError(err)
          ? UNKNOWN_OUTCOME_MSG
          : 'Network error creating project.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <FormLayout
      asModal
      title="Create Freelancer Project"
      subtitle="Establish milestones and agreed payout budget for contracted partners"
      onClose={onClose}
      maxWidth="max-w-md"
    >
      {error && (
        <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold mb-4">
          {error}
        </div>
      )}
      <form onSubmit={handleSubmit} className="space-y-4">
        <FormField label="Contractor / Freelancer" required helpText="Select assigned freelance partner">
          <SelectInput
            value={freelancerId}
            onChange={(e) => setFreelancerId(e.target.value)}
            options={employees.map((emp) => ({
              value: emp.user_id,
              label: `${emp.full_name} (${emp.role})`,
            }))}
          />
        </FormField>

        <FormField label="Project Scope / Title" required helpText="Deliverable overview">
          <TextInput
            type="text"
            required
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Papad Pouch Redesign & Print Files"
          />
        </FormField>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <FormField label="Total Agreed Budget" required helpText="Total contracted sum">
            <MoneyInput
              value={budget}
              onChange={(val) => setBudget(String(val))}
              placeholder="25000"
            />
          </FormField>

          <FormField label="Target Date" helpText="Expected delivery date">
            <DateInput
              value={targetDate}
              onChange={(val) => setTargetDate(val)}
            />
          </FormField>
        </div>

        <FormActions>
          <CancelButton onClick={onClose} />
          <SaveButton
            label={isWriteDisabled ? 'Storage Locked' : isSubmitting ? 'Creating…' : 'Create Project'}
            isLoading={isSubmitting}
            disabled={isWriteDisabled}
            variant="primary"
          />
        </FormActions>
      </form>
    </FormLayout>
  );
};

// Sub-components: Add Milestone Modal
const AddMilestoneModal: React.FC<{
  projectId: string;
  isWriteDisabled: boolean;
  onClose: () => void;
  onSuccess: (msg: string) => void;
}> = ({ projectId, isWriteDisabled, onClose, onSuccess }) => {
  const [title, setTitle] = useState('');
  const [amount, setAmount] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [submitNonce, setSubmitNonce] = useState('');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isWriteDisabled) {
      setError('Persistent Storage Locked: Google Sheets is currently disconnected or initializing.');
      return;
    }
    if (isSubmitting) return;
    const activeNonce = submitNonce || createSubmissionNonce('WF-MS');
    if (!submitNonce) setSubmitNonce(activeNonce);
    setIsSubmitting(true);
    setError('');
    try {
      const res = await apiFetch(`/api/workforce/projects/${projectId}/milestones`, {
        method: 'POST',
        idempotencyKey: activeNonce,
        body: JSON.stringify({
          project_id: projectId,
          title: title.trim(),
          amount: Number(amount) || 0,
          due_date: dueDate,
        }),
      });
      const { is504, data } = await parseApiFetchJson(res);
      if (is504) {
        setError(UNKNOWN_OUTCOME_MSG);
        return;
      }
      if (res.ok) {
        setSubmitNonce('');
        onSuccess(data.message || 'Milestone added.');
      } else {
        setError(data.detail || 'Failed to add milestone.');
      }
    } catch (err) {
      setError(
        isUnknownOutcomeError(err)
          ? UNKNOWN_OUTCOME_MSG
          : 'Network error adding milestone.'
      );
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <FormLayout
      asModal
      title="Add Project Milestone"
      subtitle="Define a stage deliverable and tied disbursement amount"
      onClose={onClose}
      maxWidth="max-w-md"
    >
      {error && (
        <div className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-700 text-xs font-semibold mb-4">
          {error}
        </div>
      )}
      <form onSubmit={handleSubmit} className="space-y-4">
        <FormField label="Milestone Title" required helpText="Specific deliverable for this stage">
          <TextInput
            type="text"
            required
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Initial Packaging Vector Mockups"
          />
        </FormField>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <FormField label="Milestone Payout" required helpText="Amount released upon milestone sign-off">
            <MoneyInput
              value={amount}
              onChange={(val) => setAmount(String(val))}
              placeholder="10000"
            />
          </FormField>

          <FormField label="Target Date" helpText="Expected completion date">
            <DateInput
              value={dueDate}
              onChange={(val) => setDueDate(val)}
            />
          </FormField>
        </div>

        <FormActions>
          <CancelButton onClick={onClose} />
          <SaveButton
            label={isWriteDisabled ? 'Storage Locked' : isSubmitting ? 'Adding…' : 'Add Milestone'}
            isLoading={isSubmitting}
            disabled={isWriteDisabled}
            variant="primary"
          />
        </FormActions>
      </form>
    </FormLayout>
  );
};
