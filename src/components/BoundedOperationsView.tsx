import React, { useState, useEffect, useCallback } from 'react';
import {
  ActionReceipt,
  AssistantContact,
  BoundedTask,
  CommunicationMessageRecord,
  CommunicationProviderStatus,
  LogisticsPlan,
  LogisticsReadinessBrief,
  OutboundApprovalProposal,
  ReminderItem,
  SecondOpinionResult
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
  Users
} from 'lucide-react';
import { getLaruaAuthHeaders } from '../lib/fetchWithRetry';
import { clearGoogleAccessToken, getGoogleAuthHeaders } from '../lib/googleWorkspaceAuth';
import { GoogleSignInButton } from './GoogleSignInButton';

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

interface BoundedOperationsViewProps {
  onRemindersChanged?: (reminders: ReminderItem[]) => void;
  initialSubTab?: 'tasks' | 'logistics' | 'reminders' | 'comms' | 'receipts' | 'review';
  googleUserEmail?: string | null;
  googleAccessToken?: string | null;
  onGoogleSignIn?: () => Promise<void> | void;
  onGoogleSignOut?: () => Promise<void> | void;
}

export const BoundedOperationsView: React.FC<BoundedOperationsViewProps> = ({
  onRemindersChanged,
  initialSubTab = 'tasks',
  googleUserEmail,
  googleAccessToken,
  onGoogleSignIn,
  onGoogleSignOut
}) => {
  const [subTab, setSubTab] = useState<'tasks' | 'logistics' | 'reminders' | 'comms' | 'receipts' | 'review'>(initialSubTab);

  // Bounded Tasks state
  const [tasks, setTasks] = useState<BoundedTask[]>([]);
  const [taskObjective, setTaskObjective] = useState('');
  const [taskMaxSteps, setTaskMaxSteps] = useState(4);
  const [isCreatingTask, setIsCreatingTask] = useState(false);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [taskError, setTaskError] = useState<string | null>(null);

  // Reminders state
  const [reminders, setReminders] = useState<ReminderItem[]>([]);
  const [reminderInput, setReminderInput] = useState('');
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
  const [gmailQuery, setGmailQuery] = useState('');
  const [gmailMessages, setGmailMessages] = useState<GmailSummaryItem[]>([]);
  const [isLoadingGmail, setIsLoadingGmail] = useState(false);
  const [gmailError, setGmailError] = useState<string | null>(null);
  const [selectedThreadMessages, setSelectedThreadMessages] = useState<
    Array<{ id: string; threadId: string; from: string; to: string; subject: string; date: string; bodyText: string; messageIdHeader?: string }>
  >([]);
  const [emailTo, setEmailTo] = useState('');
  const [emailSubject, setEmailSubject] = useState('');
  const [emailBody, setEmailBody] = useState('');
  const [emailReplyThreadId, setEmailReplyThreadId] = useState<string | undefined>(undefined);
  const [emailReplyMessageId, setEmailReplyMessageId] = useState<string | undefined>(undefined);
  const [isSendingEmail, setIsSendingEmail] = useState(false);
  const [emailFeedback, setEmailFeedback] = useState<string | null>(null);

  // SMS & Contact state
  const [smsTo, setSmsTo] = useState('');
  const [smsBody, setSmsBody] = useState('');
  const [isSendingSms, setIsSendingSms] = useState(false);
  const [smsFeedback, setSmsFeedback] = useState<string | null>(null);
  const [pendingCommsPreview, setPendingCommsPreview] = useState<OutboundApprovalProposal | null>(null);
  const [isLoadingCommsPreview, setIsLoadingCommsPreview] = useState(false);
  const [newContactName, setNewContactName] = useState('');
  const [newContactPhone, setNewContactPhone] = useState('');
  const [newContactEmail, setNewContactEmail] = useState('');
  const [isSavingContact, setIsSavingContact] = useState(false);

  // Action Receipts state
  const [receipts, setReceipts] = useState<ActionReceipt[]>([]);
  const [receiptFilter, setReceiptFilter] = useState<string>('all');
  const [isLoadingReceipts, setIsLoadingReceipts] = useState(false);

  // Second Opinion state
  const [reviewQuestion, setReviewQuestion] = useState('');
  const [reviewContext, setReviewContext] = useState('');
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
  const [planTitle, setPlanTitle] = useState('');
  const [planTargetAt, setPlanTargetAt] = useState('');
  const [planLocation, setPlanLocation] = useState('');
  const [planParticipants, setPlanParticipants] = useState('');
  const [planAutoReminders, setPlanAutoReminders] = useState(true);
  const [isCreatingPlan, setIsCreatingPlan] = useState(false);
  const [isScanningLogistics, setIsScanningLogistics] = useState(false);
  const [busyPlanId, setBusyPlanId] = useState<string | null>(null);
  const [logisticsError, setLogisticsError] = useState<string | null>(null);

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

  const loadCommsOverview = useCallback(async () => {
    try {
      const headers = getLaruaAuthHeaders(getGoogleAuthHeaders());
      const [statusRes, contactsRes, histRes] = await Promise.all([
        fetch('/api/comms/status', { headers }),
        fetch('/api/comms/contacts', { headers }),
        fetch('/api/comms/history?limit=30', { headers })
      ]);
      if (statusRes.ok) {
        const sData = await statusRes.json();
        setCommsStatus({ gmail: sData.gmail, sms: sData.sms, gasRelay: sData.gasRelay });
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
  }, []);

  const loadGmailInbox = useCallback(async () => {
    if (!googleAccessToken && !commsStatus?.gasRelay?.configured) {
      setGmailMessages([]);
      return;
    }
    setIsLoadingGmail(true);
    setGmailError(null);
    try {
      const qs = gmailQuery.trim() ? `?q=${encodeURIComponent(gmailQuery.trim())}` : '';
      const res = await fetch(`/api/comms/email/messages${qs}`, {
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders())
      });
      const data = await res.json();
      if (res.status === 401 || data.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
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
  }, [googleAccessToken, commsStatus?.gasRelay?.configured, gmailQuery]);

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

  useEffect(() => {
    loadTasks();
    loadLogistics();
    loadReminders();
    loadReceipts();
    loadCommsOverview();
  }, [loadTasks, loadLogistics, loadReminders, loadReceipts, loadCommsOverview]);

  useEffect(() => {
    if (subTab === 'comms' && (googleAccessToken || commsStatus?.gasRelay?.configured)) {
      loadGmailInbox();
    }
  }, [subTab, googleAccessToken, commsStatus?.gasRelay?.configured, loadGmailInbox]);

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
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders())
      });
      const data = await res.json();
      if (res.status === 401 || data.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
      }
      if (!res.ok || !data.success) throw new Error(data.error || 'Failed to read thread');
      setSelectedThreadMessages(Array.isArray(data.messages) ? data.messages : []);
    } catch (err: any) {
      setGmailError(err?.message || 'Failed to read Gmail thread');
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
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({ messageId, operation })
      });
      const data = await res.json();
      if (res.status === 401 || data.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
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
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({
          to: emailTo.trim(),
          subject: emailSubject.trim(),
          body: emailBody.trim(),
          threadId: emailReplyThreadId,
          inReplyTo: emailReplyMessageId,
          idempotencyKey
        })
      });
      const data = await res.json();
      if (res.status === 401 || data.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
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
    try {
      const res = await fetch('/api/comms/preview-context', {
        method: 'POST',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({
          channel,
          action: channel === 'email' && emailReplyThreadId ? 'reply' : 'send',
          to: toVal,
          subject: channel === 'email' ? emailSubject.trim() || '(No Subject)' : undefined,
          body: bodyVal,
          threadId: channel === 'email' ? emailReplyThreadId : undefined,
          inReplyTo: channel === 'email' ? emailReplyMessageId : undefined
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
        exactParams: p.exactParams,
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
    if (!targetTo || !targetBody || isSendingEmail) return;
    setIsSendingEmail(true);
    setEmailFeedback(null);
    setGmailError(null);
    const idempotencyKey =
      confirmedProposal?.id || `ui_email_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      const res = await fetch('/api/comms/email/send', {
        method: 'POST',
        headers: getLaruaAuthHeaders(getGoogleAuthHeaders({ 'Content-Type': 'application/json' })),
        body: JSON.stringify({
          to: targetTo,
          subject: targetSubject,
          body: targetBody,
          threadId: targetThreadId,
          inReplyTo: targetInReplyTo,
          idempotencyKey
        })
      });
      const data = await res.json();
      if (res.status === 401 || data.errorCode === 'GMAIL_AUTH_EXPIRED') {
        clearGoogleAccessToken();
      }
      if (!res.ok || !data.success) throw new Error(data.error || 'Send failed');
      setPendingCommsPreview(null);
      setEmailTo('');
      setEmailSubject('');
      setEmailBody('');
      setEmailReplyThreadId(undefined);
      setEmailReplyMessageId(undefined);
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
    if (!targetTo || !targetBody || isSendingSms) return;
    setIsSendingSms(true);
    setSmsFeedback(null);
    const idempotencyKey =
      confirmedProposal?.id || `ui_sms_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    try {
      const res = await fetch('/api/comms/sms/send', {
        method: 'POST',
        headers: getLaruaAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ to: targetTo, body: targetBody, idempotencyKey })
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || 'SMS send failed');
      setPendingCommsPreview(null);
      setSmsBody('');
      const st = data.deliveryState || data.messageRecord?.deliveryState || data.status || 'queued';
      setSmsFeedback(
        `SMS ${st} via ${data.executionPath || 'direct_twilio_api'} (verified: ${data.deliveryVerified ? 'yes' : 'no'}, ID: ${data.providerMessageId || 'pending'}).`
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
    await requestSendPreview('sms');
  };

  const handleRefreshSmsStatus = async (recordId: string) => {
    try {
      await fetch(`/api/comms/sms/${encodeURIComponent(recordId)}/refresh-status`, {
        method: 'POST',
        headers: getLaruaAuthHeaders()
      });
      await loadCommsOverview();
    } catch {}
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
            <span>Bounded Tasks</span>
            <span className="font-mono text-[10px] opacity-80">({tasks.length})</span>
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
            <span>Logistics</span>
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
            <span>Email &amp; SMS</span>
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
            <span>Action Receipts</span>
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
            <span>Second Opinion</span>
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
                        {task.stopReason && (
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
          {/* Gmail Integration Section */}
          <div className="p-3.5 bg-white/[0.03] border border-white/10 rounded-xl space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="font-medium text-slate-100 flex items-center gap-1.5">
                  <Mail className="w-3.5 h-3.5 text-purple-300" />
                  <span>Gmail Workspace Integration</span>
                  {commsStatus?.gasRelay?.configured && (
                    <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30 text-emerald-300">
                      GAS Relay Ready
                    </span>
                  )}
                </div>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  {googleAccessToken
                    ? `Connected in session${googleUserEmail ? ` as ${googleUserEmail}` : ''}. Direct Gmail API active${commsStatus?.gasRelay?.configured ? ' (GAS fallback relay available)' : ''}.`
                    : commsStatus?.gasRelay?.configured
                    ? `No live Google OAuth token in tab; authenticated Google Apps Script relay (${commsStatus.gasRelay.relayHost || 'configured'}) is available as fallback.`
                    : 'Connect your Google account in this session to allow reading, drafting, organizing, and sending Gmail messages.'}
                </p>
              </div>
              <div className="flex items-center gap-2">
                {googleAccessToken ? (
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

            {(googleAccessToken || commsStatus?.gasRelay?.configured) && (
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
                                setEmailTo(msg.from);
                                setEmailSubject(msg.subject.startsWith('Re:') ? msg.subject : `Re: ${msg.subject}`);
                                setEmailReplyThreadId(msg.threadId);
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
                  <div className="p-2.5 rounded-lg bg-black/30 border border-white/10 space-y-2 max-h-48 overflow-y-auto">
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
                      <div key={tm.id} className="p-2 rounded bg-[#18181F] border border-white/5 space-y-1">
                        <div className="text-[10px] text-slate-400">
                          <strong className="text-slate-200">{tm.from}</strong> · {tm.date}
                        </div>
                        <div className="text-[11px] text-slate-200 whitespace-pre-wrap">{tm.bodyText}</div>
                      </div>
                    ))}
                  </div>
                )}

                {/* Compose / Draft / Send (Confirmation required for send) */}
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
                  <div className="flex flex-wrap items-center gap-2">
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
                      disabled={isSendingEmail || isLoadingCommsPreview || !emailTo.trim() || !emailBody.trim()}
                      onClick={() => requestSendPreview('email')}
                      className="flex items-center gap-1.5 px-3 py-1.5 bg-purple-600 hover:bg-purple-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>
                        {isSendingEmail
                          ? 'Sending...'
                          : isLoadingCommsPreview
                          ? 'Preparing Review...'
                          : 'Review & Send Email'}
                      </span>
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
                {pendingCommsPreview.exactParams.threadId && (
                  <div className="text-[10px] font-mono text-slate-400">
                    Thread: {pendingCommsPreview.exactParams.threadId}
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

          {/* Google Account, SMS Gateway & Contacts Hub */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="p-3.5 bg-white/[0.03] border border-white/10 rounded-xl space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="font-medium text-slate-100 flex items-center gap-1.5">
                  <Mail className="w-3.5 h-3.5 text-indigo-400" />
                  <span>Google Account &amp; Gmail</span>
                </div>
                <span
                  className={`font-mono text-[10px] px-2 py-0.5 rounded border ${
                    googleUserEmail
                      ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                      : 'bg-indigo-500/15 border-indigo-500/30 text-indigo-200'
                  }`}
                >
                  {googleUserEmail ? googleUserEmail : 'Google Sign-In Required'}
                </span>
              </div>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Read, search, summarize, draft, and organize Gmail immediately after Google sign-in. Outbound sends and replies show exact parameters for your confirmation first.
              </p>
              {googleUserEmail ? (
                <div className="flex items-center gap-2 pt-1">
                  <span className="inline-block w-2 h-2 rounded-full bg-emerald-400" />
                  <span className="text-xs text-emerald-300 font-medium">Gmail Active &amp; Ready</span>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={onGoogleSignIn}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-500 text-white rounded-lg text-xs font-medium cursor-pointer"
                >
                  <span>Connect Google Account</span>
                </button>
              )}

              {/* SMS Messaging Form */}
              <div className="pt-2.5 mt-2.5 border-t border-white/10 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <div className="font-medium text-slate-100 flex items-center gap-1.5">
                    <MessageSquare className="w-3.5 h-3.5 text-cyan-400" />
                    <span>SMS Messaging</span>
                  </div>
                  <span
                    className={`font-mono text-[10px] px-2 py-0.5 rounded border ${
                      commsStatus?.sms?.configured || commsStatus?.gasRelay?.configured
                        ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                        : 'bg-amber-500/15 border-amber-500/30 text-amber-200'
                    }`}
                  >
                    {commsStatus?.sms?.configured
                      ? `Twilio ${commsStatus.sms.fromNumberMasked || 'Ready'}`
                      : commsStatus?.gasRelay?.configured
                      ? 'GAS Relay Ready'
                      : 'SMS Gateway Unconfigured'}
                  </span>
                </div>
                <p className="text-[11px] text-slate-400 leading-relaxed">
                  Uses Twilio SMS (or configured GAS relay). Google Messages / native phone-number SMS is not supported without a dedicated bridge.
                </p>
                <form onSubmit={handleSendSms} className="space-y-1.5">
                  <input
                    type="text"
                    value={smsTo}
                    onChange={(e) => setSmsTo(e.target.value)}
                    placeholder="Phone (+1...) or contact name"
                    className="w-full bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white"
                  />
                  <textarea
                    rows={2}
                    value={smsBody}
                    onChange={(e) => setSmsBody(e.target.value)}
                    placeholder="Write SMS message..."
                    className="w-full bg-[#18181F] border border-white/10 rounded-lg px-2.5 py-1.5 text-xs text-white"
                  />
                  <button
                    type="submit"
                    disabled={isSendingSms || isLoadingCommsPreview || !smsTo.trim() || !smsBody.trim()}
                    className="flex items-center gap-1.5 px-3 py-1.5 bg-cyan-600 hover:bg-cyan-500 disabled:opacity-40 text-white rounded-lg text-xs font-medium cursor-pointer"
                  >
                    <Send className="w-3.5 h-3.5" />
                    <span>{isLoadingCommsPreview ? 'Preparing Review...' : 'Review & Send SMS'}</span>
                  </button>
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
                <span>{isLoadingReview ? 'Reviewing...' : 'Approve & Request Review'}</span>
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
    </div>
  );
};
