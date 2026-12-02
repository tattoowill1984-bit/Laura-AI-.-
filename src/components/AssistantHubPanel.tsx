import React from 'react';
import {
  X,
  Sparkles,
  Bell,
  CalendarClock,
  Check,
  Clock,
  Mail,
  MessageSquare,
  Smartphone,
  AlertTriangle,
  ArrowUpRight,
  ListTodo,
  RefreshCw,
  Activity
} from 'lucide-react';
import type {
  AssistantBriefingSnapshot,
  OutboundApprovalProposal,
  ReminderItem
} from '../types';

interface AssistantHubPanelProps {
  briefing: AssistantBriefingSnapshot | null;
  dueReminders: ReminderItem[];
  googleUserEmail: string | null;
  gmailConnected: boolean;
  isCoordinating: boolean;
  isRunningHeartbeat?: boolean;
  resolvingProposalId?: string | null;
  lastCoordSummary: string | null;
  onClose: () => void;
  onRunCoordinate: (workflow: 'daily_briefing' | 'triage_communications' | 'resolve_schedule') => void;
  onRunHeartbeatTick?: () => void;
  onResolveProposal?: (
    proposalId: string,
    action: 'approve_send' | 'save_draft' | 'dismiss',
    edits?: { to?: string; subject?: string; body?: string }
  ) => void;
  onAdvanceLogisticsPlan?: (planId: string) => void;
  onDelegateToChat: (prompt: string) => void;
  onReminderAction: (id: string, action: 'completed' | 'dismissed' | 'snooze_15') => void;
  onCommitmentDone: (id: string) => void;
  onNoticeAction: (id: string, action: 'acknowledged' | 'dismissed') => void;
  onConnectGmail: () => void;
  onOpenOperationsDrawer: (tab?: 'tasks' | 'logistics' | 'comms' | 'continuity' | 'runtime') => void;
}

export const AssistantHubPanel: React.FC<AssistantHubPanelProps> = ({
  briefing,
  dueReminders,
  googleUserEmail,
  gmailConnected,
  isCoordinating,
  isRunningHeartbeat,
  resolvingProposalId,
  lastCoordSummary,
  onClose,
  onRunCoordinate,
  onRunHeartbeatTick,
  onResolveProposal,
  onAdvanceLogisticsPlan,
  onDelegateToChat,
  onReminderAction,
  onCommitmentDone,
  onNoticeAction,
  onConnectGmail,
  onOpenOperationsDrawer
}) => {
  const [editingProposalId, setEditingProposalId] = React.useState<string | null>(null);
  const [editedBody, setEditedBody] = React.useState('');

  const upcomingReminders = briefing?.upcomingReminders || [];
  const visibleReminders =
    dueReminders.length > 0
      ? dueReminders
      : upcomingReminders.filter((r) => r.status === 'pending' || r.status === 'triggered').slice(0, 4);

  const activePlans = briefing?.activeLogisticsPlans || [];
  const conflicts = briefing?.scheduleConflicts || [];
  const openCommitments = briefing?.openCommitments || [];
  const activeTasks = briefing?.activeBoundedTasks || [];
  const unreadNotices = (briefing?.unreadNotices || []).filter((n) => n.category !== 'reminder_due');
  const delegations = briefing?.suggestedDelegations || [];
  const pendingProposals: OutboundApprovalProposal[] = briefing?.pendingProposals || [];
  const channels = briefing?.channels;
  const runtime = briefing?.runtimeSummary;
  const effectiveGmailConnected = gmailConnected || Boolean(channels?.gmailConnected);

  return (
    <aside
      aria-label="Larua Assistant Coordinator"
      className="w-80 lg:w-[340px] flex-none border-l border-white/8 bg-[#121318] flex flex-col z-20 absolute inset-y-0 right-0 md:relative"
    >
      {/* Header */}
      <div className="px-4 py-3 border-b border-white/8 flex items-center justify-between gap-2 flex-none">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Sparkles className="w-3.5 h-3.5 text-indigo-300 shrink-0" />
            <h2 className="text-xs font-semibold text-white tracking-tight truncate">
              Assistant Coordinator
            </h2>
          </div>
          <p className="text-[11px] text-slate-400 truncate mt-0.5 tabular-nums">
            {briefing?.summaryLine || 'Loading active context...'}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="min-h-[36px] min-w-[36px] flex items-center justify-center text-slate-400 hover:text-white rounded-lg hover:bg-white/8 cursor-pointer shrink-0"
          aria-label="Close coordinator"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Quick Unified Actions */}
      <div className="px-4 py-2.5 border-b border-white/8 flex items-center gap-1.5 flex-none">
        <button
          type="button"
          disabled={isCoordinating}
          onClick={() => onRunCoordinate('daily_briefing')}
          className="flex-1 min-h-[34px] px-2.5 py-1.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-400/25 text-[11px] font-medium text-indigo-100 flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
        >
          <RefreshCw className={`w-3 h-3 ${isCoordinating ? 'animate-spin' : ''}`} />
          <span>Briefing</span>
        </button>
        <button
          type="button"
          disabled={isCoordinating}
          onClick={() => onRunCoordinate('triage_communications')}
          className="flex-1 min-h-[34px] px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/8 text-[11px] font-medium text-slate-200 cursor-pointer disabled:opacity-50 whitespace-nowrap"
        >
          Triage Comms
        </button>
        <button
          type="button"
          disabled={isCoordinating}
          onClick={() => onRunCoordinate('resolve_schedule')}
          className="flex-1 min-h-[34px] px-2.5 py-1.5 rounded-lg bg-white/5 hover:bg-white/10 border border-white/8 text-[11px] font-medium text-slate-200 cursor-pointer disabled:opacity-50 whitespace-nowrap"
        >
          Auto-Prep
        </button>
      </div>

      {lastCoordSummary && (
        <div className="px-4 py-2 border-b border-white/8 bg-indigo-950/25 text-[11px] text-indigo-200 leading-relaxed flex-none">
          {lastCoordSummary}
        </div>
      )}

      {/* Scrollable Unified Workspace Feed */}
      <div className="flex-1 overflow-y-auto divide-y divide-white/8 text-xs">
        {/* Prepared Outbound Drafts (1-Click Send Approval) */}
        {pendingProposals.length > 0 && onResolveProposal && (
          <section className="p-4 space-y-2.5 bg-indigo-950/15">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[11px] font-medium text-indigo-200 uppercase tracking-wider flex items-center gap-1.5">
                <Mail className="w-3.5 h-3.5 text-indigo-300" />
                <span>Ready Drafts ({pendingProposals.length})</span>
              </h3>
              <span className="text-[10px] text-indigo-300/80">1-click approval</span>
            </div>
            <div className="space-y-2.5">
              {pendingProposals.slice(0, 4).map((prop) => {
                const isBusy = resolvingProposalId === prop.id;
                const isEditing = editingProposalId === prop.id;
                const recipient = prop.exactParams.resolvedRecipient || prop.exactParams.to;
                return (
                  <div
                    key={prop.id}
                    className="rounded-lg bg-black/30 border border-indigo-400/25 p-2.5 space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-medium text-slate-100 truncate">
                          {prop.channel === 'email' ? 'Email' : 'SMS'} → {recipient}
                        </p>
                        {prop.exactParams.subject && (
                          <p className="text-[11px] text-slate-300 truncate">{prop.exactParams.subject}</p>
                        )}
                        {prop.reasonSummary && (
                          <p className="text-[10px] text-indigo-300/90 mt-0.5 leading-snug">
                            {prop.reasonSummary}
                          </p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          if (isEditing) {
                            setEditingProposalId(null);
                          } else {
                            setEditingProposalId(prop.id);
                            setEditedBody(prop.exactParams.body);
                          }
                        }}
                        className="text-[10px] text-slate-400 hover:text-white shrink-0 cursor-pointer"
                      >
                        {isEditing ? 'Preview' : 'Edit'}
                      </button>
                    </div>

                    {isEditing ? (
                      <textarea
                        value={editedBody}
                        onChange={(e) => setEditedBody(e.target.value)}
                        rows={4}
                        className="w-full rounded bg-[#0E0F13] border border-white/15 px-2 py-1.5 text-[11px] text-slate-100 focus:outline-none focus:border-indigo-400"
                      />
                    ) : (
                      <p className="text-[11px] text-slate-300 whitespace-pre-wrap line-clamp-4 leading-snug bg-white/[0.02] rounded p-2 border border-white/5">
                        {prop.exactParams.body}
                      </p>
                    )}

                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => {
                          onResolveProposal(
                            prop.id,
                            'approve_send',
                            isEditing ? { body: editedBody } : undefined
                          );
                          setEditingProposalId(null);
                        }}
                        className="px-2.5 py-1 rounded bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/30 text-emerald-100 text-[11px] font-medium cursor-pointer disabled:opacity-50"
                      >
                        {isBusy ? 'Sending...' : 'Approve & Send'}
                      </button>
                      {prop.channel === 'email' && (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => {
                            onResolveProposal(
                              prop.id,
                              'save_draft',
                              isEditing ? { body: editedBody } : undefined
                            );
                            setEditingProposalId(null);
                          }}
                          className="px-2 py-1 rounded bg-white/8 hover:bg-white/15 text-slate-200 text-[11px] cursor-pointer disabled:opacity-50"
                        >
                          Save Draft
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => {
                          onResolveProposal(prop.id, 'dismiss');
                          setEditingProposalId(null);
                        }}
                        className="px-2 py-1 rounded text-slate-400 hover:text-slate-200 text-[11px] cursor-pointer disabled:opacity-50"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Suggested Delegations */}
        {delegations.length > 0 && (
          <section className="p-4 space-y-2.5">
            <h3 className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
              Next on Your Plate
            </h3>
            <div className="space-y-2">
              {delegations.slice(0, 3).map((del) => (
                <div
                  key={del.id}
                  className="rounded-lg bg-white/[0.03] border border-white/8 p-2.5 space-y-1.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-medium text-slate-100 leading-snug">{del.label}</span>
                    <button
                      type="button"
                      disabled={isCoordinating}
                      onClick={() => {
                        if (del.actionType === 'connect_gmail') {
                          onConnectGmail();
                        } else if (del.actionType === 'coordinate' && del.workflow) {
                          onRunCoordinate(del.workflow);
                        } else {
                          onDelegateToChat(del.prompt);
                        }
                      }}
                      className="px-2 py-1 rounded bg-indigo-500/20 hover:bg-indigo-500/35 text-indigo-200 text-[11px] font-medium shrink-0 cursor-pointer flex items-center gap-1 whitespace-nowrap"
                    >
                      <span>
                        {del.actionType === 'connect_gmail'
                          ? 'Connect'
                          : del.actionType === 'coordinate'
                          ? 'Run'
                          : 'Handle'}
                      </span>
                      <ArrowUpRight className="w-3 h-3" />
                    </button>
                  </div>
                  <p className="text-[11px] text-slate-400 leading-snug">{del.description}</p>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Schedule Conflicts & Active Plans */}
        {(conflicts.length > 0 || activePlans.length > 0) && (
          <section className="p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[11px] font-medium text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
                <CalendarClock className="w-3.5 h-3.5 text-slate-400" />
                <span>Plans &amp; Schedule</span>
              </h3>
              <span className="text-[11px] text-slate-500 tabular-nums">
                {activePlans.length} active · {conflicts.length} conflict{conflicts.length === 1 ? '' : 's'}
              </span>
            </div>

            {conflicts.slice(0, 2).map((conf) => (
              <div
                key={conf.id}
                className="rounded-lg border border-amber-500/25 bg-amber-950/20 p-2.5 space-y-1.5"
              >
                <div className="flex items-start gap-1.5 text-amber-200 text-[11px]">
                  <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0 mt-0.5" />
                  <span className="leading-snug">{conf.summary}</span>
                </div>
                <button
                  type="button"
                  disabled={isCoordinating}
                  onClick={() => onRunCoordinate('resolve_schedule')}
                  className="text-[11px] text-amber-300 hover:text-amber-200 cursor-pointer font-medium disabled:opacity-50"
                >
                  Auto-Resolve
                </button>
              </div>
            ))}

            {activePlans.slice(0, 3).map((plan) => (
              <div
                key={plan.id}
                className="rounded-lg bg-white/[0.02] border border-white/8 p-2.5 flex items-start justify-between gap-2"
              >
                <div className="min-w-0">
                  <p className="font-medium text-slate-100 truncate">{plan.title}</p>
                  <p className="text-[11px] text-slate-400 tabular-nums mt-0.5">
                    {plan.readinessScore}% ready · {plan.pendingItemsCount} step{plan.pendingItemsCount === 1 ? '' : 's'} left
                    {plan.targetAt
                      ? ` · ${new Date(plan.targetAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}`
                      : ''}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={isCoordinating}
                  onClick={() =>
                    onAdvanceLogisticsPlan
                      ? onAdvanceLogisticsPlan(plan.id)
                      : onRunCoordinate('resolve_schedule')
                  }
                  className="px-2 py-1 rounded bg-indigo-500/20 hover:bg-indigo-500/30 text-indigo-100 text-[11px] shrink-0 cursor-pointer whitespace-nowrap disabled:opacity-50"
                >
                  Advance
                </button>
              </div>
            ))}
          </section>
        )}

        {/* Reminders */}
        <section className="p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-medium text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
              <Bell className="w-3.5 h-3.5 text-slate-400" />
              <span>Reminders</span>
            </h3>
            <span className="text-[11px] text-slate-500 tabular-nums">
              {(briefing?.pendingRemindersCount || 0) + dueReminders.length} scheduled
            </span>
          </div>

          {visibleReminders.length === 0 ? (
            <p className="text-[11px] text-slate-500">
              No reminders due right now. Tell Larua anytime in chat to set one.
            </p>
          ) : (
            <div className="space-y-2">
              {visibleReminders.slice(0, 4).map((rem) => (
                <div
                  key={rem.id}
                  className="rounded-lg bg-white/[0.02] border border-white/8 p-2.5 space-y-1.5"
                >
                  <div className="flex items-start justify-between gap-2">
                    <span className="font-medium text-slate-100 leading-snug">{rem.title}</span>
                    {rem.status === 'triggered' && (
                      <span className="text-[10px] font-mono text-amber-300 shrink-0 uppercase">Due</span>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] text-slate-400 tabular-nums">
                      {new Date(rem.dueAt).toLocaleString([], {
                        month: 'short',
                        day: 'numeric',
                        hour: 'numeric',
                        minute: '2-digit'
                      })}
                    </span>
                    <div className="flex items-center gap-1 shrink-0">
                      <button
                        type="button"
                        onClick={() => onReminderAction(rem.id, 'snooze_15')}
                        className="px-2 py-0.5 rounded bg-white/6 hover:bg-white/12 text-slate-300 text-[10px] cursor-pointer flex items-center gap-1"
                        title="Snooze 15 minutes"
                      >
                        <Clock className="w-2.5 h-2.5" />
                        <span>15m</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => onReminderAction(rem.id, 'completed')}
                        className="px-2 py-0.5 rounded bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-200 text-[10px] cursor-pointer flex items-center gap-1"
                      >
                        <Check className="w-2.5 h-2.5" />
                        <span>Done</span>
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Open Follow-Ups & Bounded Tasks */}
        {(openCommitments.length > 0 || activeTasks.length > 0 || unreadNotices.length > 0) && (
          <section className="p-4 space-y-2.5">
            <h3 className="text-[11px] font-medium text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
              <ListTodo className="w-3.5 h-3.5 text-slate-400" />
              <span>Follow-Ups &amp; Active Work</span>
            </h3>

            {unreadNotices.slice(0, 2).map((n) => (
              <div key={n.id} className="rounded-lg bg-indigo-950/25 border border-indigo-500/20 p-2.5 space-y-1.5">
                <p className="font-medium text-indigo-100 leading-snug">{n.title}</p>
                <p className="text-[11px] text-slate-300 leading-snug">{n.summary}</p>
                <div className="flex items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() => onDelegateToChat(`Walk me through: ${n.title}. ${n.summary}`)}
                    className="text-[11px] text-indigo-300 hover:text-indigo-200 cursor-pointer font-medium"
                  >
                    Handle in chat
                  </button>
                  <span className="text-slate-600">·</span>
                  <button
                    type="button"
                    onClick={() => onNoticeAction(n.id, 'acknowledged')}
                    className="text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
                  >
                    Dismiss
                  </button>
                </div>
              </div>
            ))}

            {openCommitments.slice(0, 3).map((c) => (
              <div
                key={c.id}
                className="rounded-lg bg-white/[0.02] border border-white/8 p-2.5 flex items-start justify-between gap-2"
              >
                <div className="min-w-0">
                  <p className="font-medium text-slate-100 truncate">{c.title}</p>
                  {c.lastEvidenceSummary && (
                    <p className="text-[11px] text-slate-400 truncate mt-0.5">{c.lastEvidenceSummary}</p>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => onCommitmentDone(c.id)}
                  className="px-2 py-1 rounded bg-white/6 hover:bg-white/12 text-slate-200 text-[11px] shrink-0 cursor-pointer"
                >
                  Done
                </button>
              </div>
            ))}

            {activeTasks.slice(0, 2).map((t) => (
              <div key={t.id} className="rounded-lg bg-white/[0.02] border border-white/8 p-2.5 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-medium text-slate-100 truncate">{t.objective}</p>
                  <span className="text-[10px] font-mono text-slate-400 tabular-nums shrink-0">
                    {t.stepsExecuted}/{t.maxSteps}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>{t.status.replace('_', ' ')}</span>
                  <button
                    type="button"
                    onClick={() =>
                      onDelegateToChat(`Continue or review bounded task ${t.id} ("${t.objective}").`)
                    }
                    className="text-indigo-300 hover:text-indigo-200 cursor-pointer"
                  >
                    Continue
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}

        {/* Connected Channels */}
        <section className="p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
              Channels
            </h3>
            <button
              type="button"
              onClick={() => onOpenOperationsDrawer('comms')}
              className="text-[11px] text-slate-400 hover:text-white cursor-pointer"
            >
              Configure
            </button>
          </div>

          <div className="space-y-2 text-[11px]">
            <div className="flex items-center justify-between gap-2 py-1">
              <div className="flex items-center gap-2 min-w-0">
                <Mail className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <span className="text-slate-200 truncate">
                  {effectiveGmailConnected ? googleUserEmail || 'Gmail connected' : 'Gmail not connected'}
                </span>
              </div>
              {effectiveGmailConnected ? (
                <button
                  type="button"
                  onClick={() => onDelegateToChat('Check my latest Gmail inbox messages and summarize anything important.')}
                  className="text-indigo-300 hover:text-indigo-200 cursor-pointer shrink-0 whitespace-nowrap"
                >
                  Check inbox
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onConnectGmail}
                  className="text-indigo-300 hover:text-indigo-200 cursor-pointer shrink-0 whitespace-nowrap"
                >
                  Connect
                </button>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 py-1">
              <div className="flex items-center gap-2 min-w-0">
                <Smartphone className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <span className="text-slate-200 truncate tabular-nums">
                  Android phone: {channels?.androidPairedCount ? `${channels.androidPairedCount} paired` : 'not paired'}
                </span>
              </div>
              {!channels?.androidPairedCount ? (
                <button
                  type="button"
                  onClick={() => onDelegateToChat('Pair my Android phone companion for SMS')}
                  className="text-indigo-300 hover:text-indigo-200 cursor-pointer shrink-0 whitespace-nowrap"
                >
                  Pair
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => onDelegateToChat('Show my SMS history and paired Android phone status.')}
                  className="text-indigo-300 hover:text-indigo-200 cursor-pointer shrink-0 whitespace-nowrap"
                >
                  Messages
                </button>
              )}
            </div>

            {channels?.recentInboundSms && channels.recentInboundSms.length > 0 && (
              <div className="rounded-lg bg-white/[0.02] border border-white/8 p-2 space-y-1">
                <div className="flex items-center gap-1.5 text-slate-300 font-medium">
                  <MessageSquare className="w-3 h-3 text-cyan-300 shrink-0" />
                  <span className="truncate">Latest SMS from {channels.recentInboundSms[0].from}</span>
                </div>
                <p className="text-slate-400 line-clamp-2">{channels.recentInboundSms[0].preview}</p>
                <button
                  type="button"
                  disabled={isCoordinating}
                  onClick={() => onRunCoordinate('triage_communications')}
                  className="text-indigo-300 hover:text-indigo-200 cursor-pointer font-medium disabled:opacity-50"
                >
                  Auto-triage &amp; prepare reply
                </button>
              </div>
            )}
          </div>
        </section>

        {/* Runtime & Heartbeat */}
        <section className="p-4 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[11px] font-medium text-slate-400 uppercase tracking-wider flex items-center gap-1.5">
              <Activity className="w-3.5 h-3.5 text-slate-400" />
              <span>Runtime &amp; Heartbeat</span>
            </h3>
            <button
              type="button"
              onClick={() => onOpenOperationsDrawer('runtime')}
              className="text-[11px] text-slate-400 hover:text-white cursor-pointer"
            >
              Inspect
            </button>
          </div>

          <div className="rounded-lg bg-white/[0.02] border border-white/8 p-2.5 space-y-2 text-[11px]">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400">In-process loop</span>
              <span className={`font-mono tabular-nums ${runtime?.inProcessLoopActive ? 'text-emerald-300' : 'text-amber-300'}`}>
                {runtime?.inProcessLoopActive ? 'Active' : 'Stopped'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400">External cron</span>
              <span className={`font-mono tabular-nums ${runtime?.externalDeliveryVerified ? 'text-emerald-300' : 'text-slate-400'}`}>
                {runtime?.externalDeliveryVerified ? 'Verified' : 'Unverified'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400">Last pulse</span>
              <span className="font-mono tabular-nums text-slate-300">
                {runtime?.lastHeartbeatAt
                  ? new Date(runtime.lastHeartbeatAt).toLocaleTimeString([], {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit'
                    })
                  : 'None'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400">Leases / Recovered</span>
              <span className="font-mono tabular-nums text-slate-300">
                {runtime?.activeLeasesCount ?? 0} active · {runtime?.staleLeasesRecovered ?? 0} rec
              </span>
            </div>

            <div className="flex items-center gap-1.5 pt-1 border-t border-white/8">
              {onRunHeartbeatTick && (
                <button
                  type="button"
                  disabled={Boolean(isRunningHeartbeat)}
                  onClick={onRunHeartbeatTick}
                  className="flex-1 min-h-[28px] px-2 py-1 rounded bg-white/6 hover:bg-white/12 border border-white/8 text-slate-200 font-medium flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${isRunningHeartbeat ? 'animate-spin' : ''}`} />
                  <span>{isRunningHeartbeat ? 'Running...' : 'Run Tick'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => onOpenOperationsDrawer('runtime')}
                className="flex-1 min-h-[28px] px-2 py-1 rounded bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-400/25 text-indigo-200 font-medium cursor-pointer"
              >
                Policy &amp; Ledger
              </button>
            </div>
          </div>
        </section>
      </div>
    </aside>
  );
};
