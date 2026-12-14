import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  ActionReceipt,
  AssistantContact,
  BluetoothBridgeStatus,
  BoundedTask,
  CommunicationMessageRecord,
  CommunicationProviderStatus,
  LogisticsPlan,
  LogisticsReadinessBrief,
  OutboundApprovalProposal,
  ReminderItem,
  RuntimeHeartbeatStatusSnapshot,
  ScheduledIdempotencyRecord,
  SecondOpinionResult,
  StandingPermissionPolicy
} from '../types';
import {
  ListChecks,
  Bell,
  FileCheck2,
  ShieldAlert,
  Play,
  StepForward,
  Pause,
  Square,
  Trash2,
  RefreshCw,
  Check,
  X,
  Plus,
  Eye,
  Send,
  Mail,
  MessageSquare,
  Clock,
  Pencil,
  Archive,
  Search,
  UserPlus,
  LogOut,
  CalendarClock,
  AlertTriangle,
  MapPin,
  Users,
  Paperclip,
  Download,
  Smartphone,
  Activity,
  ShieldCheck,
  BookOpen,
  Bluetooth
} from 'lucide-react';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';
import { clearGoogleAccessToken, getGoogleAuthHeaders } from '../lib/googleWorkspaceAuth';
import { GoogleSignInButton } from './GoogleSignInButton';
import { AutonomousLearningPanel } from './AutonomousLearningPanel';

interface GmailSummaryItem {
  id: string;
  threadId: string;
  from: string;
  to: string;
  subject: string;
  date: string;
  snippet: string;
  labelIds: string[];
  unread: boolean;
}

type OperationsSubTab = 'tasks' | 'logistics' | 'reminders' | 'comms' | 'receipts' | 'review' | 'runtime' | 'learning';

const OPS_DRAFT_STORAGE_KEY = 'larua_ops_drafts_v1';

interface StoredOpsDrafts {
  subTab?: OperationsSubTab;
  taskObjective?: string;
  taskMaxSteps?: number;
  reminderInput?: string;
  gmailQuery?: string;
  emailTo?: string;
  emailSubject?: string;
  emailBody?: string;
  emailReplyThreadId?: string;
  emailReplyMessageId?: string;
  smsTo?: string;
  smsBody?: string;
  smsProvider?: 'auto' | 'telegram' | 'android';
  newContactName?: string;
  newContactPhone?: string;
  newContactEmail?: string;
  reviewQuestion?: string;
  reviewContext?: string;
  planTitle?: string;
  planLocation?: string;
  planParticipants?: string;
}

function readStoredOpsDrafts(): StoredOpsDrafts {
  try {
    if (typeof window === 'undefined') return {};
    const raw =
      window.localStorage?.getItem(OPS_DRAFT_STORAGE_KEY) ??
      window.sessionStorage?.getItem(OPS_DRAFT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as StoredOpsDrafts) : {};
  } catch {
    return {};
  }
}

interface BoundedOperationsViewProps {
  onRemindersChanged?: (reminders: ReminderItem[]) => void;
  initialSubTab?: OperationsSubTab;
  openRequestNonce?: number;
  googleUserEmail?: string | null;
  googleAccessToken?: string | null;
  gmailServerConnected?: boolean;
  onGmailServerStatusChange?: (connected: boolean) => void;
  onGoogleSignIn?: () => Promise<void> | void;
  onGoogleSignOut?: () => Promise<void> | void;
  onReviewInChat?: (prompt: string) => void;
}

export const BoundedOperationsView: React.FC<BoundedOperationsViewProps> = ({
  onRemindersChanged,
  initialSubTab = 'tasks',
  openRequestNonce = 0,
  googleUserEmail,
  googleAccessToken,
  gmailServerConnected,
  onGmailServerStatusChange,
  onGoogleSignIn,
  onGoogleSignOut,
  onReviewInChat
}) => {
  const initialDrafts = useRef<StoredOpsDrafts>(readStoredOpsDrafts()).current;
  const lastOpenNonceRef = useRef<number>(openRequestNonce);

  const [subTab, setSubTab] = useState<OperationsSubTab>(() =>
    openRequestNonce > 0 ? initialSubTab : initialDrafts.subTab || initialSubTab
  );

  useEffect(() => {
    if (openRequestNonce > 0 && openRequestNonce !== lastOpenNonceRef.current) {
      lastOpenNonceRef.current = openRequestNonce;
      setSubTab(initialSubTab);
    }
  }, [initialSubTab, openRequestNonce]);

  // Bounded Tasks state
  const [tasks, setTasks] = useState<BoundedTask[]>([]);
  const [taskObjective, setTaskObjective] = useState(initialDrafts.taskObjective || '');
  const [taskMaxSteps, setTaskMaxSteps] = useState(
    typeof initialDrafts.taskMaxSteps === 'number' ? initialDrafts.taskMaxSteps : 4
  );
  const [isCreatingTask, setIsCreatingTask] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [taskError, setTaskError] = useState<string | null>(null);

  // Reminders state
  const [reminders, setReminders] = useState<ReminderItem[]>([]);
  const [reminderInput, setReminderInput] = useState(initialDrafts.reminderInput || '');
  const [isCreatingReminder, setIsCreatingReminder] = useState(false);
  const [isRunningTick, setIsRunningTick] = useState(false);
  const [reminderError, setReminderError] = useState<string | null>(null);
  const [editingReminderId, setEditingReminderId] = useState<string | null>(null);
  const [editReminderTitle, setEditReminderTitle] = useState('');
  const [editReminderDueAt, setEditReminderDueAt] = useState('');

  // Communications (Email & SMS) state
  const [commsStatus, setCommsStatus] = useState<CommunicationProviderStatus | null>(null);
  const [contacts, setContacts] = useState<AssistantContact[]>([]);
  const [commHistory, setCommHistory] = useState<CommunicationMessageRecord[]>([]);
  const [gmailQuery, setGmailQuery] = useState(initialDrafts.gmailQuery || '');
  const [gmailMessages, setGmailMessages] = useState<GmailSummaryItem[]>([]);
  const [isLoadingGmail, setIsLoadingGmail] = useState(false);
  const [gmailError, setGmailError] = useState<string | null>(null);
  const [selectedThreadMessages, setSelectedThreadMessages] = useState<
    Array<{
      id: string;
      threadId: string;
      from: string;
      to: string;
      subject: string;
      date: string;
      bodyText: string;
      messageIdHeader?: string;
      attachments?: Array<{ filename: string; mimeType: string; size: number; attachmentId?: string }>;
    }>
  >([]);
  const [emailTo, setEmailTo] = useState(initialDrafts.emailTo || '');
  const [emailSubject, setEmailSubject] = useState(initialDrafts.emailSubject || '');
  const [emailBody, setEmailBody] = useState(initialDrafts.emailBody || '');
  const [emailReplyThreadId, setEmailReplyThreadId] = useState<string | undefined>(
    initialDrafts.emailReplyThreadId
  );
  const [emailReplyMessageId, setEmailReplyMessageId] = useState<string | undefined>(
    initialDrafts.emailReplyMessageId
  );
  const [emailAttachments, setEmailAttachments] = useState<
    Array<{ filename: string; mimeType: string; dataBase64: string; size: number }>
  >([]);
  const [downloadingAttachmentKey, setDownloadingAttachmentKey] = useState<string | null>(null);
  const [isSendingEmail, setIsSendingEmail] = useState(false);
  const [emailFeedback, setEmailFeedback] = useState<string | null>(null);

  // SMS, Android Companion & Contact state
  const [smsTo, setSmsTo] = useState(initialDrafts.smsTo || '');
  const [smsBody, setSmsBody] = useState(initialDrafts.smsBody || '');
  const [smsProvider, setSmsProvider] = useState<'auto' | 'telegram' | 'android'>(
    initialDrafts.smsProvider === 'telegram' || initialDrafts.smsProvider === 'android'
      ? initialDrafts.smsProvider
      : 'auto'
  );
  const smsBodyInputRef = useRef<HTMLTextAreaElement>(null);
  const [isSendingSms, setIsSendingSms] = useState(false);
  const [smsFeedback, setSmsFeedback] = useState<string | null>(null);
  const [isPollingTelegram, setIsPollingTelegram] = useState(false);
  const [isRegisteringWebhook, setIsRegisteringWebhook] = useState(false);
  const [telegramFeedback, setTelegramFeedback] = useState<string | null>(null);
  const [showTelegramConfigForm, setShowTelegramConfigForm] = useState(false);
  const [telegramTokenInput, setTelegramTokenInput] = useState('');
  const [telegramChatIdInput, setTelegramChatIdInput] = useState('');
  const [isSavingTelegram, setIsSavingTelegram] = useState(false);

  const handleSaveTelegramConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!telegramTokenInput.trim() && !telegramChatIdInput.trim()) return;
    setIsSavingTelegram(true);
    setTelegramFeedback(null);
    try {
      const res = await fetch('/api/comms/telegram/configure', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          botToken: telegramTokenInput.trim() || undefined,
          defaultChatId: telegramChatIdInput.trim() || undefined
        })
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        setTelegramFeedback('Telegram successfully configured and activated!');
        setTelegramTokenInput('');
        setTelegramChatIdInput('');
        setShowTelegramConfigForm(false);
        await loadCommsOverview();
      } else {
        setTelegramFeedback(data?.error || 'Failed to save Telegram configuration.');
      }
    } catch {
      setTelegramFeedback('Network error while saving Telegram config.');
    } finally {
      setIsSavingTelegram(false);
    }
  };
  const [pairingDeviceName, setPairingDeviceName] = useState('');
  const [pairingPhone, setPairingPhone] = useState('');
  const [isPairingAndroid, setIsPairingAndroid] = useState(false);
  const [pairingResult, setPairingResult] = useState<{ pin: string; expiresAt: string; instructions: string } | null>(null);
  const [androidFeedback, setAndroidFeedback] = useState<string | null>(null);
  const [revokingDeviceId, setRevokingDeviceId] = useState<string | null>(null);
  const [bluetoothStatus, setBluetoothStatus] = useState<BluetoothBridgeStatus | null>(null);
  const [isLoadingBluetooth, setIsLoadingBluetooth] = useState(false);
  const [isRunningWebBle, setIsRunningWebBle] = useState(false);
  const [isQueueingBtJob, setIsQueueingBtJob] = useState(false);
  const [btScanNameFilter, setBtScanNameFilter] = useState('');
  const [btFeedback, setBtFeedback] = useState<string | null>(null);
  const [btBrowserToken, setBtBrowserToken] = useState<string>(() => {
    try {
      return typeof window !== 'undefined'
        ? window.localStorage?.getItem('larua_web_bt_companion_token') || ''
        : '';
    } catch {
      return '';
    }
  });
  const [pendingCommsPreview, setPendingCommsPreview] = useState<OutboundApprovalProposal | null>(null);
  const [isLoadingCommsPreview, setIsLoadingCommsPreview] = useState(false);
  const [newContactName, setNewContactName] = useState(initialDrafts.newContactName || '');
  const [newContactPhone, setNewContactPhone] = useState(initialDrafts.newContactPhone || '');
  const [newContactEmail, setNewContactEmail] = useState(initialDrafts.newContactEmail || '');
  const [isSavingContact, setIsSavingContact] = useState(false);

  const isGmailConnected = Boolean(
    googleAccessToken || commsStatus?.gmail?.sessionConnected || gmailServerConnected
  );

  // Action Receipts state
  const [receipts, setReceipts] = useState<ActionReceipt[]>([]);
  const [receiptFilter, setReceiptFilter] = useState<string>('all');
  const [isLoadingReceipts, setIsLoadingReceipts] = useState(false);

  // Second Opinion state
  const [reviewQuestion, setReviewQuestion] = useState(initialDrafts.reviewQuestion || '');
  const [reviewContext, setReviewContext] = useState(initialDrafts.reviewContext || '');
  const [reviewPreview, setReviewPreview] = useState<{
    redactedQuestion: string;
    redactedContext: string;
    hadSecretsRedacted: boolean;
  } | null>(null);
  const [reviewResult, setReviewResult] = useState<SecondOpinionResult | null>(null);
  const [isLoadingReview, setIsLoadingReview] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);

  // Logistics state
  const [logisticsPlans, setLogisticsPlans] = useState<LogisticsPlan[]>([]);
  const [logisticsBrief, setLogisticsBrief] = useState<LogisticsReadinessBrief | null>(null);
  const [planTitle, setPlanTitle] = useState(initialDrafts.planTitle || '');
  const [planTargetAt, setPlanTargetAt] = useState('');
  const [planLocation, setPlanLocation] = useState(initialDrafts.planLocation || '');
  const [planParticipants, setPlanParticipants] = useState(initialDrafts.planParticipants || '');
  const [planAutoReminders, setPlanAutoReminders] = useState(true);
  const [isCreatingPlan, setIsCreatingPlan] = useState(false);
  const [isScanningLogistics, setIsScanningLogistics] = useState(false);
  const [busyPlanId, setBusyPlanId] = useState<string | null>(null);
  const [logisticsError, setLogisticsError] = useState<string | null>(null);

  // Persist non-secret drafts in browser localStorage so reloads, restarts, or tab switches never lose inputs
  useEffect(() => {
    try {
      if (typeof window === 'undefined') return;
      const payload: StoredOpsDrafts = {
        subTab,
        taskObjective,
        taskMaxSteps,
        reminderInput,
        gmailQuery,
        emailTo,
        emailSubject,
        emailBody,
        emailReplyThreadId,
        emailReplyMessageId,
        smsTo,
        smsBody,
        smsProvider,
        newContactName,
        newContactPhone,
        newContactEmail,
        reviewQuestion,
        reviewContext,
        planTitle,
        planLocation,
        planParticipants
      };
      const serialized = JSON.stringify(payload);
      window.localStorage?.setItem(OPS_DRAFT_STORAGE_KEY, serialized);
      window.sessionStorage?.setItem(OPS_DRAFT_STORAGE_KEY, serialized);
    } catch {}
  }, [
    subTab,
    taskObjective,
    taskMaxSteps,
    reminderInput,
    gmailQuery,
    emailTo,
    emailSubject,
    emailBody,
    emailReplyThreadId,
    emailReplyMessageId,
    smsTo,
    smsBody,
    smsProvider,
    newContactName,
    newContactPhone,
    newContactEmail,
    reviewQuestion,
    reviewContext,
    planTitle,
    planLocation,
    planParticipants
  ]);

  // Runtime Heartbeat, Policy & Durable Task Ledger state
  const [heartbeatStatus, setHeartbeatStatus] = useState<RuntimeHeartbeatStatusSnapshot | null>(null);
  const [idempotencyRecords, setIdempotencyRecords] = useState<ScheduledIdempotencyRecord[]>([]);
  const [standingPolicy, setStandingPolicy] = useState<StandingPermissionPolicy | null>(null);
  const [isLoadingRuntime, setIsLoadingRuntime] = useState(false);
  const [isRunningHeartbeatTick, setIsRunningHeartbeatTick] = useState(false);
  const [isSavingPolicy, setIsSavingPolicy] = useState(false);
  const [runtimeFeedback, setRuntimeFeedback] = useState<string | null>(null);
  const [expandedLedgerTaskId, setExpandedLedgerTaskId] = useState<string | null>(null);
  const [taskAnswerDrafts, setTaskAnswerDrafts] = useState<Record<string, string>>({});
  const [isSubmittingAnswerKey, setIsSubmittingAnswerKey] = useState<string | null>(null);

  const loadTasks = useCallback(async () => {
    try {
      const res = await fetch('/api/tasks', { headers: getLaruaAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.tasks)) setTasks(data.tasks);
      }
    } catch {
      // ignore transient errors
    }
  }, []);

  const loadReminders = useCallback(async () => {
    try {
      const res = await fetch('/api/reminders', { headers: getLaruaAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.reminders)) {
          setReminders(data.reminders);
          onRemindersChanged?.(data.reminders);
        }
      }
    } catch {
      // ignore transient errors
    }
  }, [onRemindersChanged]);

  const loadReceipts = useCallback(async () => {
    setIsLoadingReceipts(true);
    try {
      const res = await fetch('/api/receipts?limit=100', { headers: getLaruaAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.receipts)) setReceipts(data.receipts);
      }
    } finally {
      setIsLoadingReceipts(false);
    }
  }, []);

  const loadBluetoothStatus = useCallback(async () => {
    setIsLoadingBluetooth(true);
    try {
      const res = await fetch('/api/comms/android/bluetooth/status', {
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      if (res.ok) {
        const data = await res.json();
        if (data?.success) {
          setBluetoothStatus(data);
        }
      }
    } catch {
      // ignore transient errors
    } finally {
      setIsLoadingBluetooth(false);
    }
  }, []);

  const loadCommsOverview = useCallback(async () => {
    try {
      const headers = getLaruaAuthHeaders(getGoogleAuthHeaders());
      const [statusRes, contactsRes, histRes] = await Promise.all([
        fetch('/api/comms/status', { credentials: 'include', headers }),
        fetch('/api/comms/contacts', { credentials: 'include', headers }),
        fetch('/api/comms/history?limit=30', { credentials: 'include', headers }),
        loadBluetoothStatus()
      ]);
      if (statusRes.ok) {
        const sData = await statusRes.json();
        setCommsStatus({
          gmail: sData.gmail,
          sms: sData.sms,
          telegram: sData.telegram,
          androidCompanion: sData.androidCompanion,
          gasRelay: sData.gasRelay
        });
        if (typeof sData.gmail?.sessionConnected === 'boolean') {
          onGmailServerStatusChange?.(sData.gmail.sessionConnected);
        }
      }
      if (contactsRes.ok) {
        const cData = await contactsRes.json();
        if (Array.isArray(cData.contacts)) setContacts(cData.contacts);
      }
      if (histRes.ok) {
        const hData = await histRes.json();
        if (Array.isArray(hData.messages)) setCommHistory(hData.messages);
      }
    } catch {
      // ignore transient load failures
    }
  }, [loadBluetoothStatus, onGmailServerStatusChange]);

  const loadGmailInbox = useCallback(async () => {
    if (!isGmailConnected && !commsStatus?.gasRelay?.configured) {
      setGmailMessages([]);
      return;
    }
    setIsLoadingGmail(true);
    setGmailError(null);
    try {
      const headers = getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' }));
      const qs = gmailQuery.trim() ? `?q=${encodeURIComponent(gmailQuery.trim())}` : '';
      const [res] = await Promise.all([
        fetch(`/api/comms/email/messages${qs}`, {
          credentials: 'include',
          headers: getLaruaAuthHeaders(getGoogleAuthHeaders())
        }),
        fetch('/api/comms/email/sync', {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({ query: gmailQuery.trim() || 'in:inbox', maxResults: 10 })
        }).catch(() => null)
      ]);
      const data = await res.json();
      if (res.status === 401 || data.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
        onGmailServerStatusChange?.(false);
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Unable to load Gmail inbox');
      }
      setGmailMessages(Array.isArray(data.messages) ? data.messages : []);
    } catch (err: any) {
      setGmailError(err?.message || 'Failed to read Gmail inbox');
    } finally {
      setIsLoadingGmail(false);
    }
  }, [isGmailConnected, commsStatus?.gasRelay?.configured, gmailQuery, onGmailServerStatusChange]);

  const loadLogistics = useCallback(async () => {
    try {
      const res = await fetch('/api/logistics/plans', { headers: getLaruaAuthHeaders() });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data.plans)) setLogisticsPlans(data.plans);
        if (data.brief) setLogisticsBrief(data.brief);
      }
    } catch {
      // ignore transient errors
    }
  }, []);

  const loadRuntimeAndPolicy = useCallback(async () => {
    setIsLoadingRuntime(true);
    try {
      const [hbRes, polRes] = await Promise.all([
        fetch('/api/runtime/heartbeat/status', { headers: getLaruaAuthHeaders() }),
        fetch('/api/runtime/policy', { headers: getLaruaAuthHeaders() })
      ]);
      if (hbRes.ok) {
        const hbData = await hbRes.json();
        if (hbData.status) setHeartbeatStatus(hbData.status);
        if (Array.isArray(hbData.idempotencyRecords)) setIdempotencyRecords(hbData.idempotencyRecords);
      }
      if (polRes.ok) {
        const polData = await polRes.json();
        if (polData.policy) setStandingPolicy(polData.policy);
      }
    } catch {
      // ignore transient errors
    } finally {
      setIsLoadingRuntime(false);
    }
  }, []);

  useEffect(() => {
    loadTasks();
    loadLogistics();
    loadReminders();
    loadReceipts();
    loadCommsOverview();
    loadRuntimeAndPolicy();
  }, [loadTasks, loadLogistics, loadReminders, loadReceipts, loadCommsOverview, loadRuntimeAndPolicy]);

  useEffect(() => {
    const onRuntimeUpdate = () => {
      void loadTasks();
      void loadReminders();
      void loadReceipts();
      void loadLogistics();
      void loadRuntimeAndPolicy();
    };
    window.addEventListener('larua-runtime-update', onRuntimeUpdate);
    return () => window.removeEventListener('larua-runtime-update', onRuntimeUpdate);
  }, [loadTasks, loadReminders, loadReceipts, loadLogistics, loadRuntimeAndPolicy]);

  useEffect(() => {
    if (subTab === 'comms' && (isGmailConnected || commsStatus?.gasRelay?.configured)) {
      loadGmailInbox();
    }
  }, [subTab, isGmailConnected, commsStatus?.gasRelay?.configured, loadGmailInbox]);

  // --- Bounded Task handlers ---
  const createBoundedTaskFromUi = async (autoRun: boolean) => {
    if (!taskObjective.trim() || isCreatingTask) return;
    setIsCreatingTask(true);
    setTaskError(null);
    try {
      const res = await fetch('/api/tasks', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ objective: taskObjective.trim(), maxSteps: taskMaxSteps, autoRun })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to create task');
      setTaskObjective('');
      await Promise.all([loadTasks(), loadReceipts()]);
    } catch (err: any) {
      setTaskError(err?.message || 'Unable to create bounded task');
    } finally {
      setIsCreatingTask(false);
    }
  };

  const handleCreateTask = async (e: React.FormEvent) => {
    e.preventDefault();
    await createBoundedTaskFromUi(true);
  };

  const handleStepTask = async (taskId: string, approveStepId?: string) => {
    setBusyTaskId(taskId);
    setTaskError(null);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/step`, {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(approveStepId ? { approveStepId } : {})
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to run step');
      await Promise.all([loadTasks(), loadReceipts()]);
    } catch (err: any) {
      setTaskError(err?.message || 'Step failed');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleRunTaskToBoundary = async (taskId: string) => {
    setBusyTaskId(taskId);
    setTaskError(null);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/run`, {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to run task');
      await Promise.all([loadTasks(), loadReceipts()]);
    } catch (err: any) {
      setTaskError(err?.message || 'Task run failed');
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleControlTask = async (taskId: string, action: 'pause' | 'resume' | 'stop') => {
    setBusyTaskId(taskId);
    try {
      await fetch(`/api/tasks/${encodeURIComponent(taskId)}/control`, {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action })
      });
      await loadTasks();
    } finally {
      setBusyTaskId(null);
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    setBusyTaskId(taskId);
    try {
      await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
        method: 'DELETE',
        headers: getLaruaAuthHeaders()
      });
      await loadTasks();
    } finally {
      setBusyTaskId(null);
    }
  };

  // --- Reminder handlers ---
  const handleCreateReminder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reminderInput.trim() || isCreatingReminder) return;
    setIsCreatingReminder(true);
    setReminderError(null);
    try {
      const res = await fetch('/api/reminders', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          text: reminderInput.trim(),
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          utcOffsetMinutes: new Date().getTimezoneOffset()
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to schedule reminder');
      setReminderInput('');
      await Promise.all([loadReminders(), loadReceipts()]);
    } catch (err: any) {
      setReminderError(err?.message || 'Unable to parse reminder');
    } finally {
      setIsCreatingReminder(false);
    }
  };

  const handleRunMonitorTick = async () => {
    setIsRunningTick(true);
    try {
      await fetch('/api/reminders/monitor-tick', {
        method: 'POST',
        headers: getLaruaAuthHeaders()
      });
      await Promise.all([loadReminders(), loadReceipts()]);
    } finally {
      setIsRunningTick(false);
    }
  };

  const handleUpdateReminder = async (id: string, status: ReminderItem['status']) => {
    await fetch(`/api/reminders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ status })
    });
    await Promise.all([loadReminders(), loadReceipts()]);
  };

  const handleSnoozeReminder = async (id: string, snoozeMinutes: number = 15) => {
    await fetch(`/api/reminders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ snoozeMinutes })
    });
    await Promise.all([loadReminders(), loadReceipts()]);
  };

  const handleStartEditReminder = (r: ReminderItem) => {
    setEditingReminderId(r.id);
    setEditReminderTitle(r.title);
    const localIso = new Date(Date.parse(r.dueAt) - new Date().getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
    setEditReminderDueAt(localIso);
  };

  const handleSaveReminderEdit = async (id: string) => {
    if (!editReminderTitle.trim()) return;
    const dueIso = editReminderDueAt ? new Date(editReminderDueAt).toISOString() : undefined;
    await fetch(`/api/reminders/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        title: editReminderTitle.trim(),
        ...(dueIso && !Number.isNaN(Date.parse(dueIso)) ? { dueAt: dueIso } : {})
      })
    });
    setEditingReminderId(null);
    await Promise.all([loadReminders(), loadReceipts()]);
  };

  const handleDeleteReminder = async (id: string) => {
    await fetch(`/api/reminders/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: getLaruaAuthHeaders()
    });
    await Promise.all([loadReminders(), loadReceipts()]);
  };

  // --- Communications handlers ---
  const handleReadThread = async (threadId: string) => {
    setGmailError(null);
    try {
      const res = await fetch(`/api/comms/email/thread/${encodeURIComponent(threadId)}`, {
        credentials: 'include',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders())
      });
      const data = await res.json();
      if (res.status === 401 || data.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
        onGmailServerStatusChange?.(false);
      }
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to read thread');
      setSelectedThreadMessages(Array.isArray(data.messages) ? data.messages : []);
    } catch (err: any) {
      setGmailError(err?.message || 'Failed to read Gmail thread');
    }
  };

  const handleDownloadEmailAttachment = async (
    messageId: string,
    att: { filename: string; mimeType: string; attachmentId?: string }
  ) => {
    if (!att.attachmentId) return;
    const key = `${messageId}:${att.attachmentId}`;
    setDownloadingAttachmentKey(key);
    setGmailError(null);
    try {
      const res = await fetch(
        `/api/comms/email/attachment/${encodeURIComponent(messageId)}/${encodeURIComponent(att.attachmentId)}`,
        {
          credentials: 'include',
          headers: getLaruaAuthHeaders(getGoogleAuthHeaders())
        }
      );
      const data = await res.json();
      if (res.status === 401 || data.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
        onGmailServerStatusChange?.(false);
      }
      if (!res.ok || !data.success || !data.dataBase64) {
        throw new Error(data.error || 'Failed to download attachment');
      }
      const binary = atob(data.dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const blob = new Blob([bytes], { type: att.mimeType || 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = att.filename || 'attachment';
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setGmailError(err?.message || 'Failed to download attachment');
    } finally {
      setDownloadingAttachmentKey(null);
    }
  };

  const handleSelectEmailFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (files.length === 0) return;
    const maxAllowed = 5 - emailAttachments.length;
    if (maxAllowed <= 0) {
      setEmailFeedback('Maximum 5 attachments per email.');
      return;
    }
    const next: Array<{ filename: string; mimeType: string; dataBase64: string; size: number }> = [];
    for (const file of files.slice(0, maxAllowed)) {
      if (file.size > 10 * 1024 * 1024) {
        setEmailFeedback(`Skipped "${file.name}" (exceeds 10MB limit).`);
        continue;
      }
      const dataBase64 = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = String(reader.result || '');
          const commaIdx = result.indexOf(',');
          resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
        };
        reader.onerror = () => reject(new Error(`Failed to read ${file.name}`));
        reader.readAsDataURL(file);
      });
      next.push({
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        dataBase64,
        size: file.size
      });
    }
    if (next.length > 0) {
      setEmailAttachments((prev) => [...prev, ...next].slice(0, 5));
    }
  };

  const handleOrganizeEmail = async (
    messageId: string,
    operation: 'mark_read' | 'mark_unread' | 'archive' | 'trash'
  ) => {
    setGmailError(null);
    setEmailFeedback(null);
    try {
      const res = await fetch('/api/comms/email/organize', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({ messageId, operation })
      });
      const data = await res.json();
      if (res.status === 401 || data.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
        onGmailServerStatusChange?.(false);
      }
      if (!res.ok || !data.success) throw new Error(data.error || 'Organize failed');
      if (operation === 'trash') {
        setEmailFeedback('Moved message to Gmail Trash.');
      }
      await Promise.all([loadGmailInbox(), loadReceipts()]);
    } catch (err: any) {
      setGmailError(err?.message || 'Organize failed');
    }
  };

  const handleDraftEmail = async () => {
    if (!emailTo.trim() || !emailBody.trim() || isSendingEmail) return;
    setIsSendingEmail(true);
    setEmailFeedback(null);
    const idempotencyKey = `ui_draft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      const res = await fetch('/api/comms/email/draft', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({
          to: emailTo.trim(),
          subject: emailSubject.trim(),
          body: emailBody.trim(),
          threadId: emailReplyThreadId,
          inReplyTo: emailReplyMessageId,
          attachments:
            emailAttachments.length > 0
              ? emailAttachments.map(({ filename, mimeType, dataBase64 }) => ({
                  filename,
                  mimeType,
                  dataBase64
                }))
              : undefined,
          idempotencyKey
        })
      });
      const data = await res.json();
      if (res.status === 401 || data.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
        onGmailServerStatusChange?.(false);
      }
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to save draft');
      setEmailFeedback(`Saved Gmail draft via ${data.executionPath || 'direct_gmail_api'} (ID: ${data.providerMessageId || 'ok'}).`);
      await Promise.all([loadCommsOverview(), loadReceipts()]);
    } catch (err: any) {
      setEmailFeedback(err?.message || 'Failed to save Gmail draft');
    } finally {
      setIsSendingEmail(false);
    }
  };

  const requestSendPreview = async (channel: 'email' | 'sms') => {
    const toVal = channel === 'email' ? emailTo.trim() : smsTo.trim();
    const bodyVal = channel === 'email' ? emailBody.trim() : smsBody.trim();
    if (!toVal || !bodyVal || isLoadingCommsPreview) return;
    setIsLoadingCommsPreview(true);
    if (channel === 'email') {
      setEmailFeedback(null);
      setGmailError(null);
    } else {
      setSmsFeedback(null);
    }
    const chosenProvider = smsProvider === 'auto' ? undefined : smsProvider;
    try {
      const res = await fetch('/api/comms/preview-context', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({
          channel,
          action: channel === 'email' && emailReplyThreadId ? 'reply' : 'send',
          to: toVal,
          subject: channel === 'email' ? emailSubject.trim() || '(No Subject)' : undefined,
          body: bodyVal,
          threadId: channel === 'email' ? emailReplyThreadId : undefined,
          inReplyTo: channel === 'email' ? emailReplyMessageId : undefined,
          attachments:
            channel === 'email' && emailAttachments.length > 0
              ? emailAttachments.map((a) => a.filename)
              : undefined,
          ...(channel === 'sms' && chosenProvider ? { provider: chosenProvider } : {})
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success || !data.preview) {
        throw new Error(data.error || data.message || 'Unable to build send preview');
      }
      const p = data.preview;
      setPendingCommsPreview({
        id: `ui_prev_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        channel: p.channel,
        action: p.action,
        exactParams: {
          ...p.exactParams,
          ...(channel === 'email' && emailAttachments.length > 0
            ? {
                attachmentPayloads: emailAttachments.map(({ filename, mimeType, dataBase64 }) => ({
                  filename,
                  mimeType,
                  dataBase64
                }))
              }
            : {}),
          ...(channel === 'sms' && chosenProvider ? { provider: chosenProvider } : {})
        },
        contextUsed: p.contextUsed,
        safety: p.safety,
        status: 'pending_approval',
        createdAt: new Date().toISOString()
      });
    } catch (err: any) {
      if (channel === 'email') {
        setEmailFeedback(err?.message || 'Failed to prepare email review');
      } else {
        setSmsFeedback(err?.message || 'Failed to prepare SMS review');
      }
    } finally {
      setIsLoadingCommsPreview(false);
    }
  };

  const handleSendEmailDirect = async (confirmedProposal?: OutboundApprovalProposal) => {
    const targetTo = confirmedProposal
      ? confirmedProposal.exactParams.resolvedRecipient || confirmedProposal.exactParams.to
      : emailTo.trim();
    const targetSubject = confirmedProposal
      ? confirmedProposal.exactParams.subject || '(No Subject)'
      : emailSubject.trim() || '(No Subject)';
    const targetBody = confirmedProposal ? confirmedProposal.exactParams.body : emailBody.trim();
    const targetThreadId = confirmedProposal ? confirmedProposal.exactParams.threadId : emailReplyThreadId;
    const targetInReplyTo = confirmedProposal ? confirmedProposal.exactParams.inReplyTo : emailReplyMessageId;
    const targetAttachments = confirmedProposal
      ? confirmedProposal.exactParams.attachmentPayloads
      : emailAttachments.length > 0
      ? emailAttachments.map(({ filename, mimeType, dataBase64 }) => ({ filename, mimeType, dataBase64 }))
      : undefined;
    if (!targetTo || !targetBody || isSendingEmail) return;
    setIsSendingEmail(true);
    setEmailFeedback(null);
    setGmailError(null);
    const idempotencyKey =
      confirmedProposal?.id || `ui_email_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      const res = await fetch('/api/comms/email/send', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({
          to: targetTo,
          subject: targetSubject,
          body: targetBody,
          threadId: targetThreadId,
          inReplyTo: targetInReplyTo,
          attachments: targetAttachments,
          idempotencyKey
        })
      });
      const data = await res.json();
      if (res.status === 401 || data.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
        onGmailServerStatusChange?.(false);
      }
      if (!res.ok || !data.success) throw new Error(data.error || 'Send failed');
      setPendingCommsPreview(null);
      setEmailTo('');
      setEmailSubject('');
      setEmailBody('');
      setEmailReplyThreadId(undefined);
      setEmailReplyMessageId(undefined);
      setEmailAttachments([]);
      setEmailFeedback(
        `Email accepted by provider via ${data.executionPath || 'direct_gmail_api'} (state: ${data.deliveryState || 'provider_accepted'}, ID: ${data.providerMessageId || 'accepted'}; final recipient inbox delivery unverified).`
      );
      await Promise.all([loadGmailInbox(), loadCommsOverview(), loadReceipts()]);
    } catch (err: any) {
      setEmailFeedback(err?.message || 'Gmail send failed');
    } finally {
      setIsSendingEmail(false);
    }
  };

  const confirmAndSendSms = async (confirmedProposal?: OutboundApprovalProposal) => {
    const targetTo = confirmedProposal
      ? confirmedProposal.exactParams.resolvedRecipient || confirmedProposal.exactParams.to
      : smsTo.trim();
    const targetBody = confirmedProposal ? confirmedProposal.exactParams.body : smsBody.trim();
    const targetProvider =
      confirmedProposal?.exactParams.provider ?? (smsProvider === 'auto' ? undefined : smsProvider);
    if (!targetTo || !targetBody || isSendingSms) return;
    setIsSendingSms(true);
    setSmsFeedback(null);
    const idempotencyKey =
      confirmedProposal?.id || `ui_sms_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      const res = await fetch('/api/comms/sms/send', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          to: targetTo,
          body: targetBody,
          ...(targetProvider ? { provider: targetProvider } : {}),
          idempotencyKey
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'SMS send failed');
      setPendingCommsPreview(null);
      setSmsBody('');
      const st = data.deliveryState || data.messageRecord?.deliveryState || data.status || 'queued';
      setSmsFeedback(
        `SMS ${st} via ${data.executionPath || 'android_companion'} (verified: ${data.deliveryVerified ? 'yes' : 'no'}, ID: ${data.providerMessageId || 'pending'}).`
      );
      await Promise.all([loadCommsOverview(), loadReceipts()]);
    } catch (err: any) {
      setSmsFeedback(err?.message || 'SMS send failed');
      await Promise.all([loadCommsOverview(), loadReceipts()]);
    } finally {
      setIsSendingSms(false);
    }
  };

  const handleSendSms = async (e: React.FormEvent) => {
    e.preventDefault();
    await confirmAndSendSms();
  };

  const handleRefreshSmsStatus = async (recordId: string) => {
    try {
      await fetch(`/api/comms/sms/${encodeURIComponent(recordId)}/refresh-status`, {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      await loadCommsOverview();
    } catch {}
  };

  const handlePollTelegram = async () => {
    if (isPollingTelegram) return;
    setIsPollingTelegram(true);
    setTelegramFeedback(null);
    try {
      const res = await fetch('/api/comms/telegram/poll', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Telegram poll blocked or unconfigured');
      }
      const receivedCount = Array.isArray(data.received) ? data.received.length : 0;
      const ignoredCount = typeof data.ignoredUnauthorized === 'number' ? data.ignoredUnauthorized : 0;
      setTelegramFeedback(
        receivedCount > 0
          ? `Synced ${receivedCount} new Telegram message${receivedCount === 1 ? '' : 's'}.${ignoredCount > 0 ? ` (${ignoredCount} non-allowlisted ignored)` : ''}`
          : `No new Telegram messages.${ignoredCount > 0 ? ` (${ignoredCount} non-allowlisted ignored)` : ''}`
      );
      await loadCommsOverview();
    } catch (err: any) {
      setTelegramFeedback(err?.message || 'Unable to poll Telegram');
    } finally {
      setIsPollingTelegram(false);
    }
  };

  const handleRegisterTelegramWebhook = async () => {
    if (isRegisteringWebhook) return;
    setIsRegisteringWebhook(true);
    setTelegramFeedback(null);
    try {
      const res = await fetch('/api/comms/telegram/webhook/register', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({})
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Unable to register HTTPS webhook');
      }
      setTelegramFeedback(
        data.pollingFallback
          ? data.message || 'Activated HTTPS polling instead of webhook on preview host.'
          : `Telegram HTTPS webhook registered: ${data.webhookUrl || 'active'}`
      );
      await loadCommsOverview();
    } catch (err: any) {
      setTelegramFeedback(err?.message || 'Unable to register Telegram webhook');
    } finally {
      setIsRegisteringWebhook(false);
    }
  };

  const handleGenerateAndroidPin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isPairingAndroid) return;
    setIsPairingAndroid(true);
    setAndroidFeedback(null);
    try {
      const res = await fetch('/api/comms/android/pair', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name: pairingDeviceName.trim() || undefined,
          phoneNumber: pairingPhone.trim() || undefined
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to generate pairing PIN');
      setPairingResult({
        pin: data.pin,
        expiresAt: data.expiresAt,
        instructions: data.instructions
      });
      setPairingDeviceName('');
      setPairingPhone('');
      await loadReceipts();
    } catch (err: any) {
      setAndroidFeedback(err?.message || 'Failed to generate Android pairing PIN');
    } finally {
      setIsPairingAndroid(false);
    }
  };

  const handleRevokeAndroidDevice = async (deviceId: string) => {
    if (revokingDeviceId) return;
    setRevokingDeviceId(deviceId);
    setAndroidFeedback(null);
    try {
      const res = await fetch(`/api/comms/android/devices/${encodeURIComponent(deviceId)}/revoke`, {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders()
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to revoke device');
      setAndroidFeedback('Revoked Android companion device.');
      await Promise.all([loadCommsOverview(), loadReceipts()]);
    } catch (err: any) {
      setAndroidFeedback(err?.message || 'Failed to revoke Android device');
    } finally {
      setRevokingDeviceId(null);
    }
  };

  const ensureBrowserCompanionToken = async (): Promise<string> => {
    if (btBrowserToken) return btBrowserToken;
    const pairRes = await fetch('/api/comms/android/pair', {
      method: 'POST',
      credentials: 'include',
      headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ name: 'Android Chrome Web Bluetooth' })
    });
    const pairData = await pairRes.json();
    if (!pairRes.ok || !pairData.success || !pairData.pin) {
      throw new Error(pairData.error || 'Failed to start companion pairing session');
    }
    const completeRes = await fetch('/api/comms/android/pair/complete', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pin: pairData.pin,
        deviceName: 'Android Chrome Web Bluetooth',
        appVersion: 'web-bluetooth-1.0',
        capabilities: ['bluetooth_scan', 'bluetooth_gatt', 'web_bluetooth']
      })
    });
    const completeData = await completeRes.json();
    if (!completeRes.ok || !completeData.success || !completeData.deviceToken) {
      throw new Error(completeData.error || 'Failed to complete companion pairing');
    }
    const token = String(completeData.deviceToken);
    setBtBrowserToken(token);
    try {
      window.localStorage?.setItem('larua_web_bt_companion_token', token);
    } catch {}
    return token;
  };

  const handleRunWebBluetoothDiscovery = async () => {
    if (isRunningWebBle) return;
    setBtFeedback(null);
    const navBt = typeof navigator !== 'undefined' ? (navigator as any).bluetooth : undefined;
    if (!navBt || typeof navBt.requestDevice !== 'function') {
      setBtFeedback(
        'Web Bluetooth is unavailable in this browser. Open LARUA in Chrome on your Android phone (HTTPS) or use the Android Kotlin companion app.'
      );
      return;
    }

    setIsRunningWebBle(true);
    try {
      const device = await navBt.requestDevice({
        acceptAllDevices: true,
        optionalServices: [
          'generic_access',
          'generic_attribute',
          'device_information',
          'battery_service',
          'heart_rate',
          'environmental_sensing'
        ]
      });

      const gattServices: any[] = [];
      let server: any = null;
      if (device?.gatt && typeof device.gatt.connect === 'function') {
        server = await device.gatt.connect();
        const primaryServices = await server.getPrimaryServices();
        for (const svc of primaryServices) {
          const charsOut: any[] = [];
          try {
            const chars = await svc.getCharacteristics();
            for (const ch of chars) {
              const props: string[] = [];
              if (ch.properties?.read) props.push('read');
              if (ch.properties?.write) props.push('write');
              if (ch.properties?.writeWithoutResponse) props.push('write_no_response');
              if (ch.properties?.notify) props.push('notify');
              if (ch.properties?.indicate) props.push('indicate');

              let valueHex: string | undefined;
              let valueUtf8: string | undefined;
              if (ch.properties?.read) {
                try {
                  const dataView: DataView = await ch.readValue();
                  const bytes = new Uint8Array(dataView.buffer, dataView.byteOffset, dataView.byteLength);
                  valueHex = Array.from(bytes)
                    .map((b) => b.toString(16).padStart(2, '0'))
                    .join('');
                  const decoded = new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/\0+$/g, '');
                  if (decoded && /^[\x20-\x7E\r\n\t]+$/.test(decoded)) {
                    valueUtf8 = decoded;
                  }
                } catch {
                  // Characteristic read may require bonding or be temporarily busy
                }
              }

              charsOut.push({
                uuid: String(ch.uuid),
                properties: props,
                valueHex,
                valueUtf8
              });
            }
          } catch {
            // Skip unreadable characteristics list
          }
          gattServices.push({
            uuid: String(svc.uuid),
            serviceType: 'primary',
            characteristics: charsOut
          });
        }
        try {
          if (server?.connected) server.disconnect();
        } catch {}
      }

      let token = await ensureBrowserCompanionToken();
      let pushRes = await fetch('/api/comms/android/bluetooth/snapshot', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-companion-token': token
        },
        body: JSON.stringify({
          peripheral: {
            address: String(device.id || `webbt_${Date.now()}`),
            name: device.name || 'Unnamed BLE Peripheral',
            transport: 'web_bluetooth',
            gattServices
          },
          summary: `Phone Web Bluetooth inspected ${device.name || device.id} (${gattServices.length} GATT services)`
        })
      });

      if (pushRes.status === 401) {
        setBtBrowserToken('');
        try {
          window.localStorage?.removeItem('larua_web_bt_companion_token');
        } catch {}
        token = await ensureBrowserCompanionToken();
        pushRes = await fetch('/api/comms/android/bluetooth/snapshot', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-companion-token': token
          },
          body: JSON.stringify({
            peripheral: {
              address: String(device.id || `webbt_${Date.now()}`),
              name: device.name || 'Unnamed BLE Peripheral',
              transport: 'web_bluetooth',
              gattServices
            }
          })
        });
      }

      const pushData = await pushRes.json();
      if (!pushRes.ok || !pushData.success) {
        throw new Error(pushData.error || 'Failed to upload BLE GATT inspection to LARUA bridge');
      }

      setBtFeedback(
        `Synced ${device.name || device.id}: ${gattServices.length} GATT service(s) recorded via authenticated bridge.`
      );
      await Promise.all([loadCommsOverview(), loadReceipts()]);
    } catch (err: any) {
      if (err?.name === 'NotFoundError') {
        setBtFeedback('Bluetooth device chooser cancelled.');
      } else {
        setBtFeedback(err?.message || 'Web Bluetooth hardware test failed');
      }
    } finally {
      setIsRunningWebBle(false);
    }
  };

  const handleQueueBluetoothAction = async (
    action: 'scan' | 'discover_services',
    targetAddress?: string
  ) => {
    if (isQueueingBtJob) return;
    setIsQueueingBtJob(true);
    setBtFeedback(null);
    try {
      const res = await fetch('/api/comms/android/bluetooth/jobs', {
        method: 'POST',
        credentials: 'include',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          action,
          targetAddress,
          nameFilter: action === 'scan' ? btScanNameFilter.trim() || undefined : undefined,
          waitMs: 1500
        })
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to queue Bluetooth bridge job');
      }
      setBtFeedback(
        data.job?.status === 'completed'
          ? data.job?.resultSummary || `Completed Bluetooth ${action}.`
          : `Queued ${action} (${data.job?.id}) for paired Android companion.`
      );
      await Promise.all([loadBluetoothStatus(), loadReceipts()]);
    } catch (err: any) {
      setBtFeedback(err?.message || 'Unable to queue Bluetooth job');
    } finally {
      setIsQueueingBtJob(false);
    }
  };

  const handleSaveContact = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newContactName.trim() || isSavingContact) return;
    setIsSavingContact(true);
    try {
      const res = await fetch('/api/comms/contacts', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name: newContactName.trim(),
          phone: newContactPhone.trim() || undefined,
          email: newContactEmail.trim() || undefined
        })
      });
      if (res.ok) {
        setNewContactName('');
        setNewContactPhone('');
        setNewContactEmail('');
        await loadCommsOverview();
      }
    } finally {
      setIsSavingContact(false);
    }
  };

  // --- Second Opinion handlers ---
  const handlePreviewReview = async () => {
    if (!reviewQuestion.trim()) return;
    setReviewError(null);
    try {
      const res = await fetch('/api/review/second-opinion/preview', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ question: reviewQuestion, contextExcerpt: reviewContext })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Preview failed');
      setReviewPreview(data.preview);
    } catch (err: any) {
      setReviewError(err?.message || 'Failed to build scrubbed preview');
    }
  };

  const handleRequestReview = async () => {
    if (!reviewQuestion.trim() || isLoadingReview) return;
    setIsLoadingReview(true);
    setReviewError(null);
    try {
      const res = await fetch('/api/review/second-opinion', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ question: reviewQuestion, contextExcerpt: reviewContext })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Review request failed');
      setReviewResult(data.result);
      await loadReceipts();
    } catch (err: any) {
      setReviewError(err?.message || 'Failed to obtain second opinion');
    } finally {
      setIsLoadingReview(false);
    }
  };

  // --- Runtime, Policy & Task Ledger handlers ---
  const handleRunRuntimeHeartbeatTick = async () => {
    if (isRunningHeartbeatTick) return;
    setIsRunningHeartbeatTick(true);
    setRuntimeFeedback(null);
    try {
      const res = await fetch('/api/runtime/heartbeat', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ force: true })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || data.message || 'Heartbeat tick failed');
      setRuntimeFeedback(
        `Tick recorded (${data.delivery?.source || 'manual_ui'}): recovered ${data.staleLeasesRecovered ?? 0} stale lease(s), processed ${data.workClaimedCount ?? 0} work item(s).`
      );
      await Promise.all([loadRuntimeAndPolicy(), loadTasks(), loadReceipts()]);
    } catch (err: any) {
      setRuntimeFeedback(err?.message || 'Failed to trigger heartbeat tick');
    } finally {
      setIsRunningHeartbeatTick(false);
    }
  };

  const handlePatchStandingPolicy = async (patch: {
    handsOffMode?: boolean;
    tiers?: Partial<StandingPermissionPolicy['tiers']>;
    quietHours?: StandingPermissionPolicy['quietHours'];
  }) => {
    if (isSavingPolicy) return;
    setIsSavingPolicy(true);
    setRuntimeFeedback(null);
    try {
      const res = await fetch('/api/runtime/policy', {
        method: 'PATCH',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(patch)
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || data.message || 'Failed to update policy');
      if (data.policy) {
        setStandingPolicy(data.policy);
        window.dispatchEvent(new CustomEvent('larua-policy-updated', { detail: data.policy }));
      }
      setRuntimeFeedback('Standing permission policy saved.');
      await loadReceipts();
    } catch (err: any) {
      setRuntimeFeedback(err?.message || 'Failed to update standing policy');
    } finally {
      setIsSavingPolicy(false);
    }
  };

  const handleAnswerTaskQuestion = async (taskId: string, questionId: string) => {
    const draftKey = `${taskId}:${questionId}`;
    const answer = (taskAnswerDrafts[draftKey] || '').trim();
    if (!answer || isSubmittingAnswerKey) return;
    setIsSubmittingAnswerKey(draftKey);
    setRuntimeFeedback(null);
    try {
      const res = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/answer`, {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ questionId, answer })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to submit answer');
      setTaskAnswerDrafts((prev) => ({ ...prev, [draftKey]: '' }));
      setRuntimeFeedback(`Recorded answer on task ${taskId}; blocked step restored to ready.`);
      await Promise.all([loadTasks(), loadRuntimeAndPolicy()]);
    } catch (err: any) {
      setRuntimeFeedback(err?.message || 'Unable to submit answer');
    } finally {
      setIsSubmittingAnswerKey(null);
    }
  };

  const filteredReceipts = receiptFilter === 'all'
    ? receipts
    : receipts.filter((r) => r.actionType === receiptFilter);

  const dueCount = reminders.filter((r) => r.status === 'triggered').length;
  const nowMs = Date.now();

  return (
    <div className="space-y-4 text-xs text-slate-200">
      {/* Navigation Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-3">
        <div className="flex flex-wrap gap-1.5">
          <button
            type="button"
            onClick={() => setSubTab('tasks')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer ${
              subTab === 'tasks'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <ListChecks className="w-3.5 h-3.5" />
            <span>Tasks</span>
            <span className="font-mono text-[10px] opacity-80">({tasks.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('learning')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
              subTab === 'learning'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <BookOpen className="w-3.5 h-3.5" />
            <span>Learning</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('logistics')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer ${
              subTab === 'logistics'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <CalendarClock className="w-3.5 h-3.5" />
            <span>Plans</span>
            <span className="font-mono text-[10px] opacity-80">
              ({logisticsPlans.filter((p) => p.status === 'active').length}
              {logisticsBrief && logisticsBrief.conflictsCount > 0
                ? ` · ${logisticsBrief.conflictsCount} alert`
                : ''}
              )
            </span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('reminders')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer ${
              subTab === 'reminders'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <Bell className="w-3.5 h-3.5" />
            <span>Reminders</span>
            <span className="font-mono text-[10px] opacity-80">
              ({reminders.length}{dueCount > 0 ? ` · ${dueCount} due` : ''})
            </span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('comms')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer ${
              subTab === 'comms'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <Mail className="w-3.5 h-3.5" />
            <span>Channels</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('receipts')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer ${
              subTab === 'receipts'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <FileCheck2 className="w-3.5 h-3.5" />
            <span>Activity History</span>
            <span className="font-mono text-[10px] opacity-80">({receipts.length})</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('review')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer ${
              subTab === 'review'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <ShieldAlert className="w-3.5 h-3.5" />
            <span>Review</span>
          </button>

          <button
            type="button"
            onClick={() => setSubTab('runtime')}
            className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg border font-medium transition-colors cursor-pointer ${
              subTab === 'runtime'
                ? 'bg-purple-600 border-purple-500 text-white'
                : 'bg-white/5 border-white/10 text-slate-300 hover:bg-white/10'
            }`}
          >
            <Activity className="w-3.5 h-3.5" />
            <span>System Status</span>
          </button>
        </div>
      </div>

      {/* SUBTAB 1: BOUNDED TASKS */}
      {subTab === 'tasks' && (
        <div className="space-y-4">
          <div className="p-3 bg-white/[0.03] border border-white/10 rounded-xl space-y-2">
            <div className="font-medium text-slate-200">Create Bounded Multi-Step Task</div>
            <p className="text-[11px] text-slate-400">
              Steps are atomically claimed under an explicit step budget (1–10). You can step through manually, run to boundary, pause, resume, or stop at any point.
            </p>
            <form onSubmit={handleCreateTask} className="flex flex-col sm:flex-row gap-2 pt-1">
              <input
                type="text"
                value={taskObjective}
                onChange={(e) => setTaskObjective(e.target.value)}
                placeholder="Describe objective (e.g., Audit workspace security tests and compare findings)..."
                className="flex-1 bg-[#18181F] border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-purple-500/50"
              />
              <div className="flex items-center gap-2 shrink-0">
                <label className="text-[11px] text-slate-400">Budget:</label>
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={taskMaxSteps}
                  onChange={(e) => setTaskMaxSteps(Math.max(1, Math.min(10, Number(e.target.value) || 4)))}
                  className="w-16 bg-[#18181F] border border-white/10 rounded-lg px-2 py-2 text-xs font-mono tabular-nums text-slate-100"
                />
                <button
                  type="submit"
                  disabled={isCreatingTask || !taskObjective.trim()}
                  className="flex items-center gap-1.5 px-3 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-lg font-medium cursor-pointer"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>{isCreatingTask ? 'Running...' : 'Create & Run'}</span>
                </button>
                <button
                  type="button"
                  disabled={isCreatingTask || !taskObjective.trim()}
                  onClick={() => createBoundedTaskFromUi(false)}
                  className="flex items-center gap-1.5 px-2.5 py-2 bg-white/5 hover:bg-white/10 disabled:opacity-50 text-slate-300 border border-white/10 rounded-lg font-medium cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Plan Only</span>
                </button>
              </div>
            </form>
            {taskError && <div className="text-red-400 text-[11px]">{taskError}</div>}
          </div>

          <div className="space-y-3">
            {tasks.length === 0 ? (
              <div className="p-6 text-center bg-white/[0.02] border border-white/10 rounded-xl text-slate-400">
                No bounded tasks planned yet.
              </div>
            ) : (
              tasks.map((task) => {
                const isBusy = busyTaskId === task.id;
                const awaitingStep = task.steps.find((s) => s.status === 'awaiting_approval');
                return (
                  <div key={task.id} className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-2.5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-0.5 min-w-0 flex-1">
                        <div className="font-medium text-slate-100">{task.objective}</div>
                        <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono tabular-nums text-slate-400">
                          <span className="px-1.5 py-0.5 rounded bg-white/5 border border-white/10 uppercase">
                            {task.status}
                          </span>
                          <span>Steps: {task.stepsExecuted}/{task.maxSteps}</span>
                          <span>Receipts: {task.receiptIds.length}</span>
                        </div>
                        {task.finalSummary && (
                          <div className="mt-1.5 p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-[11px] text-emerald-200 leading-relaxed">
                            <span className="font-semibold text-emerald-300">Deliverable: </span>
                            {task.finalSummary}
                          </div>
                        )}
                        {task.stopReason && !task.finalSummary && (
                          <div className="text-[11px] text-amber-300/90 pt-0.5">{task.stopReason}</div>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                        {awaitingStep ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleStepTask(task.id, awaitingStep.id)}
                            className="flex items-center gap-1 px-2.5 py-1 bg-amber-600 hover:bg-amber-500 text-white rounded-lg text-[11px] font-medium cursor-pointer"
                          >
                            <Check className="w-3 h-3" />
                            <span>Approve Step {awaitingStep.index}</span>
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled={isBusy || task.status === 'completed' || task.status === 'stopped' || task.status === 'paused'}
                              onClick={() => handleStepTask(task.id)}
                              className="flex items-center gap-1 px-2 py-1 bg-white/5 hover:bg-white/10 disabled:opacity-40 border border-white/10 rounded-lg text-[11px] cursor-pointer"
                            >
                              <StepForward className="w-3 h-3 text-cyan-400" />
                              <span>Step</span>
                            </button>
                            <button
                              type="button"
                              disabled={isBusy || task.status === 'completed' || task.status === 'stopped' || task.status === 'paused'}
                              onClick={() => handleRunTaskToBoundary(task.id)}
                              className="flex items-center gap-1 px-2 py-1 bg-purple-600/80 hover:bg-purple-500 disabled:opacity-40 text-white rounded-lg text-[11px] cursor-pointer"
                            >
                              <Play className="w-3 h-3" />
                              <span>Run to Boundary</span>
                            </button>
                          </>
                        )}

                        {task.status === 'paused' ? (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleControlTask(task.id, 'resume')}
                            className="flex items-center gap-1 px-2 py-1 bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/30 text-emerald-200 rounded-lg text-[11px] cursor-pointer"
                          >
                            <Play className="w-3 h-3" />
                            <span>Resume</span>
                          </button>
                        ) : (
                          task.status !== 'completed' &&
                          task.status !== 'stopped' && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleControlTask(task.id, 'pause')}
                              className="flex items-center gap-1 px-2 py-1 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-[11px] cursor-pointer"
                            >
                              <Pause className="w-3 h-3 text-amber-300" />
                              <span>Pause</span>
                            </button>
                          )
                        )}

                        {task.status !== 'completed' && task.status !== 'stopped' && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleControlTask(task.id, 'stop')}
                            className="flex items-center gap-1 px-2 py-1 bg-white/5 hover:bg-red-500/20 border border-white/10 text-slate-300 hover:text-red-300 rounded-lg text-[11px] cursor-pointer"
                          >
                            <Square className="w-3 h-3" />
                            <span>Stop</span>
                          </button>
                        )}

                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => handleDeleteTask(task.id)}
                          className="p-1 text-slate-400 hover:text-red-400 rounded cursor-pointer"
                          title="Delete task"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    <div className="space-y-1 pt-1 border-t border-white/5">
                      {task.steps.map((step) => (
                        <div key={step.id} className="flex items-start justify-between gap-2 text-[11px] py-1 px-2 rounded bg-black/20">
                          <div className="min-w-0">
                            <span className="font-mono text-slate-500 mr-1.5">{step.index}.</span>
                            <span className="text-slate-200">{step.title}</span>
                            <span className="ml-2 font-mono text-[10px] text-cyan-400/90">[{step.toolName}]</span>
                            {step.error && <div className="text-red-400 text-[10px] mt-0.5">{step.error}</div>}
                            {step.notes && <div className="text-amber-300/80 text-[10px] mt-0.5">{step.notes}</div>}
                          </div>
                          <span className={`font-mono text-[10px] shrink-0 uppercase ${
                            step.status === 'completed'
                              ? 'text-emerald-400'
                              : step.status === 'failed'
                              ? 'text-red-400'
                              : step.status === 'running'
                              ? 'text-cyan-400'
                              : 'text-slate-400'
                          }`}>
                            {step.status}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* SUBTAB 2: DURABLE REMINDERS */}
      {subTab === 'reminders' && (
        <div className="space-y-4">
          <div className="p-3 bg-white/[0.03] border border-white/10 rounded-xl space-y-2">
            <div className="flex items-center justify-between gap-2">
              <div className="font-medium text-slate-200">Natural-Language Durable Reminders</div>
              <button
                type="button"
                onClick={handleRunMonitorTick}
                disabled={isRunningTick}
                className="flex items-center gap-1.5 px-2.5 py-1 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-[11px] cursor-pointer"
              >
                <RefreshCw className={`w-3 h-3 ${isRunningTick ? 'animate-spin text-purple-400' : ''}`} />
                <span>Run Monitor Tick</span>
              </button>
            </div>
            <p className="text-[11px] text-slate-400">
              Reminders persist across restarts, support snoozing and rescheduling, and surface overdue alerts automatically when triggered.
            </p>
            <form onSubmit={handleCreateReminder} className="flex gap-2 pt-1">
              <input
                type="text"
                value={reminderInput}
                onChange={(e) => setReminderInput(e.target.value)}
                placeholder='e.g. "Remind me in 20 minutes to check the build" or "Remind me tomorrow at 9am to call Alex"'
                className="flex-1 bg-[#18181F] border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-purple-500/50"
              />
              <button
                type="submit"
                disabled={isCreatingReminder || !reminderInput.trim()}
                className="flex items-center gap-1.5 px-3 py-2 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-lg font-medium cursor-pointer shrink-0"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Schedule</span>
              </button>
            </form>
            {reminderError && <div className="text-red-400 text-[11px]">{reminderError}</div>}
          </div>

          <div className="space-y-2">
            {reminders.length === 0 ? (
              <div className="p-6 text-center bg-white/[0.02] border border-white/10 rounded-xl text-slate-400">
                No reminders scheduled. You can also ask Larua directly in chat (e.g., &quot;Remind me in 10 minutes to review notes&quot;).
              </div>
            ) : (
              reminders.map((r) => {
                const isOverdue =
                  (r.status === 'pending' || r.status === 'triggered') &&
                  Date.parse(r.dueAt) < nowMs - 60000;
                const isEditing = editingReminderId === r.id;

                return (
                  <div
                    key={r.id}
                    className={`p-3 rounded-xl border space-y-2 ${
                      r.status === 'triggered' || isOverdue
                        ? 'bg-amber-950/25 border-amber-500/40'
                        : 'bg-[#18181F] border-white/10'
                    }`}
                  >
                    {isEditing ? (
                      <div className="flex flex-col sm:flex-row gap-2 items-stretch sm:items-center">
                        <input
                          type="text"
                          value={editReminderTitle}
                          onChange={(e) => setEditReminderTitle(e.target.value)}
                          className="flex-1 bg-[#0E0F13] border border-white/15 rounded-lg px-2.5 py-1.5 text-xs text-white"
                        />
                        <input
                          type="datetime-local"
                          value={editReminderDueAt}
                          onChange={(e) => setEditReminderDueAt(e.target.value)}
                          className="bg-[#0E0F13] border border-white/15 rounded-lg px-2.5 py-1.5 text-xs text-white"
                        />
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleSaveReminderEdit(r.id)}
                            className="px-2.5 py-1 bg-emerald-600 hover:bg-emerald-500 text-white rounded-lg text-[11px] cursor-pointer"
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditingReminderId(null)}
                            className="px-2.5 py-1 bg-white/5 hover:bg-white/10 text-slate-300 rounded-lg text-[11px] cursor-pointer"
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="space-y-0.5 min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <span className="font-medium text-slate-100">{r.title}</span>
                            {isOverdue && (
                              <span className="font-mono text-[9px] px-1.5 py-0.5 rounded bg-red-500/20 border border-red-400/30 text-red-200 uppercase">
                                Overdue
                              </span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono tabular-nums text-slate-400">
                            <span className="uppercase">{r.status}</span>
                            <span>Due: {new Date(r.dueAt).toLocaleString()}</span>
                            <span>({r.timezone})</span>
                            {typeof r.snoozeCount === 'number' && r.snoozeCount > 0 && (
                              <span>Snoozed {r.snoozeCount}x</span>
                            )}
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                          {r.status !== 'completed' && (
                            <>
                              <button
                                type="button"
                                onClick={() => handleSnoozeReminder(r.id, 15)}
                                className="flex items-center gap-1 px-2 py-1 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-[11px] cursor-pointer"
                                title="Snooze 15 minutes"
                              >
                                <Clock className="w-3 h-3 text-amber-300" />
                                <span>Snooze 15m</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => handleStartEditReminder(r)}
                                className="p-1 text-slate-400 hover:text-white rounded cursor-pointer"
                                title="Edit reminder"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleUpdateReminder(r.id, 'completed')}
                                className="flex items-center gap-1 px-2 py-1 bg-emerald-600/20 hover:bg-emerald-600/30 border border-emerald-500/30 text-emerald-200 rounded-lg text-[11px] cursor-pointer"
                              >
                                <Check className="w-3 h-3" />
                                <span>Done</span>
                              </button>
                            </>
                          )}
                          {r.status === 'triggered' && (
                            <button
                              type="button"
                              onClick={() => handleUpdateReminder(r.id, 'dismissed')}
                              className="flex items-center gap-1 px-2 py-1 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-[11px] cursor-pointer"
                            >
                              <X className="w-3 h-3" />
                              <span>Dismiss</span>
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleDeleteReminder(r.id)}
                            className="p-1 text-slate-400 hover:text-red-400 rounded cursor-pointer"
                            title="Delete reminder"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* SUBTAB 3: EMAIL & SMS COMMUNICATIONS */}
      {subTab === 'comms' && (
        <div className="space-y-4">
          {/* Authoritative Gmail Workspace Integration Card */}
          <div className="p-3.5 bg-white/[0.03] border border-white/10 rounded-xl space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-medium text-slate-100 flex items-center gap-1.5">
                  <Mail className="w-3.5 h-3.5 text-purple-300" />
                  <span>Gmail Workspace Integration</span>
                  {isGmailConnected && (
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                      Connected{googleUserEmail ? ` · ${googleUserEmail}` : ''}
                    </span>
                  )}
                  {commsStatus?.gasRelay?.configured && (
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                      GAS Relay Ready
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  {isGmailConnected
                    ? `Active Google OAuth session${googleUserEmail ? ` (${googleUserEmail})` : ''}. Direct Gmail API active${commsStatus?.gasRelay?.configured ? ' (GAS fallback relay available)' : ''}.`
                    : commsStatus?.gasRelay?.configured
                    ? `No active Google OAuth token; authenticated Google Apps Script relay (${commsStatus.gasRelay.relayHost || 'configured'}) is available as fallback.`
                    : 'Connect your Google account to read, search, summarize, draft, attach files, and send Gmail messages.'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {isGmailConnected ? (
                  <>
                    <button
                      type="button"
                      onClick={loadGmailInbox}
                      disabled={isLoadingGmail}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs cursor-pointer"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isLoadingGmail ? 'animate-spin' : ''}`} />
                      <span>Refresh Inbox</span>
                    </button>
                    {onGoogleSignOut && (
                      <button
                        type="button"
                        onClick={() => onGoogleSignOut()}
                        className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white/5 hover:bg-red-500/15 border border-white/10 text-slate-300 hover:text-red-200 rounded-lg text-xs cursor-pointer"
                      >
                        <LogOut className="w-3.5 h-3.5" />
                        <span>Disconnect Gmail</span>
                      </button>
                    )}
                  </>
                ) : (
                  onGoogleSignIn && <GoogleSignInButton onClick={() => onGoogleSignIn()} />
                )}
              </div>
            </div>

            {(isGmailConnected || commsStatus?.gasRelay?.configured) && (
              <>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={gmailQuery}
                    onChange={(e) => setGmailQuery(e.target.value)}
                    placeholder="Search Gmail (e.g., is:unread, from:alex, label:important)..."
                    className="flex-1 bg-[#18181F] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500"
                  />
                  <button
                    type="button"
                    onClick={loadGmailInbox}
                    disabled={isLoadingGmail}
                    className="flex items-center gap-1.5 px-3 py-1.5 bg-purple-600 hover:bg-purple-500 text-white rounded-lg text-xs cursor-pointer"
                  >
                    <Search className="w-3.5 h-3.5" />
                    <span>Search</span>
                  </button>
                </div>

                {gmailError && <div className="text-red-400 text-[11px]">{gmailError}</div>}

                {gmailMessages.length > 0 && (
                  <div className="space-y-1.5 max-h-52 overflow-y-auto pr-1">
                    {gmailMessages.map((msg) => (
                      <div key={msg.id} className="p-2.5 rounded-lg bg-[#18181F] border border-white/10 space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="min-w-0 flex-1">
                            <span className="font-medium text-slate-100">{msg.subject || '(No Subject)'}</span>
                            {msg.unread && (
                              <span className="ml-2 px-1.5 py-0.5 text-[9px] font-mono rounded bg-indigo-500/20 border border-indigo-400/30 text-indigo-200">
                                UNREAD
                              </span>
                            )}
                            <div className="text-[10px] text-slate-400 truncate">
                              From: {msg.from} · {msg.date}
                            </div>
                          </div>
                          <div className="flex flex-wrap items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleReadThread(msg.threadId || msg.id)}
                              className="px-2 py-1 bg-white/5 hover:bg-white/10 border border-white/10 rounded text-[10px] cursor-pointer"
                            >
                              Thread
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                const matchingThreadMsg = [...selectedThreadMessages]
                                  .reverse()
                                  .find((tm) => tm.threadId === msg.threadId || tm.id === msg.id);
                                setEmailTo(msg.from);
                                setEmailSubject(msg.subject.startsWith('Re:') ? msg.subject : `Re: ${msg.subject}`);
                                setEmailReplyThreadId(msg.threadId);
                                setEmailReplyMessageId(matchingThreadMsg?.messageIdHeader);
                                setEmailFeedback(null);
                              }}
                              className="px-2 py-1 bg-white/5 hover:bg-white/10 border border-white/10 rounded text-[10px] cursor-pointer"
                            >
                              Reply
                            </button>
                            <button
                              type="button"
                              onClick={() => handleOrganizeEmail(msg.id, msg.unread ? 'mark_read' : 'mark_unread')}
                              className="px-2 py-1 bg-white/5 hover:bg-white/10 border border-white/10 rounded text-[10px] cursor-pointer"
                            >
                              {msg.unread ? 'Mark Read' : 'Mark Unread'}
                            </button>
                            <button
                              type="button"
                              onClick={() => handleOrganizeEmail(msg.id, 'archive')}
                              className="p-1 text-slate-400 hover:text-slate-100 rounded cursor-pointer"
                              title="Archive"
                            >
                              <Archive className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              onClick={() => handleOrganizeEmail(msg.id, 'trash')}
                              className="p-1 text-slate-400 hover:text-red-400 rounded cursor-pointer"
                              title="Move to Trash"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                        <p className="text-[11px] text-slate-400 line-clamp-2">{msg.snippet}</p>
                      </div>
                    ))}
                  </div>
                )}

                {selectedThreadMessages.length > 0 && (
                  <div className="p-2.5 rounded-lg bg-black/30 border border-white/10 space-y-2 max-h-60 overflow-y-auto">
                    <div className="flex items-center justify-between text-[11px] text-slate-300 font-medium">
                      <span>Thread Preview ({selectedThreadMessages.length} messages)</span>
                      <button
                        type="button"
                        onClick={() => setSelectedThreadMessages([])}
                        className="text-slate-400 hover:text-white cursor-pointer"
                      >
                        Close
                      </button>
                    </div>
                    {selectedThreadMessages.map((tm) => (
                      <div key={tm.id} className="p-2 rounded bg-[#18181F] border border-white/5 space-y-1.5">
                        <div className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
                          <div>
                            <strong className="text-slate-200">{tm.from}</strong> · {tm.date}
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setEmailTo(tm.from);
                              setEmailSubject(tm.subject?.startsWith('Re:') ? tm.subject : `Re: ${tm.subject || ''}`);
                              setEmailReplyThreadId(tm.threadId);
                              setEmailReplyMessageId(tm.messageIdHeader);
                              setEmailFeedback(null);
                            }}
                            className="px-1.5 py-0.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded text-[10px] text-slate-200 cursor-pointer"
                          >
                            Reply
                          </button>
                        </div>
                        <div className="text-[11px] text-slate-200 whitespace-pre-wrap">{tm.bodyText}</div>
                        {tm.attachments && tm.attachments.length > 0 && (
                          <div className="flex flex-wrap gap-1.5 pt-1">
                            {tm.attachments.map((att, idx) => {
                              const dlKey = `${tm.id}:${att.attachmentId || idx}`;
                              const isDownloading = downloadingAttachmentKey === dlKey;
                              return (
                                <button
                                  key={dlKey}
                                  type="button"
                                  disabled={!att.attachmentId || isDownloading}
                                  onClick={() => handleDownloadEmailAttachment(tm.id, att)}
                                  className="flex items-center gap-1 px-2 py-1 rounded bg-white/5 hover:bg-white/10 disabled:opacity-50 border border-white/10 text-[10px] text-indigo-200 cursor-pointer"
                                >
                                  <Download className="w-3 h-3" />
                                  <span>{att.filename}</span>
                                  {att.size > 0 && (
                                    <span className="text-slate-400">
                                      ({Math.max(1, Math.round(att.size / 1024))} KB)
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {/* Compose / Draft / Send */}
                <div className="pt-2 border-t border-white/10 space-y-2">
                  <div className="text-[11px] font-medium text-slate-300">
                    {emailReplyThreadId ? 'Reply in Thread' : 'Compose Email'}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={emailTo}
                      onChange={(e) => setEmailTo(e.target.value)}
                      placeholder="Recipient email or contact name"
                      className="bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white"
                    />
                    <input
                      type="text"
                      value={emailSubject}
                      onChange={(e) => setEmailSubject(e.target.value)}
                      placeholder="Subject"
                      className="bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white"
                    />
                  </div>
                  <textarea
                    rows={3}
                    value={emailBody}
                    onChange={(e) => setEmailBody(e.target.value)}
                    placeholder="Write email message..."
                    className="w-full bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white"
                  />
                  {emailAttachments.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {emailAttachments.map((att, idx) => (
                        <span
                          key={`${att.filename}-${idx}`}
                          className="inline-flex items-center gap-1.5 px-2 py-1 rounded bg-white/5 border border-white/10 text-[10px] text-slate-200"
                        >
                          <Paperclip className="w-3 h-3 text-purple-300" />
                          <span>{att.filename}</span>
                          <span className="text-slate-400">({Math.max(1, Math.round(att.size / 1024))} KB)</span>
                          <button
                            type="button"
                            onClick={() => setEmailAttachments((prev) => prev.filter((_, i) => i !== idx))}
                            className="text-slate-400 hover:text-white cursor-pointer"
                            aria-label={`Remove ${att.filename}`}
                          >
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs text-slate-200 cursor-pointer">
                      <Paperclip className="w-3.5 h-3.5" />
                      <span>Attach Files</span>
                      <input
                        type="file"
                        multiple
                        onChange={handleSelectEmailFiles}
                        className="hidden"
                      />
                    </label>
                    <button
                      type="button"
                      disabled={isSendingEmail || !emailTo.trim() || !emailBody.trim()}
                      onClick={handleDraftEmail}
                      className="px-3 py-1.5 bg-white/5 hover:bg-white/10 disabled:opacity-40 border border-white/10 rounded-lg text-xs cursor-pointer"
                    >
                      Save Draft
                    </button>
                    <button
                      type="button"
                      disabled={isSendingEmail || !emailTo.trim() || !emailBody.trim()}
                      onClick={() => handleSendEmailDirect()}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>{isSendingEmail ? 'Sending...' : 'Send Email'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isSendingEmail || isLoadingCommsPreview || !emailTo.trim() || !emailBody.trim()}
                      onClick={() => requestSendPreview('email')}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white/5 hover:bg-white/10 disabled:opacity-40 border border-white/10 text-slate-200 rounded-lg text-xs cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>{isLoadingCommsPreview ? 'Preparing...' : 'Preview'}</span>
                    </button>
                    {emailReplyThreadId && (
                      <button
                        type="button"
                        onClick={() => {
                          setEmailReplyThreadId(undefined);
                          setEmailReplyMessageId(undefined);
                        }}
                        className="text-[11px] text-slate-400 hover:text-white cursor-pointer"
                      >
                        Clear reply thread
                      </button>
                    )}
                  </div>
                  {emailFeedback && <div className="text-[11px] text-indigo-300">{emailFeedback}</div>}
                </div>
              </>
            )}
          </div>

          {/* Exact-Parameter Outbound Send Approval Card */}
          {pendingCommsPreview && (
            <div className="p-3.5 bg-[#121420] border border-indigo-400/40 rounded-xl space-y-2.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <div className="font-medium text-indigo-200 flex items-center gap-1.5">
                  {pendingCommsPreview.channel === 'email' ? (
                    <Mail className="w-3.5 h-3.5 text-indigo-300" />
                  ) : (
                    <MessageSquare className="w-3.5 h-3.5 text-cyan-300" />
                  )}
                  <span>
                    Confirm Exact {pendingCommsPreview.channel === 'email' ? 'Email' : 'SMS'} Parameters Before Sending
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setPendingCommsPreview(null)}
                  className="text-slate-400 hover:text-white cursor-pointer"
                  aria-label="Cancel review"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="p-2.5 rounded-lg bg-black/35 border border-white/10 space-y-1 text-[11px]">
                <div>
                  <span className="text-slate-400">To: </span>
                  <span className="text-white font-medium">
                    {pendingCommsPreview.exactParams.recipientName
                      ? `${pendingCommsPreview.exactParams.recipientName} <${pendingCommsPreview.exactParams.resolvedRecipient || pendingCommsPreview.exactParams.to}>`
                      : pendingCommsPreview.exactParams.resolvedRecipient || pendingCommsPreview.exactParams.to}
                  </span>
                </div>
                {pendingCommsPreview.channel === 'email' && (
                  <div>
                    <span className="text-slate-400">Subject: </span>
                    <span className="text-white font-medium">
                      {pendingCommsPreview.exactParams.subject || '(No Subject)'}
                    </span>
                  </div>
                )}
                {pendingCommsPreview.channel === 'sms' && pendingCommsPreview.exactParams.provider && (
                  <div>
                    <span className="text-slate-400">Route: </span>
                    <span className="text-cyan-300 font-mono">{pendingCommsPreview.exactParams.provider}</span>
                  </div>
                )}
                {pendingCommsPreview.exactParams.threadId && (
                  <div className="text-[10px] font-mono text-slate-400">
                    Thread: {pendingCommsPreview.exactParams.threadId}
                  </div>
                )}
                {pendingCommsPreview.exactParams.attachments.length > 0 && (
                  <div className="text-[10px] text-purple-200">
                    Attachments: {pendingCommsPreview.exactParams.attachments.join(', ')}
                  </div>
                )}
                <div className="pt-1 border-t border-white/10 text-slate-100 whitespace-pre-wrap">
                  {pendingCommsPreview.exactParams.body}
                </div>
              </div>
              <div className="text-[11px] text-slate-400">
                Scoped context: {pendingCommsPreview.contextUsed.threadMessages.length} thread message(s) ·{' '}
                {pendingCommsPreview.contextUsed.relevantMemories.length} memory hit(s) · Tone:{' '}
                {pendingCommsPreview.contextUsed.toneHint}
              </div>
              {pendingCommsPreview.safety.warnings.length > 0 && (
                <div className="p-2 rounded bg-amber-500/10 border border-amber-500/30 text-[11px] text-amber-200 space-y-1">
                  {pendingCommsPreview.safety.warnings.map((w, idx) => (
                    <div key={idx} className="flex items-start gap-1.5">
                      <AlertTriangle className="w-3.5 h-3.5 text-amber-300 shrink-0 mt-0.5" />
                      <span>{w}</span>
                    </div>
                  ))}
                </div>
              )}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={
                    isSendingEmail ||
                    isSendingSms ||
                    !pendingCommsPreview.safety.recipientResolved ||
                    Boolean(pendingCommsPreview.safety.sensitiveDisclosure)
                  }
                  onClick={() =>
                    pendingCommsPreview.channel === 'email'
                      ? handleSendEmailDirect(pendingCommsPreview)
                      : confirmAndSendSms(pendingCommsPreview)
                  }
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>{isSendingEmail || isSendingSms ? 'Sending...' : 'Confirm & Send'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setPendingCommsPreview(null)}
                  className="px-3 py-1.5 bg-white/5 hover:bg-white/10 text-slate-300 rounded-lg text-xs cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Android Companion Phone Bridge, SMS Messaging & Contacts Hub */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="p-3.5 bg-white/[0.03] border border-white/10 rounded-xl space-y-3">
              {/* Android Companion Phone Bridge */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium text-slate-100 flex items-center gap-1.5">
                    <Smartphone className="w-3.5 h-3.5 text-emerald-400" />
                    <span>Google Messages (Android Companion)</span>
                  </div>
                  <span
                    className={`font-mono text-[10px] px-2 py-0.5 rounded border ${
                      (commsStatus?.androidCompanion?.activeDevicesCount || 0) > 0
                        ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                        : (commsStatus?.androidCompanion?.pairedDevicesCount || 0) > 0
                        ? 'bg-amber-500/15 border-amber-500/30 text-amber-200'
                        : 'bg-white/5 border-white/10 text-slate-400'
                    }`}
                  >
                    {(commsStatus?.androidCompanion?.activeDevicesCount || 0) > 0
                      ? `${commsStatus?.androidCompanion?.activeDevicesCount} Active`
                      : (commsStatus?.androidCompanion?.pairedDevicesCount || 0) > 0
                      ? `${commsStatus?.androidCompanion?.pairedDevicesCount} Paired (Offline)`
                      : 'Not Paired'}
                    {(commsStatus?.androidCompanion?.outboxQueuedCount || 0) > 0
                      ? ` · ${commsStatus?.androidCompanion?.outboxQueuedCount} Queued`
                      : ''}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Google Messages has no cloud OAuth API, so SMS routes directly through your paired Android phone running <code className="font-mono text-slate-300">scripts/android_companion_bridge.ts</code> (Termux + Termux:API).
                </p>
                <form onSubmit={handleGenerateAndroidPin} className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  <input
                    type="text"
                    value={pairingDeviceName}
                    onChange={(e) => setPairingDeviceName(e.target.value)}
                    placeholder="Device name (optional)"
                    className="bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1 text-xs text-white"
                  />
                  <input
                    type="text"
                    value={pairingPhone}
                    onChange={(e) => setPairingPhone(e.target.value)}
                    placeholder="Phone +1... (optional)"
                    className="bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1 text-xs text-white"
                  />
                  <button
                    type="submit"
                    disabled={isPairingAndroid}
                    className="sm:col-span-2 flex items-center justify-center gap-1.5 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer"
                  >
                    <Smartphone className="w-3.5 h-3.5" />
                    <span>{isPairingAndroid ? 'Generating PIN...' : 'Pair Android Phone'}</span>
                  </button>
                </form>

                {pairingResult && (
                  <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 space-y-1 text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="text-emerald-200 font-medium">Pairing PIN (15 min):</span>
                      <span className="font-mono text-sm font-semibold tracking-widest text-white">
                        {pairingResult.pin}
                      </span>
                    </div>
                    <div className="text-[10px] text-emerald-100/80">{pairingResult.instructions}</div>
                    <div className="text-[10px] font-mono text-slate-300 break-all">
                      CLI: npx tsx scripts/android_companion_bridge.ts
                    </div>
                  </div>
                )}

                {androidFeedback && <div className="text-[11px] text-emerald-300">{androidFeedback}</div>}

                {commsStatus?.androidCompanion?.devices && commsStatus.androidCompanion.devices.length > 0 && (
                  <div className="space-y-1 max-h-32 overflow-y-auto pr-1">
                    {commsStatus.androidCompanion.devices.map((dev) => (
                      <div
                        key={dev.id}
                        className="p-2 rounded bg-[#18181F] border border-white/10 flex items-center justify-between gap-2 text-[10px]"
                      >
                        <div className="min-w-0">
                          <div className="font-medium text-slate-100 truncate">
                            {dev.name} {dev.phoneNumber ? `· ${dev.phoneNumber}` : ''}
                          </div>
                          <div className="text-slate-400 truncate">
                            Status: {dev.status}
                            {typeof dev.batteryPercent === 'number'
                              ? ` · ${dev.batteryPercent}%${dev.isCharging ? ' (charging)' : ''}`
                              : ''}
                            {dev.networkType ? ` · ${dev.networkType}` : ''}
                          </div>
                        </div>
                        {dev.status !== 'revoked' && (
                          <button
                            type="button"
                            disabled={revokingDeviceId === dev.id}
                            onClick={() => handleRevokeAndroidDevice(dev.id)}
                            className="px-2 py-0.5 rounded bg-white/5 hover:bg-red-500/20 text-slate-300 hover:text-red-200 cursor-pointer shrink-0"
                          >
                            {revokingDeviceId === dev.id ? '...' : 'Revoke'}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Bluetooth & BLE GATT Companion Extension */}
              <div className="pt-2.5 border-t border-white/10 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium text-slate-100 flex items-center gap-1.5">
                    <Bluetooth className="w-3.5 h-3.5 text-cyan-400" />
                    <span>Bluetooth &amp; BLE GATT Bridge</span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="font-mono text-[10px] px-2 py-0.5 rounded border bg-white/5 border-white/10 text-slate-300 tabular-nums whitespace-nowrap">
                      {bluetoothStatus?.discoveredPeripheralsCount || 0} Devices · {bluetoothStatus?.gattProfilesCount || 0} GATT
                    </span>
                    <button
                      type="button"
                      onClick={() => loadBluetoothStatus()}
                      disabled={isLoadingBluetooth}
                      className="p-1 rounded bg-white/5 hover:bg-white/10 text-slate-300 cursor-pointer"
                      title="Refresh Bluetooth bridge status"
                    >
                      <RefreshCw className={`w-3 h-3 ${isLoadingBluetooth ? 'animate-spin' : ''}`} />
                    </button>
                  </div>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Uses the authenticated Android Companion bridge to execute BLE discovery and GATT reads/writes directly on your phone (via Android Chrome Web Bluetooth or <code className="font-mono text-slate-300">android_companion/</code> Kotlin app).
                </p>

                <div className="flex flex-col sm:flex-row gap-1.5">
                  <button
                    type="button"
                    onClick={handleRunWebBluetoothDiscovery}
                    disabled={isRunningWebBle}
                    className="flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer whitespace-nowrap"
                  >
                    <Bluetooth className="w-3.5 h-3.5" />
                    <span>{isRunningWebBle ? 'Inspecting BLE GATT...' : 'Phone Web BLE Scan & GATT Read'}</span>
                  </button>
                </div>

                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={btScanNameFilter}
                    onChange={(e) => setBtScanNameFilter(e.target.value)}
                    placeholder="Queue scan filter (optional)"
                    className="flex-1 min-w-0 bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1 text-xs text-white"
                  />
                  <button
                    type="button"
                    onClick={() => handleQueueBluetoothAction('scan')}
                    disabled={isQueueingBtJob}
                    className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs text-slate-200 cursor-pointer whitespace-nowrap"
                  >
                    {isQueueingBtJob ? 'Queueing...' : 'Queue Phone Scan'}
                  </button>
                </div>

                {btFeedback && <div className="text-[11px] text-cyan-300">{btFeedback}</div>}

                {bluetoothStatus?.devices && bluetoothStatus.devices.length > 0 && (
                  <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                    {bluetoothStatus.devices.map((dev) => (
                      <div
                        key={dev.address}
                        className="p-2 rounded bg-[#18181F] border border-white/10 space-y-1 text-[10px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="font-medium text-slate-100 truncate">
                              {dev.name || 'Unnamed Peripheral'}
                            </div>
                            <div className="font-mono text-slate-400 truncate">
                              {dev.address} · {dev.transport}
                              {typeof dev.rssi === 'number' ? ` · ${dev.rssi} dBm` : ''}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => handleQueueBluetoothAction('discover_services', dev.address)}
                            disabled={isQueueingBtJob}
                            className="px-2 py-0.5 rounded bg-white/5 hover:bg-cyan-500/20 text-slate-300 hover:text-cyan-200 cursor-pointer shrink-0 whitespace-nowrap"
                          >
                            Discover GATT
                          </button>
                        </div>

                        {dev.gattServices && dev.gattServices.length > 0 && (
                          <div className="pt-1 border-t border-white/5 space-y-1">
                            {dev.gattServices.map((svc) => (
                              <div key={svc.uuid} className="text-[10px] text-slate-300">
                                <div className="font-mono text-cyan-300 truncate">Service {svc.uuid}</div>
                                {svc.characteristics.map((ch) => (
                                  <div key={ch.uuid} className="pl-2 font-mono text-slate-400 truncate">
                                    └ {ch.uuid} [{ch.properties.join(',')}]
                                    {ch.valueUtf8
                                      ? ` = "${ch.valueUtf8}"`
                                      : ch.valueHex
                                      ? ` = 0x${ch.valueHex}`
                                      : ''}
                                  </div>
                                ))}
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {bluetoothStatus?.recentJobs && bluetoothStatus.recentJobs.length > 0 && (
                  <div className="text-[10px] text-slate-400 font-mono truncate">
                    Last job: {bluetoothStatus.recentJobs[0].action} · {bluetoothStatus.recentJobs[0].status}
                    {bluetoothStatus.recentJobs[0].resultSummary
                      ? ` (${bluetoothStatus.recentJobs[0].resultSummary})`
                      : ''}
                  </div>
                )}
              </div>

              {/* Telegram Bot Status, Recent Messages & Quick Config */}
              <div className="pt-2.5 border-t border-white/10 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium text-slate-100 flex items-center gap-1.5">
                    <Send className="w-3.5 h-3.5 text-sky-400" />
                    <span>Telegram Bot</span>
                  </div>
                  <span
                    className={`font-mono text-[10px] px-2 py-0.5 rounded border ${
                      commsStatus?.telegram?.inboundReady
                        ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                        : commsStatus?.telegram?.hasBotToken
                        ? 'bg-amber-500/15 border-amber-500/30 text-amber-200'
                        : 'bg-white/5 border-white/10 text-slate-400'
                    }`}
                  >
                    {commsStatus?.telegram?.inboundReady
                      ? `Ready · Paired (${commsStatus.telegram.defaultChatIdMasked || `${commsStatus.telegram.allowedChatIdsCount} ID`})`
                      : commsStatus?.telegram?.hasBotToken
                      ? 'Polling Active · Awaiting First Message'
                      : 'Not Configured'}
                  </span>
                </div>
                {commsStatus?.telegram?.hasBotToken ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                    <span>
                      Bot token configured ·{' '}
                      {commsStatus.telegram.allowlistConfigured
                        ? `Chat ID ${commsStatus.telegram.defaultChatIdMasked || 'paired'}`
                        : 'Auto-pairs on first message'}
                      {commsStatus.telegram.webhookConfigured
                        ? ' · HTTPS Webhook active'
                        : commsStatus.telegram.pollingActive
                        ? ' · HTTPS Polling active'
                        : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => setShowTelegramConfigForm((v) => !v)}
                      className="text-[11px] text-sky-300 hover:text-sky-200 underline underline-offset-2 cursor-pointer"
                    >
                      {showTelegramConfigForm ? 'Hide Credentials' : 'Update Credentials'}
                    </button>
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-400 leading-relaxed">
                    Telegram uses HTTPS (no WebSockets) and automatically delivers due reminders + two-way replies. Enter your Bot Token (from <code className="font-mono text-slate-300">@BotFather</code>) and optional numeric Chat ID below, then send <code className="font-mono text-slate-300">/start</code> to your bot.
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={handlePollTelegram}
                    disabled={isPollingTelegram || !commsStatus?.telegram?.hasBotToken}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-200 disabled:opacity-40 cursor-pointer"
                  >
                    <RefreshCw className={`w-3 h-3 ${isPollingTelegram ? 'animate-spin' : ''}`} />
                    <span>{isPollingTelegram ? 'Checking...' : 'Check Telegram'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleRegisterTelegramWebhook}
                    disabled={isRegisteringWebhook || !commsStatus?.telegram?.hasBotToken}
                    className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/30 text-emerald-200 disabled:opacity-40 cursor-pointer"
                  >
                    <span>{isRegisteringWebhook ? 'Syncing...' : 'Sync Connection'}</span>
                  </button>
                </div>

                {(!commsStatus?.telegram?.hasBotToken || showTelegramConfigForm) && (
                  <form onSubmit={handleSaveTelegramConfig} className="space-y-1.5 pt-1">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                      <input
                        type="password"
                        value={telegramTokenInput}
                        onChange={(e) => setTelegramTokenInput(e.target.value)}
                        placeholder={
                          commsStatus?.telegram?.hasBotToken
                            ? 'New Bot Token (leave blank to keep existing)'
                            : 'Telegram Bot Token (123456:ABC...)'
                        }
                        className="bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono"
                      />
                      <input
                        type="text"
                        value={telegramChatIdInput}
                        onChange={(e) => setTelegramChatIdInput(e.target.value)}
                        placeholder="Numeric Chat ID (e.g. 123456789)"
                        className="bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white font-mono"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={isSavingTelegram || (!telegramTokenInput.trim() && !telegramChatIdInput.trim())}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer"
                    >
                      <span>{isSavingTelegram ? 'Saving...' : 'Save & Activate Telegram'}</span>
                    </button>
                  </form>
                )}

                {(() => {
                  const telegramMessages = commHistory
                    .filter((rec) => rec.provider === 'telegram_bot' || rec.executionPath === 'telegram_bot')
                    .slice(0, 6);
                  if (telegramMessages.length === 0) return null;
                  return (
                    <div className="space-y-1 pt-1">
                      <div className="text-[10px] font-medium uppercase tracking-wide text-slate-400">
                        Recent Telegram Messages ({telegramMessages.length})
                      </div>
                      <div className="space-y-1 max-h-40 overflow-y-auto pr-1">
                        {telegramMessages.map((tm) => (
                          <div
                            key={tm.id}
                            className="p-2 rounded-lg bg-[#18181F] border border-white/10 flex items-start justify-between gap-2 text-[11px]"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex items-center gap-1.5 text-[10px] text-slate-400">
                                <span
                                  className={
                                    tm.direction === 'inbound'
                                      ? 'text-sky-300 font-medium'
                                      : 'text-emerald-300 font-medium'
                                  }
                                >
                                  {tm.direction === 'inbound' ? 'From' : 'To'}{' '}
                                  {tm.participantName || tm.participant}
                                </span>
                                <span>·</span>
                                <span>{new Date(tm.timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
                              </div>
                              <div className="text-slate-100 whitespace-pre-wrap break-words">{tm.bodyPreview}</div>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                setSmsProvider('telegram');
                                setSmsTo(tm.participant || tm.sender || '');
                                setSmsFeedback(null);
                                setTimeout(() => smsBodyInputRef.current?.focus(), 0);
                              }}
                              className="px-2 py-0.5 rounded bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/30 text-sky-200 text-[10px] shrink-0 cursor-pointer"
                            >
                              Reply
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  );
                })()}

                {commsStatus?.telegram?.lastError && (
                  <div className="text-[10px] text-amber-300">{commsStatus.telegram.lastError}</div>
                )}
                {telegramFeedback && <div className="text-[11px] text-sky-300">{telegramFeedback}</div>}
              </div>

              {/* SMS & Direct Messaging Form */}
              <div className="pt-2.5 border-t border-white/10 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="font-medium text-slate-100 flex items-center gap-1.5">
                    <MessageSquare className="w-3.5 h-3.5 text-cyan-400" />
                    <span>Direct Messaging (Telegram / SMS)</span>
                  </div>
                  <span
                    className={`font-mono text-[10px] px-2 py-0.5 rounded border ${
                      commsStatus?.telegram?.inboundReady ||
                      (commsStatus?.androidCompanion?.pairedDevicesCount || 0) > 0 ||
                      commsStatus?.sms?.configured ||
                      commsStatus?.gasRelay?.configured
                        ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                        : 'bg-amber-500/15 border-amber-500/30 text-amber-200'
                    }`}
                  >
                    {commsStatus?.telegram?.inboundReady
                      ? 'Telegram Ready'
                      : (commsStatus?.androidCompanion?.pairedDevicesCount || 0) > 0
                      ? 'Android Companion Ready'
                      : commsStatus?.sms?.configured
                      ? `SMS Ready (${commsStatus.sms.provider})`
                      : commsStatus?.gasRelay?.configured
                      ? 'GAS Relay Ready'
                      : 'Transport Unconfigured'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Routes through Telegram Bot or paired Android phone. Preview optional before sending.
                </p>
                <form onSubmit={handleSendSms} className="space-y-1.5">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
                    <input
                      type="text"
                      value={smsTo}
                      onChange={(e) => setSmsTo(e.target.value)}
                      placeholder="Chat ID, phone (+1...), or contact"
                      className="sm:col-span-2 bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white"
                    />
                    <select
                      value={smsProvider}
                      onChange={(e) => setSmsProvider(e.target.value as 'auto' | 'telegram' | 'android')}
                      className="bg-[#18181F] border border-white/10 rounded-lg px-2 py-1.5 text-xs text-slate-200"
                    >
                      <option value="auto">Auto Route</option>
                      <option value="telegram">Telegram Bot</option>
                      <option value="android">Android Phone</option>
                    </select>
                  </div>
                  <textarea
                    ref={smsBodyInputRef}
                    rows={2}
                    value={smsBody}
                    onChange={(e) => setSmsBody(e.target.value)}
                    placeholder="Write message..."
                    className="w-full bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white"
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="submit"
                      disabled={isSendingSms || !smsTo.trim() || !smsBody.trim()}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>{isSendingSms ? 'Sending...' : 'Send Message'}</span>
                    </button>
                    <button
                      type="button"
                      disabled={isSendingSms || isLoadingCommsPreview || !smsTo.trim() || !smsBody.trim()}
                      onClick={() => requestSendPreview('sms')}
                      className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white/5 hover:bg-white/10 disabled:opacity-40 border border-white/10 text-slate-200 rounded-lg text-xs cursor-pointer"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>{isLoadingCommsPreview ? 'Preparing...' : 'Preview'}</span>
                    </button>
                  </div>
                </form>
                {smsFeedback && <div className="text-[11px] text-cyan-300">{smsFeedback}</div>}
              </div>
            </div>

            <div className="p-3.5 bg-white/[0.03] border border-white/10 rounded-xl space-y-2.5">
              <div className="font-medium text-slate-100 flex items-center gap-1.5">
                <UserPlus className="w-3.5 h-3.5 text-emerald-300" />
                <span>Recognized Contacts ({contacts.length})</span>
              </div>
              <form onSubmit={handleSaveContact} className="grid grid-cols-1 sm:grid-cols-3 gap-1.5">
                <input
                  type="text"
                  value={newContactName}
                  onChange={(e) => setNewContactName(e.target.value)}
                  placeholder="Name"
                  className="bg-[#18181F] border border-white/10 rounded-lg px-2 py-1 text-xs text-white"
                />
                <input
                  type="text"
                  value={newContactPhone}
                  onChange={(e) => setNewContactPhone(e.target.value)}
                  placeholder="Phone"
                  className="bg-[#18181F] border border-white/10 rounded-lg px-2 py-1 text-xs text-white"
                />
                <input
                  type="email"
                  value={newContactEmail}
                  onChange={(e) => setNewContactEmail(e.target.value)}
                  placeholder="Email"
                  className="bg-[#18181F] border border-white/10 rounded-lg px-2 py-1 text-xs text-white"
                />
                <button
                  type="submit"
                  disabled={isSavingContact || !newContactName.trim()}
                  className="sm:col-span-3 px-2.5 py-1 bg-white/8 hover:bg-white/15 disabled:opacity-40 rounded-lg text-xs cursor-pointer"
                >
                  {isSavingContact ? 'Saving...' : 'Save Contact'}
                </button>
              </form>
              <div className="space-y-1 max-h-36 overflow-y-auto pr-1">
                {contacts.length === 0 ? (
                  <div className="text-[11px] text-slate-400">No contacts saved yet.</div>
                ) : (
                  contacts.map((c) => (
                    <div key={c.id} className="p-2 rounded bg-[#18181F] border border-white/8 flex items-center justify-between gap-2 text-[11px]">
                      <div className="min-w-0">
                        <div className="font-medium text-slate-100 truncate">{c.name}</div>
                        <div className="text-[10px] text-slate-400 truncate">
                          {[c.phones[0], c.emails[0]].filter(Boolean).join(' · ') || 'No endpoints'}
                        </div>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        {c.phones[0] && (
                          <button
                            type="button"
                            onClick={() => setSmsTo(c.phones[0] || c.name)}
                            className="px-1.5 py-0.5 rounded bg-white/5 hover:bg-white/10 text-[10px] cursor-pointer"
                          >
                            SMS
                          </button>
                        )}
                        {c.emails[0] && (
                          <button
                            type="button"
                            onClick={() => setEmailTo(c.emails[0] || c.name)}
                            className="px-1.5 py-0.5 rounded bg-white/5 hover:bg-white/10 text-[10px] cursor-pointer"
                          >
                            Email
                          </button>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Unified Communication History */}
          <div className="p-3.5 bg-white/[0.02] border border-white/10 rounded-xl space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-medium text-slate-200">Communication Log ({commHistory.length})</span>
              <button
                type="button"
                onClick={loadCommsOverview}
                className="text-[11px] text-slate-400 hover:text-white cursor-pointer"
              >
                Refresh
              </button>
            </div>
            {commHistory.length === 0 ? (
              <div className="text-[11px] text-slate-400">No email or SMS executions recorded yet.</div>
            ) : (
              <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                {commHistory.map((rec) => (
                  <div key={rec.id} className="p-2 rounded-lg bg-[#18181F] border border-white/10 space-y-0.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[10px] font-mono">
                      <span className="text-purple-300 uppercase">
                        {rec.channel} · {rec.direction}{rec.executionPath ? ` · ${rec.executionPath}` : ''}
                      </span>
                      <span className={rec.status === 'failed' || rec.status === 'declined' ? 'text-red-400' : 'text-emerald-300'}>
                        {rec.deliveryState || rec.status}{rec.deliveryVerified ? ' (verified)' : ''}
                      </span>
                    </div>
                    <div className="text-[11px] text-slate-200 truncate">
                      {rec.subject ? `${rec.subject} — ` : ''}{rec.bodyPreview}
                    </div>
                    <div className="flex items-center justify-between text-[10px] text-slate-400">
                      <span>{(rec.sender || rec.participant)} → {(rec.recipient || rec.participant)}</span>
                      {rec.channel === 'sms' && rec.providerMessageId && (
                        <button
                          type="button"
                          onClick={() => handleRefreshSmsStatus(rec.id)}
                          className="text-cyan-300 hover:underline cursor-pointer"
                        >
                          Check Delivery
                        </button>
                      )}
                    </div>
                    {rec.error && (
                      <div className="text-[10px] text-red-400">
                        {rec.error}{rec.recoverable ? ' (recoverable)' : ''}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUBTAB 4: ACTION RECEIPTS */}
      {subTab === 'receipts' && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <select
                value={receiptFilter}
                onChange={(e) => setReceiptFilter(e.target.value)}
                className="bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-slate-200"
              >
                <option value="all">All Receipt Types</option>
                <option value="tool_exec">Tool Executions</option>
                <option value="email_send">Email Sends</option>
                <option value="email_draft">Email Drafts</option>
                <option value="email_read">Email Reads</option>
                <option value="sms_send">SMS Sends</option>
                <option value="sms_receive">SMS Received</option>
                <option value="judgment_eval">Judgment Evaluations</option>
                <option value="web_search">Web Searches</option>
                <option value="web_browse">Web Browse</option>
                <option value="document_parse">Document Parses</option>
                <option value="reminder_create">Reminder Creates</option>
                <option value="reminder_trigger">Reminder Triggers</option>
                <option value="memory_write">Memory Writes</option>
              </select>
            </div>
            <button
              type="button"
              onClick={loadReceipts}
              disabled={isLoadingReceipts}
              className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-xs cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingReceipts ? 'animate-spin' : ''}`} />
              <span>Refresh</span>
            </button>
          </div>

          <div className="space-y-2 max-h-[380px] overflow-y-auto pr-1">
            {filteredReceipts.length === 0 ? (
              <div className="p-6 text-center bg-white/[0.02] border border-white/10 rounded-xl text-slate-400">
                No recorded action receipts match this filter.
              </div>
            ) : (
              filteredReceipts.map((rc) => (
                <div key={rc.id} className="p-3 bg-[#18181F] border border-white/10 rounded-xl space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-white/5 border border-white/10 text-purple-300">
                        {rc.actionType}
                      </span>
                      <span className="font-mono text-[11px] text-cyan-300">{rc.capabilityUsed}</span>
                    </div>
                    <div className="flex items-center gap-2 font-mono tabular-nums text-[10px] text-slate-400">
                      <span className={rc.outcome === 'executed' ? 'text-emerald-400' : 'text-amber-300'}>
                        {rc.outcome}
                      </span>
                      <span>sha256:{rc.inputHash}</span>
                      <span>{new Date(rc.timestamp).toLocaleTimeString()}</span>
                    </div>
                  </div>
                  <div className="text-slate-200">{rc.summary}</div>
                  <div className="flex flex-wrap gap-3 text-[10px] text-slate-500">
                    <span>Actor: {rc.actor}</span>
                    <span>Provenance: {rc.provenance}</span>
                    {rc.changedTarget && <span>Target: {rc.changedTarget}</span>}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* SUBTAB 4: SCOPED SECOND-OPINION REVIEW */}
      {subTab === 'review' && (
        <div className="space-y-3">
          <div className="p-3 bg-white/[0.03] border border-white/10 rounded-xl space-y-2.5">
            <div className="font-medium text-slate-200">Scoped Second-Opinion Review (Non-Authoritative)</div>
            <p className="text-[11px] text-slate-400">
              Preview the secret-redacted payload before sending. External responses never have authority over workspace files or tool state—Larua extracts claims, caveats, and unresolved questions independently.
            </p>
            <input
              type="text"
              value={reviewQuestion}
              onChange={(e) => {
                setReviewQuestion(e.target.value);
                setReviewPreview(null);
              }}
              placeholder="Question for independent second-opinion review..."
              className="w-full bg-[#18181F] border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500"
            />
            <textarea
              rows={3}
              value={reviewContext}
              onChange={(e) => {
                setReviewContext(e.target.value);
                setReviewPreview(null);
              }}
              placeholder="Optional bounded context excerpt (secrets/tokens are automatically redacted)..."
              className="w-full bg-[#18181F] border border-white/10 rounded-lg px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500"
            />
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handlePreviewReview}
                disabled={!reviewQuestion.trim()}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-white/5 hover:bg-white/10 disabled:opacity-40 border border-white/10 rounded-lg text-xs cursor-pointer"
              >
                <Eye className="w-3.5 h-3.5 text-cyan-400" />
                <span>Preview Scrubbed Payload</span>
              </button>
              <button
                type="button"
                onClick={handleRequestReview}
                disabled={!reviewQuestion.trim() || isLoadingReview}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer"
              >
                <Send className="w-3.5 h-3.5" />
                <span>{isLoadingReview ? 'Reviewing...' : 'Run Second-Opinion Review'}</span>
              </button>
            </div>
            {reviewError && <div className="text-red-400 text-[11px]">{reviewError}</div>}
          </div>

          {reviewPreview && (
            <div className="p-3 bg-black/30 border border-cyan-500/30 rounded-xl space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-cyan-300 font-medium">
                <span>Outbound Payload Preview (Redaction Verified)</span>
                <span>{reviewPreview.hadSecretsRedacted ? 'Secrets Redacted' : 'No Secret Patterns Detected'}</span>
              </div>
              <div className="text-slate-200"><strong className="text-slate-400">Question:</strong> {reviewPreview.redactedQuestion}</div>
              {reviewPreview.redactedContext && (
                <pre className="text-[11px] text-slate-300 bg-black/40 p-2 rounded border border-white/5 whitespace-pre-wrap">
                  {reviewPreview.redactedContext}
                </pre>
              )}
            </div>
          )}

          {reviewResult && (
            <div className="p-3.5 bg-[#18181F] border border-purple-500/30 rounded-xl space-y-3">
              <div className="flex items-center justify-between gap-2 border-b border-white/10 pb-2">
                <div className="font-medium text-purple-200">
                  Provider: {reviewResult.provider}
                </div>
                <span className="font-mono text-[10px] px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-200">
                  Non-Authoritative Evidence
                </span>
              </div>

              <div>
                <div className="text-[10px] uppercase tracking-wider text-slate-400 mb-1">External Review Output</div>
                <pre className="text-[11px] text-slate-200 whitespace-pre-wrap font-sans bg-black/25 p-2.5 rounded-lg border border-white/5">
                  {reviewResult.externalResponse}
                </pre>
              </div>

              <div className="space-y-1.5 bg-purple-950/20 border border-purple-500/20 rounded-lg p-2.5">
                <div className="text-[10px] uppercase tracking-wider text-purple-300 font-semibold">
                  Larua&apos;s Independent Epistemic Assessment
                </div>
                <p className="text-[11px] text-slate-300">{reviewResult.assessment.usefulnessNote}</p>
                {reviewResult.assessment.extractedClaims.length > 0 && (
                  <div>
                    <div className="text-[10px] text-slate-400">Extracted Claims:</div>
                    <ul className="list-disc pl-4 text-[11px] text-slate-200">
                      {reviewResult.assessment.extractedClaims.map((c, idx) => (
                        <li key={idx}>{c}</li>
                      ))}
                    </ul>
                  </div>
                )}
                {reviewResult.assessment.potentialContradictions.length > 0 && (
                  <div>
                    <div className="text-[10px] text-amber-300">Caveats & Contradictions:</div>
                    <ul className="list-disc pl-4 text-[11px] text-amber-200/90">
                      {reviewResult.assessment.potentialContradictions.map((c, idx) => (
                        <li key={idx}>{c}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* SUBTAB: PROACTIVE PLANNING & LOGISTICS */}
      {subTab === 'logistics' && (
        <div className="space-y-4">
          {/* Readiness & Conflict Summary */}
          <div className="p-3 bg-white/[0.03] border border-white/10 rounded-xl space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-medium text-slate-100 flex items-center gap-1.5">
                  <CalendarClock className="w-3.5 h-3.5 text-purple-300" />
                  <span>Schedule &amp; Logistics Readiness</span>
                </div>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  {logisticsBrief?.summaryLine || 'Inspect upcoming schedule buffers, conflicts, and multi-phase preparation plans.'}
                </p>
              </div>
              <button
                type="button"
                disabled={isScanningLogistics}
                onClick={async () => {
                  setIsScanningLogistics(true);
                  setLogisticsError(null);
                  try {
                    const res = await fetch('/api/logistics/scan', {
                      method: 'POST',
                      headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' })
                    });
                    const data = await res.json();
                    if (!res.ok || !data.success) throw new Error(data.error || 'Scan failed');
                    await Promise.all([loadLogistics(), loadReminders(), loadReceipts()]);
                  } catch (err: any) {
                    setLogisticsError(err?.message || 'Unable to run logistics scan');
                  } finally {
                    setIsScanningLogistics(false);
                  }
                }}
                className="flex items-center gap-1.5 px-2.5 py-1.5 bg-white/5 hover:bg-white/10 border border-white/10 rounded-lg text-[11px] cursor-pointer"
              >
                <RefreshCw className={`w-3 h-3 ${isScanningLogistics ? 'animate-spin text-purple-400' : ''}`} />
                <span>Run Readiness Scan</span>
              </button>
            </div>

            {logisticsBrief && logisticsBrief.conflicts.length > 0 && (
              <div className="space-y-1.5 pt-1">
                {logisticsBrief.conflicts.map((conf) => (
                  <div
                    key={conf.id}
                    className={`flex items-start gap-2 p-2 rounded-lg border text-[11px] ${
                      conf.severity === 'critical'
                        ? 'bg-red-950/30 border-red-500/30 text-red-200'
                        : 'bg-amber-950/25 border-amber-500/30 text-amber-200'
                    }`}
                  >
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>{conf.summary}</span>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Create Logistics Plan Form */}
          <form
            onSubmit={async (e) => {
              e.preventDefault();
              if (!planTitle.trim() || isCreatingPlan) return;
              setIsCreatingPlan(true);
              setLogisticsError(null);
              try {
                const participantsList = planParticipants
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean);
                const isoTarget = planTargetAt.trim()
                  ? new Date(planTargetAt.trim()).toISOString()
                  : undefined;
                const res = await fetch('/api/logistics/plans', {
                  method: 'POST',
                  headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
                  body: JSON.stringify({
                    title: planTitle.trim(),
                    targetAt: isoTarget,
                    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
                    location: planLocation.trim() || undefined,
                    participants: participantsList.length > 0 ? participantsList : undefined,
                    autoProvisionReminders: planAutoReminders,
                    autoCreateFollowup: true
                  })
                });
                const data = await res.json();
                if (!res.ok || !data.success) throw new Error(data.error || 'Failed to create plan');
                setPlanTitle('');
                setPlanTargetAt('');
                setPlanLocation('');
                setPlanParticipants('');
                await Promise.all([loadLogistics(), loadReminders(), loadReceipts()]);
              } catch (err: any) {
                setLogisticsError(err?.message || 'Unable to create logistics plan');
              } finally {
                setIsCreatingPlan(false);
              }
            }}
            className="p-3 bg-white/[0.03] border border-white/10 rounded-xl space-y-2.5"
          >
            <div className="font-medium text-slate-200">Create Proactive Logistics Plan</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <input
                type="text"
                value={planTitle}
                onChange={(e) => setPlanTitle(e.target.value)}
                placeholder="Event, trip, launch, or meeting title..."
                className="bg-[#18181F] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-purple-500/50"
              />
              <input
                type="datetime-local"
                value={planTargetAt}
                onChange={(e) => setPlanTargetAt(e.target.value)}
                className="bg-[#18181F] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-purple-500/50"
              />
              <input
                type="text"
                value={planLocation}
                onChange={(e) => setPlanLocation(e.target.value)}
                placeholder="Location or meeting link (optional)"
                className="bg-[#18181F] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-purple-500/50"
              />
              <input
                type="text"
                value={planParticipants}
                onChange={(e) => setPlanParticipants(e.target.value)}
                placeholder="Participants (comma-separated names, emails, or phones)"
                className="bg-[#18181F] border border-white/10 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-purple-500/50"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
              <label className="flex items-center gap-2 text-[11px] text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={planAutoReminders}
                  onChange={(e) => setPlanAutoReminders(e.target.checked)}
                  className="accent-purple-500"
                />
                <span>Auto-provision target &amp; preparation lead reminders</span>
              </label>
              <button
                type="submit"
                disabled={isCreatingPlan || !planTitle.trim()}
                className="flex items-center gap-1.5 px-3 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white rounded-lg font-medium cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>{isCreatingPlan ? 'Planning...' : 'Create Plan'}</span>
              </button>
            </div>
            {logisticsError && <div className="text-red-400 text-[11px]">{logisticsError}</div>}
          </form>

          {/* Active & Completed Logistics Plans */}
          <div className="space-y-3">
            {logisticsPlans.length === 0 ? (
              <div className="p-6 text-center bg-white/[0.02] border border-white/10 rounded-xl text-slate-400">
                No logistics plans created yet. Create one above or ask Larua in chat to coordinate a trip, meeting, or launch.
              </div>
            ) : (
              logisticsPlans.map((plan) => {
                const isBusy = busyPlanId === plan.id;
                return (
                  <div key={plan.id} className="p-3.5 bg-[#18181F] border border-white/10 rounded-xl space-y-2.5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="space-y-1 min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-slate-100">{plan.title}</span>
                          <span className="px-1.5 py-0.5 rounded bg-purple-500/15 border border-purple-500/30 font-mono text-[10px] text-purple-200 uppercase">
                            {plan.readinessScore}% ready
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-white/5 border border-white/10 font-mono text-[10px] text-slate-300 uppercase">
                            {plan.status}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-[10px] text-slate-400 font-mono">
                          <span>{plan.category.replace(/_/g, ' ')}</span>
                          {plan.targetAt && <span>Target: {new Date(plan.targetAt).toLocaleString()}</span>}
                          {plan.location && (
                            <span className="flex items-center gap-1 text-slate-300">
                              <MapPin className="w-3 h-3" />
                              {plan.location}
                            </span>
                          )}
                          <span>Reminders: {plan.linkedReminderIds.length}</span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        <button
                          type="button"
                          disabled={isBusy || plan.status === 'completed'}
                          onClick={async () => {
                            setBusyPlanId(plan.id);
                            setLogisticsError(null);
                            try {
                              const res = await fetch(`/api/logistics/plans/${encodeURIComponent(plan.id)}/coordinate`, {
                                method: 'POST',
                                headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
                                body: JSON.stringify({ provisionMissingReminders: true })
                              });
                              const data = await res.json();
                              if (!res.ok || !data.success) throw new Error(data.error || 'Coordinate failed');
                              await Promise.all([loadLogistics(), loadReminders(), loadReceipts()]);
                            } catch (err: any) {
                              setLogisticsError(err?.message || 'Coordination failed');
                            } finally {
                              setBusyPlanId(null);
                            }
                          }}
                          className="flex items-center gap-1 px-2.5 py-1 bg-purple-600/80 hover:bg-purple-500 disabled:opacity-40 text-white rounded-lg text-[11px] cursor-pointer"
                        >
                          <RefreshCw className={`w-3 h-3 ${isBusy ? 'animate-spin' : ''}`} />
                          <span>Coordinate &amp; Provision</span>
                        </button>
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={async () => {
                            setBusyPlanId(plan.id);
                            try {
                              await fetch(`/api/logistics/plans/${encodeURIComponent(plan.id)}`, {
                                method: 'DELETE',
                                headers: getLaruaAuthHeaders()
                              });
                              await loadLogistics();
                            } finally {
                              setBusyPlanId(null);
                            }
                          }}
                          className="p-1 text-slate-400 hover:text-red-400 rounded cursor-pointer"
                          title="Delete logistics plan"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {plan.participants.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        <Users className="w-3 h-3 text-slate-400" />
                        {plan.participants.map((p) => (
                          <span
                            key={p.id}
                            className={`px-2 py-0.5 rounded-full text-[10px] border ${
                              p.channelStatus === 'missing_contact'
                                ? 'bg-amber-950/30 border-amber-500/30 text-amber-200'
                                : 'bg-emerald-950/30 border-emerald-500/30 text-emerald-200'
                            }`}
                          >
                            {p.name} ({p.channelStatus.replace(/_/g, ' ')})
                          </span>
                        ))}
                      </div>
                    )}

                    {plan.conflicts.length > 0 && (
                      <div className="space-y-1">
                        {plan.conflicts.map((c) => (
                          <div key={c.id} className="flex items-center gap-1.5 text-[11px] text-amber-300 bg-amber-950/20 border border-amber-500/20 rounded px-2 py-1">
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            <span>{c.summary}</span>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="space-y-1 pt-1 border-t border-white/5">
                      {plan.items.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          disabled={isBusy}
                          onClick={async () => {
                            setBusyPlanId(plan.id);
                            try {
                              await fetch(`/api/logistics/plans/${encodeURIComponent(plan.id)}`, {
                                method: 'PATCH',
                                headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
                                body: JSON.stringify({ toggleItemId: item.id })
                              });
                              await Promise.all([loadLogistics(), loadReceipts()]);
                            } finally {
                              setBusyPlanId(null);
                            }
                          }}
                          className="w-full flex items-center justify-between gap-2 text-left text-[11px] py-1.5 px-2 rounded bg-black/20 hover:bg-black/35 transition-colors cursor-pointer"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`w-3.5 h-3.5 rounded flex items-center justify-center border shrink-0 ${
                                item.status === 'completed'
                                  ? 'bg-emerald-600 border-emerald-500 text-white'
                                  : 'border-white/25 bg-transparent'
                              }`}
                            >
                              {item.status === 'completed' && <Check className="w-2.5 h-2.5" />}
                            </span>
                            <span className={item.status === 'completed' ? 'line-through text-slate-500' : 'text-slate-200'}>
                              {item.title}
                            </span>
                          </div>
                          <span className="font-mono text-[10px] text-slate-400 uppercase shrink-0">
                            {item.phase}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* SUBTAB 7: RUNTIME, HEARTBEAT, POLICY & DURABLE LEDGERS */}
      {subTab === 'runtime' && (
        <div className="space-y-4">
          {/* Heartbeat Verification Card */}
          <div className="p-4 bg-white/[0.03] border border-white/10 rounded-xl space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Activity className="w-4 h-4 text-indigo-300" />
                  <span>Heartbeat &amp; Lease Recovery</span>
                </h3>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Verifies live in-process executive ticks and external authenticated cron pings (<span className="font-mono text-slate-300">POST /api/runtime/heartbeat</span>).
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isLoadingRuntime}
                  onClick={loadRuntimeAndPolicy}
                  className="px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-slate-200 text-[11px] cursor-pointer disabled:opacity-50"
                >
                  Refresh
                </button>
                <button
                  type="button"
                  disabled={isRunningHeartbeatTick}
                  onClick={handleRunRuntimeHeartbeatTick}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white font-medium text-[11px] cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isRunningHeartbeatTick ? 'animate-spin' : ''}`} />
                  <span>{isRunningHeartbeatTick ? 'Running Tick...' : 'Run Heartbeat Tick'}</span>
                </button>
              </div>
            </div>

            {runtimeFeedback && (
              <div className="px-3 py-2 rounded-lg bg-indigo-950/30 border border-indigo-500/25 text-indigo-200 text-[11px]">
                {runtimeFeedback}
              </div>
            )}

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
              <div className="p-2.5 rounded-lg bg-[#18181F] border border-white/8 space-y-1">
                <div className="text-slate-400">In-Process Loop</div>
                <div className={`font-mono tabular-nums font-medium ${heartbeatStatus?.inProcessLoopActive ? 'text-emerald-300' : 'text-amber-300'}`}>
                  {heartbeatStatus?.inProcessLoopActive ? 'ACTIVE' : 'STOPPED'} ({heartbeatStatus?.totalInProcessCount ?? 0})
                </div>
              </div>
              <div className="p-2.5 rounded-lg bg-[#18181F] border border-white/8 space-y-1">
                <div className="text-slate-400">External HTTP Cron</div>
                <div className={`font-mono tabular-nums font-medium ${heartbeatStatus?.externalDeliveryVerified ? 'text-emerald-300' : 'text-slate-300'}`}>
                  {heartbeatStatus?.externalDeliveryVerified
                    ? `VERIFIED (${heartbeatStatus.totalExternalHttpCount})`
                    : 'UNVERIFIED (0 pings)'}
                </div>
              </div>
              <div className="p-2.5 rounded-lg bg-[#18181F] border border-white/8 space-y-1">
                <div className="text-slate-400">Leases &amp; Recoveries</div>
                <div className="font-mono tabular-nums font-medium text-slate-100">
                  {(heartbeatStatus?.activeQueueLeasesCount ?? 0) + (heartbeatStatus?.activeTaskLeasesCount ?? 0)} active · {heartbeatStatus?.totalStaleLeasesRecovered ?? 0} reclaimed
                </div>
              </div>
              <div className="p-2.5 rounded-lg bg-[#18181F] border border-white/8 space-y-1">
                <div className="text-slate-400">Window Integrity</div>
                <div className="font-mono tabular-nums font-medium text-slate-100">
                  {heartbeatStatus?.totalIdempotentSkips ?? 0} deduped · {heartbeatStatus?.missedWindowsDetected ?? 0} missed
                </div>
              </div>
            </div>

            <div className="text-[11px] font-mono text-slate-400 bg-black/25 border border-white/8 rounded-lg px-3 py-2 flex flex-wrap items-center justify-between gap-2">
              <span>
                External Secret (<span className="text-slate-200">LARUA_HEARTBEAT_SECRET</span>):{' '}
                <span className={heartbeatStatus?.externalSecretConfigured ? 'text-emerald-300' : 'text-amber-300'}>
                  {heartbeatStatus?.externalSecretConfigured ? 'CONFIGURED' : 'NOT SET'}
                </span>
              </span>
              <span className="tabular-nums">
                Last External Ping: {heartbeatStatus?.lastExternalHttpAt ? new Date(heartbeatStatus.lastExternalHttpAt).toLocaleString() : 'Never'}
              </span>
            </div>

            {/* Recent Deliveries & Idempotent Windows */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-slate-300 uppercase tracking-wider">Recent Heartbeat Deliveries</div>
                {(!heartbeatStatus?.recentDeliveries || heartbeatStatus.recentDeliveries.length === 0) ? (
                  <div className="p-3 rounded-lg bg-[#18181F] border border-white/8 text-[11px] text-slate-500">
                    No heartbeat deliveries persisted yet.
                  </div>
                ) : (
                  <div className="space-y-1 max-h-48 overflow-y-auto pr-1">
                    {heartbeatStatus.recentDeliveries.slice(0, 10).map((d) => (
                      <div key={d.id} className="px-2.5 py-1.5 rounded bg-[#18181F] border border-white/8 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="uppercase text-indigo-300">{d.source}</span>
                          {d.skippedDuplicate && <span className="text-amber-300">[dedup]</span>}
                          <span className="text-slate-400 truncate">
                            rec:{d.staleLeasesRecovered} work:{d.workClaimedCount} {d.durationMs}ms
                          </span>
                        </div>
                        <span className="text-slate-500 shrink-0">{new Date(d.timestamp).toLocaleTimeString()}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-slate-300 uppercase tracking-wider">Idempotency Window Log</div>
                {idempotencyRecords.length === 0 ? (
                  <div className="p-3 rounded-lg bg-[#18181F] border border-white/8 text-[11px] text-slate-500">
                    No scheduled window claims recorded yet.
                  </div>
                ) : (
                  <div className="space-y-1 max-h-48 overflow-y-auto pr-1">
                    {idempotencyRecords.slice(0, 10).map((rec, idx) => (
                      <div key={`${rec.key}:${idx}`} className="px-2.5 py-1.5 rounded bg-[#18181F] border border-white/8 flex items-center justify-between gap-2 text-[11px] font-mono tabular-nums">
                        <div className="min-w-0">
                          <span className="text-slate-200">{rec.jobKind}</span>
                          <span className={`ml-2 ${rec.status === 'completed' ? 'text-emerald-300' : 'text-amber-300'}`}>
                            {rec.status}
                          </span>
                        </div>
                        <span className="text-slate-500 shrink-0">{new Date(rec.executedAt).toLocaleTimeString()}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* Standing Permission Policy Card */}
          <div className="p-4 bg-white/[0.03] border border-white/10 rounded-xl space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-300" />
                <span>Standing Permission Policy</span>
              </h3>
              {standingPolicy && (
                <span className="text-[10px] font-mono text-slate-400 tabular-nums">
                  Updated {new Date(standingPolicy.updatedAt).toLocaleString()}
                </span>
              )}
            </div>

            {standingPolicy && (
              <div className="space-y-2.5">
                <label className="flex items-start justify-between gap-3 p-3 rounded-lg bg-emerald-950/20 border border-emerald-500/30 cursor-pointer">
                  <div>
                    <div className="font-medium text-emerald-100">Hands-Off Autonomous Mode</div>
                    <div className="text-[11px] text-emerald-200/80 mt-0.5">
                      Execute your requests immediately without confirmation prompts (including emails, SMS/Telegram messages, file edits, commands, model switches, and tasks) whenever targets resolve cleanly and no safety guardrail fires.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={isSavingPolicy}
                    checked={standingPolicy.handsOffMode !== false}
                    onChange={(e) =>
                      handlePatchStandingPolicy({
                        handsOffMode: e.target.checked
                      })
                    }
                    className="mt-1 accent-emerald-500 cursor-pointer"
                  />
                </label>

                <label className="flex items-start justify-between gap-3 p-3 rounded-lg bg-[#18181F] border border-white/8 cursor-pointer">
                  <div>
                    <div className="font-medium text-slate-100">Tier 1 — Autonomous Internal Operations</div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      Diagnostics, memory reads/writes, web search, reminders, logistics planning, email reads/drafts.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={isSavingPolicy}
                    checked={standingPolicy.tiers.autonomousInternal}
                    onChange={(e) =>
                      handlePatchStandingPolicy({
                        tiers: { autonomousInternal: e.target.checked }
                      })
                    }
                    className="mt-1 accent-purple-500 cursor-pointer"
                  />
                </label>

                <label className="flex items-start justify-between gap-3 p-3 rounded-lg bg-[#18181F] border border-white/8 cursor-pointer">
                  <div>
                    <div className="font-medium text-slate-100">Tier 2 — Owner-Authorized Workspace Actions</div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      File writes, moves, restores, and allowlisted workspace commands in background tasks.
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    disabled={isSavingPolicy}
                    checked={standingPolicy.tiers.ownerAuthorizedWorkspace}
                    onChange={(e) =>
                      handlePatchStandingPolicy({
                        tiers: { ownerAuthorizedWorkspace: e.target.checked }
                      })
                    }
                    className="mt-1 accent-purple-500 cursor-pointer"
                  />
                </label>

                <div className="p-3 rounded-lg bg-amber-950/20 border border-amber-500/25 space-y-1">
                  <div className="font-medium text-amber-200 flex items-center justify-between gap-2">
                    <span>Hard Safety Guardrails (Always Active)</span>
                    <span className="font-mono text-[10px] uppercase text-amber-300">Immutable</span>
                  </div>
                  <p className="text-[11px] text-amber-100/75">
                    In Hands-Off Mode, your direct chat requests execute right away unless a secret leak, missing/ambiguous recipient, or immutable boundary is triggered. Unconfirmed background tasks still pause at external send boundaries.
                  </p>
                  <ul className="text-[11px] text-amber-100/80 space-y-0.5 list-disc pl-4">
                    {standingPolicy.immutableGuardrails.map((g, i) => (
                      <li key={i}>{g}</li>
                    ))}
                  </ul>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 p-3 rounded-lg bg-[#18181F] border border-white/8 text-[11px]">
                  <label className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={isSavingPolicy}
                      checked={Boolean(standingPolicy.quietHours?.enabled)}
                      onChange={(e) =>
                        handlePatchStandingPolicy({
                          quietHours: {
                            enabled: e.target.checked,
                            startHour: standingPolicy.quietHours?.startHour ?? 22,
                            endHour: standingPolicy.quietHours?.endHour ?? 7
                          }
                        })
                      }
                      className="accent-purple-500 cursor-pointer"
                    />
                    <span className="text-slate-200 font-medium">Quiet Hours Outbound Deferral</span>
                  </label>
                  <div className="flex items-center gap-2 font-mono tabular-nums text-slate-300">
                    <span>From</span>
                    <input
                      type="number"
                      min={0}
                      max={23}
                      disabled={isSavingPolicy}
                      value={standingPolicy.quietHours?.startHour ?? 22}
                      onChange={(e) =>
                        handlePatchStandingPolicy({
                          quietHours: {
                            enabled: Boolean(standingPolicy.quietHours?.enabled),
                            startHour: Number(e.target.value) || 0,
                            endHour: standingPolicy.quietHours?.endHour ?? 7
                          }
                        })
                      }
                      className="w-14 bg-black/30 border border-white/10 rounded px-2 py-1 text-slate-100"
                    />
                    <span>to</span>
                    <input
                      type="number"
                      min={0}
                      max={23}
                      disabled={isSavingPolicy}
                      value={standingPolicy.quietHours?.endHour ?? 7}
                      onChange={(e) =>
                        handlePatchStandingPolicy({
                          quietHours: {
                            enabled: Boolean(standingPolicy.quietHours?.enabled),
                            startHour: standingPolicy.quietHours?.startHour ?? 22,
                            endHour: Number(e.target.value) || 0
                          }
                        })
                      }
                      className="w-14 bg-black/30 border border-white/10 rounded px-2 py-1 text-slate-100"
                    />
                    <span>hrs</span>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Cross-Session Durable Task Ledgers */}
          <div className="p-4 bg-white/[0.03] border border-white/10 rounded-xl space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-white">Durable Task Ledgers</h3>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Cross-session task evidence, policy evaluations, failure recovery history, and unresolved blocking questions.
              </p>
            </div>

            {tasks.length === 0 ? (
              <div className="p-4 rounded-lg bg-[#18181F] border border-white/8 text-[11px] text-slate-500 text-center">
                No bounded task ledgers recorded yet.
              </div>
            ) : (
              <div className="space-y-2.5">
                {tasks.map((task) => {
                  const isExpanded = expandedLedgerTaskId === task.id;
                  const openQuestions = (task.unresolvedQuestions || []).filter((q) => !q.resolvedAt);
                  return (
                    <div key={task.id} className="p-3 rounded-lg bg-[#18181F] border border-white/8 space-y-2">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="font-medium text-slate-100">{task.objective}</div>
                          <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono tabular-nums text-slate-400">
                            <span className="px-1.5 py-0.5 rounded bg-white/5 border border-white/10 uppercase text-slate-200">
                              {task.status}
                            </span>
                            <span>Steps: {task.stepsExecuted}/{task.maxSteps}</span>
                            <span>Evidence: {task.evidence?.length ?? 0}</span>
                            <span>Recoveries: {task.leaseRecoveryCount ?? 0}</span>
                            {openQuestions.length > 0 && (
                              <span className="text-amber-300">{openQuestions.length} open question(s)</span>
                            )}
                          </div>
                          {task.nextEligibleAction && (
                            <div className="text-[11px] text-indigo-300 font-mono tabular-nums">
                              Next: {task.nextEligibleAction.kind}
                              {task.nextEligibleAction.title ? ` — ${task.nextEligibleAction.title}` : ''}
                              {task.nextEligibleAction.blockingReason ? ` (${task.nextEligibleAction.blockingReason})` : ''}
                            </div>
                          )}
                        </div>
                        <button
                          type="button"
                          onClick={() => setExpandedLedgerTaskId(isExpanded ? null : task.id)}
                          className="px-2.5 py-1 rounded bg-white/5 hover:bg-white/10 border border-white/10 text-slate-200 text-[11px] cursor-pointer shrink-0"
                        >
                          {isExpanded ? 'Hide Ledger' : 'Inspect Ledger'}
                        </button>
                      </div>

                      {isExpanded && (
                        <div className="pt-2 border-t border-white/8 space-y-2.5 text-[11px]">
                          {openQuestions.length > 0 && (
                            <div className="space-y-1.5">
                              <div className="font-medium text-amber-200">Unresolved Questions</div>
                              {openQuestions.map((q) => {
                                const draftKey = `${task.id}:${q.id}`;
                                return (
                                  <div key={q.id} className="p-2 rounded bg-amber-950/20 border border-amber-500/25 space-y-1.5">
                                    <div className="text-amber-100">{q.question}</div>
                                    <div className="flex items-center gap-2">
                                      <input
                                        type="text"
                                        value={taskAnswerDrafts[draftKey] || ''}
                                        onChange={(e) =>
                                          setTaskAnswerDrafts((prev) => ({ ...prev, [draftKey]: e.target.value }))
                                        }
                                        placeholder="Provide clarification or authorization note..."
                                        className="flex-1 bg-black/30 border border-white/10 rounded px-2 py-1 text-slate-100 text-[11px]"
                                      />
                                      <button
                                        type="button"
                                        disabled={!(taskAnswerDrafts[draftKey] || '').trim() || isSubmittingAnswerKey === draftKey}
                                        onClick={() => handleAnswerTaskQuestion(task.id, q.id)}
                                        className="px-2.5 py-1 rounded bg-purple-600 hover:bg-purple-500 disabled:opacity-50 text-white font-medium cursor-pointer"
                                      >
                                        Answer &amp; Resume
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          {task.evidence && task.evidence.length > 0 && (
                            <div className="space-y-1">
                              <div className="font-medium text-slate-300">Evidence ({task.evidence.length})</div>
                              {task.evidence.slice(-5).map((ev) => (
                                <div key={ev.id} className="px-2 py-1 rounded bg-black/25 border border-white/5 font-mono text-[10px] text-slate-300">
                                  [{ev.toolName}] {ev.summary}
                                </div>
                              ))}
                            </div>
                          )}

                          {task.permissionsSnapshot && task.permissionsSnapshot.length > 0 && (
                            <div className="space-y-1">
                              <div className="font-medium text-slate-300">Policy Evaluations</div>
                              {task.permissionsSnapshot.slice(-5).map((perm, idx) => (
                                <div key={`${perm.stepId}:${idx}`} className="px-2 py-1 rounded bg-black/25 border border-white/5 font-mono text-[10px] text-slate-400">
                                  {perm.toolName} · {perm.tier} → <span className="text-slate-200">{perm.decision}</span> ({perm.reason})
                                </div>
                              ))}
                            </div>
                          )}

                          {task.failures && task.failures.length > 0 && (
                            <div className="space-y-1">
                              <div className="font-medium text-red-300">Failure &amp; Lease History</div>
                              {task.failures.slice(-5).map((f) => (
                                <div key={f.id} className="px-2 py-1 rounded bg-red-950/20 border border-red-500/20 font-mono text-[10px] text-red-200">
                                  {f.toolName} [{f.errorCode || (f.recoverable ? 'recoverable' : 'fatal')}] — {f.error} ({f.recoveryAction || 'logged'})
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SUBTAB 8: AUTONOMOUS LEARNING */}
      {subTab === 'learning' && (
        <AutonomousLearningPanel onReviewInChat={onReviewInChat} />
      )}
    </div>
  );
};
