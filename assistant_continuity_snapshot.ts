import { loadOrCreateIdentityManifest, verifyIdentityManifestChain } from './identity_manifest.js';
import { getIdentity, getLongTermMemory, getSelfState } from './sovereign_spine.js';
import {
  getWorkingWindow,
  listExperientialJournal,
  listHistoricalJournal,
  verifyHistoricalJournalChain
} from './open_memory_store.js';
import { getOverdueReminders, listReminders } from './reminders_engine.js';
import { loadBoundedTasks } from './bounded_tasks.js';
import { getAssistantBriefingSnapshot } from './assistant_followup_engine.js';
import {
  getCommunicationHistory,
  getCommunicationProviderStatus
} from './communications_engine.js';
import { loadLlmConnectionState } from './llm_connection_manager.js';
import { listReasoningEngines } from './swappable_engine.js';
import { buildLogisticsReadinessBrief } from './logistics_planner.js';
import type { PersistentIdentityContinuitySnapshot } from './src/types.js';

export function buildPersistentIdentityContinuitySnapshot(
  options: {
    customBaseDir?: string;
    gmailSessionConnected?: boolean;
    autonomousLoopRunning?: boolean;
  } = {}
): PersistentIdentityContinuitySnapshot {
  const baseDir = options.customBaseDir;
  const { manifest, verification } = loadOrCreateIdentityManifest();
  const spineIdentity = getIdentity();
  const selfState = getSelfState();
  const workingWindow = getWorkingWindow(baseDir);
  const experiences = listExperientialJournal(10, baseDir);
  const historical = listHistoricalJournal(10, baseDir);
  const historicalChain = verifyHistoricalJournalChain(baseDir);
  const consolidatedMemories = getLongTermMemory();

  const reminders = listReminders();
  const overdueReminders = getOverdueReminders();
  const pendingRemindersCount = reminders.filter((r) => r.status === 'pending').length;
  const triggeredRemindersCount = reminders.filter((r) => r.status === 'triggered').length;

  const activeTasks = loadBoundedTasks().filter(
    (t) => t.status === 'pending' || t.status === 'running' || t.status === 'awaiting_approval'
  );
  const briefing = getAssistantBriefingSnapshot(baseDir);
  const commsHistory = getCommunicationHistory({ limit: 25, customBaseDir: baseDir });
  const failedCommsCount = commsHistory.messages.filter((m) => m.status === 'failed').length;
  const providerStatus = getCommunicationProviderStatus();

  const connState = loadLlmConnectionState(baseDir);
  const engines = listReasoningEngines();

  const highlights: string[] = [];
  if (overdueReminders.length > 0) {
    highlights.push(`${overdueReminders.length} overdue reminder(s) requiring attention`);
  }
  if (briefing.openCommitments.length > 0) {
    highlights.push(`${briefing.openCommitments.length} open follow-up commitment(s)`);
  }
  if (activeTasks.length > 0) {
    highlights.push(`${activeTasks.length} active bounded task(s)`);
  }
  if (failedCommsCount > 0) {
    highlights.push(`${failedCommsCount} recent failed communication(s) logged`);
  }
  const logisticsBrief = buildLogisticsReadinessBrief({ customBaseDir: baseDir });
  if (logisticsBrief.activePlansCount > 0) {
    highlights.push(`${logisticsBrief.activePlansCount} active logistics plan(s) (${logisticsBrief.averageReadinessScore}% avg readiness)`);
  }
  if (logisticsBrief.conflictsCount > 0) {
    highlights.push(`${logisticsBrief.conflictsCount} schedule/logistics conflict(s) detected`);
  }

  return {
    generatedAt: new Date().toISOString(),
    identity: {
      name: manifest.identity.name || spineIdentity.name || 'Larua',
      entityId: manifest.entityId,
      archetype: manifest.identity.archetype,
      nonConsciousnessFraming:
        'Larua is a governed software system whose persistent identity, autobiographical logs, responsibilities, and memories remain continuous in open workspace state regardless of which language model engine is connected. Models are inference engines Larua operates—never Larua’s identity, and not a claim of human consciousness.',
      manifestChainValid: verification.valid,
      manifestHeadHash: verification.headHash,
      principlesCount: manifest.corePrinciples.length,
      amendmentCount: manifest.changelog.length
    },
    autobiographicalContinuity: {
      turnCount: workingWindow.turnCount,
      activeGoal: workingWindow.activeGoal,
      experientialEpisodesCount: experiences.length,
      historicalEntriesCount: historical.length,
      consolidatedMemoriesCount: consolidatedMemories.length,
      recentMilestones: (spineIdentity.milestones || []).slice(-4),
      recentExperiences: experiences.slice(0, 4).map((e) => ({
        timestamp: e.timestamp,
        episodeType: e.episodeType,
        summary: e.summary
      }))
    },
    activeResponsibilities: {
      pendingRemindersCount,
      triggeredRemindersCount,
      overdueRemindersCount: overdueReminders.length,
      openCommitmentsCount: briefing.openCommitments.length,
      activeBoundedTasksCount: activeTasks.length,
      unreadNoticesCount: briefing.unreadNotices.length,
      recentFailedCommsCount: failedCommsCount,
      highlights
    },
    connectedResources: {
      activeEngineId: connState.activeEngineId,
      activeModelName: connState.activeModelName,
      availableEngines: engines.map((e) => ({
        id: e.id,
        available: e.available,
        modelName: e.modelName
      })),
      gmailSessionConnected: Boolean(options.gmailSessionConnected),
      smsProviderConfigured: providerStatus.sms.configured,
      webGatewayActive: true,
      workspaceBoundaryEnforced: true
    },
    operationalState: {
      posture: selfState.posture || 'NOMINAL',
      uptimeSec: Math.round(process.uptime()),
      heapUsedMB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      autonomousLoopRunning: options.autonomousLoopRunning ?? true,
      historicalChainValid: historicalChain.valid
    }
  };
}

export function renderIdentityContinuityPromptBlock(
  snapshot: PersistentIdentityContinuitySnapshot
): string {
  const connectedModels = snapshot.connectedResources.availableEngines
    .filter((e) => e.available)
    .map((e) => `${e.id}(${e.modelName})`)
    .join(', ');

  return [
    `[PERSISTENT MODEL-AGNOSTIC ASSISTANT IDENTITY & CONTINUITY]`,
    `- Identity: ${snapshot.identity.name} (${snapshot.identity.entityId}) | Manifest Chain: ${
      snapshot.identity.manifestChainValid ? 'VERIFIED' : 'ALERT'
    } (${snapshot.identity.principlesCount} principles, ${snapshot.identity.amendmentCount} changelog entries)`,
    `- System Reality: ${snapshot.identity.nonConsciousnessFraming}`,
    `- Autobiographical Continuity: ${snapshot.autobiographicalContinuity.turnCount} recorded turns | ${snapshot.autobiographicalContinuity.consolidatedMemoriesCount} long-term memories | Active Goal: "${snapshot.autobiographicalContinuity.activeGoal}"`,
    `- Operational State: Posture=${snapshot.operationalState.posture} | Uptime=${snapshot.operationalState.uptimeSec}s | Active Inference Engine=${snapshot.connectedResources.activeEngineId} (${snapshot.connectedResources.activeModelName})`,
    `- Connected Resources & Capabilities: Engines=[${connectedModels}] | Gmail Session=${
      snapshot.connectedResources.gmailSessionConnected ? 'connected (OAuth active)' : 'not signed in for this request'
    } | SMS Gateway=${
      snapshot.connectedResources.smsProviderConfigured ? 'configured' : 'not configured (pair Android phone or configure SMS bridge)'
    } | Web Grounding=active | Reminders=active | Workspace Tools=active`,
    `- Ongoing Responsibilities: Pending Reminders=${snapshot.activeResponsibilities.pendingRemindersCount}, Triggered=${snapshot.activeResponsibilities.triggeredRemindersCount}, Overdue=${snapshot.activeResponsibilities.overdueRemindersCount}, Open Commitments=${snapshot.activeResponsibilities.openCommitmentsCount}, Bounded Tasks=${snapshot.activeResponsibilities.activeBoundedTasksCount}, Recent Failed Comms=${snapshot.activeResponsibilities.recentFailedCommsCount}${
      snapshot.activeResponsibilities.highlights.length > 0
        ? ` | Highlights: ${snapshot.activeResponsibilities.highlights.slice(0, 4).join('; ')}`
        : ''
    }`,
    `- Judgment Standard: Permission equals capability, and judgment governs external actions. Evaluate intent, relevance, authorization, privacy, timing, and consequences before acting externally; refrain/ask/defer when appropriate.`,
    `[END PERSISTENT ASSISTANT CONTINUITY]`
  ].join('\n');
}
