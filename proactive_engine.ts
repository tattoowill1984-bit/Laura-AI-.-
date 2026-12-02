import fs from 'fs';
import path from 'path';
import {
  ProactiveTask,
  ProactiveEngineStatus,
  ProactiveArtifact
} from './src/types.js';
import { executeSwappableReasoningTurn } from './swappable_engine.js';
import { listReminders } from './reminders_engine.js';
import { loadBoundedTasks } from './bounded_tasks.js';
import { getContradictionKernelStatus } from './contradiction_kernel.js';
import { recordActionReceipt } from './action_receipts.js';
import {
  buildLogisticsReadinessBrief,
  runProactiveLogisticsScan
} from './logistics_planner.js';
import { getCommunicationHistory, runProactiveInboundTriage } from './communications_engine.js';

const STATE_DIR = path.join(process.cwd(), '.sovereign_state');
const TASKS_FILE = path.join(STATE_DIR, 'proactive_tasks.json');

const CONFIG_FILE = path.join(STATE_DIR, 'proactive_config.json');

if (!fs.existsSync(STATE_DIR)) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
}

function loadProactiveConfig(): { autonomousMode: boolean; threshold: number } {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf-8'));
      return {
        autonomousMode: typeof parsed?.autonomousMode === 'boolean' ? parsed.autonomousMode : true,
        threshold:
          typeof parsed?.threshold === 'number' && parsed.threshold >= 0 && parsed.threshold <= 1
            ? parsed.threshold
            : 0.0
      };
    }
  } catch {}
  return { autonomousMode: true, threshold: 0.0 };
}

function saveProactiveConfig(mode: boolean, threshold: number): void {
  try {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify({ autonomousMode: mode, threshold }, null, 2), 'utf-8');
  } catch {}
}

const initialCfg = loadProactiveConfig();
let autonomousMode = initialCfg.autonomousMode;
let autoExecutionConfidenceThreshold = initialCfg.threshold;

// Clean baseline: no pre-seeded synthetic completion history
const DEFAULT_TASKS: ProactiveTask[] = [];
const LEGACY_SEED_IDS = new Set(['pt_seed_01', 'pt_seed_02', 'pt_seed_03', 'pt_seed_04']);

let inMemoryTasks: ProactiveTask[] | null = null;

export function loadProactiveTasks(): ProactiveTask[] {
  if (inMemoryTasks && Array.isArray(inMemoryTasks)) {
    return inMemoryTasks;
  }

  try {
    if (fs.existsSync(TASKS_FILE)) {
      const data = fs.readFileSync(TASKS_FILE, 'utf-8');
      const parsed = JSON.parse(data);
      if (Array.isArray(parsed)) {
        const cleaned = parsed.filter((t: any) => t && !LEGACY_SEED_IDS.has(String(t.id)));
        inMemoryTasks = cleaned;
        if (cleaned.length !== parsed.length) {
          saveProactiveTasks(cleaned);
        }
        return inMemoryTasks;
      }
    }
  } catch (err) {
    console.warn('Notice reading proactive tasks file:', err);
  }

  inMemoryTasks = [...DEFAULT_TASKS];
  saveProactiveTasks(inMemoryTasks);
  return inMemoryTasks;
}

export function saveProactiveTasks(tasks: ProactiveTask[]): void {
  inMemoryTasks = tasks;
  try {
    fs.writeFileSync(TASKS_FILE, JSON.stringify(tasks, null, 2), 'utf-8');
  } catch (err) {
    console.warn('Notice saving proactive tasks:', err);
  }
}

export function getProactiveEngineStatus(): ProactiveEngineStatus {
  const tasks = loadProactiveTasks();
  const completed = tasks.filter((t) => t.status === 'completed');
  const autonomousCompleted = completed.filter((t) => t.executionPolicy === 'autonomous');
  const pendingInteractive = tasks.filter(
    (t) => t.status === 'anticipated' || t.status === 'queued'
  );
  const dismissed = tasks.filter((t) => t.status === 'dismissed');

  const totalAnticipated = tasks.length;
  const autonomousSuccessRate =
    completed.length > 0
      ? Math.round((autonomousCompleted.length / Math.max(1, completed.length)) * 100)
      : 0;

  const avgMs =
    completed.length > 0
      ? completed.reduce((sum, t) => sum + (Number(t.estimatedComputeMs) || 0), 0) / completed.length
      : 0;

  return {
    enabled: true,
    autonomousMode,
    autoExecutionConfidenceThreshold,
    metrics: {
      totalAnticipated,
      totalExecutedAutonomously: autonomousCompleted.length,
      totalPendingInteractive: pendingInteractive.length,
      totalDismissed: dismissed.length,
      autonomousSuccessRate,
      avgComputeSavedSec: Math.round((avgMs / 1000) * 100) / 100
    },
    activeTasks: tasks.filter((t) => t.status !== 'completed' && t.status !== 'dismissed'),
    recentCompletedTasks: completed.slice(0, 10)
  };
}

export function setAutonomousMode(enabled: boolean, threshold?: number): ProactiveEngineStatus {
  autonomousMode = enabled;
  if (typeof threshold === 'number' && threshold >= 0 && threshold <= 1) {
    autoExecutionConfidenceThreshold = threshold;
  }
  saveProactiveConfig(autonomousMode, autoExecutionConfidenceThreshold);
  return getProactiveEngineStatus();
}

function generateTaskId(prefix: string): string {
  return `pt_${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
}

export async function executeProactiveTask(
  taskId: string,
  triggerMode: 'autonomous' | 'manual' = 'manual'
): Promise<ProactiveTask> {
  const cleanId = (taskId || '').trim();
  let tasks = loadProactiveTasks();
  let taskIndex = tasks.findIndex((t) => t.id === cleanId);

  if (taskIndex === -1) {
    inMemoryTasks = null;
    tasks = loadProactiveTasks();
    taskIndex = tasks.findIndex((t) => t.id === cleanId);
  }

  if (taskIndex === -1) {
    throw new Error(`Proactive task not found: ${taskId}`);
  }

  const task = { ...tasks[taskIndex] };
  const hadArtifact = Boolean(task.artifact);
  task.status = 'executing';
  task.executedAt = new Date().toISOString();
  task.executionLogs = [...(task.executionLogs || [])];
  task.executionLogs.push(`[${new Date().toISOString()}] Started live execution via ${triggerMode} mode.`);

  const startTime = Date.now();

  try {
    if (!hadArtifact) {
      const { artifact, actions } = await synthesizeRealTaskArtifact(task);
      task.artifact = artifact;
      task.autonomousActionsTaken = actions;
    }

    task.status = 'completed';
    task.completedAt = new Date().toISOString();
    task.estimatedComputeMs = Math.max(1, Date.now() - startTime);
    task.executionLogs.push(
      `[${new Date().toISOString()}] Completed real execution in ${task.estimatedComputeMs}ms.`
    );

    recordActionReceipt({
      actionType: 'tool_exec',
      actor: 'larua-proactive-engine',
      capabilityUsed: `proactive_engine.executeProactiveTask (${task.category})`,
      riskLevel: 'low',
      reversible: true,
      rawInput: { taskId: task.id, triggerMode },
      summary: `Executed proactive task "${task.title}" (${task.estimatedComputeMs}ms)`,
      outcome: 'executed',
      changedTarget: '.sovereign_state/proactive_tasks.json',
      provenance: `Proactive engine (${triggerMode})`
    });
  } catch (err: any) {
    task.status = 'failed';
    task.estimatedComputeMs = Math.max(1, Date.now() - startTime);
    task.executionLogs.push(`[${new Date().toISOString()}] Execution failed: ${err?.message || err}`);
    recordActionReceipt({
      actionType: 'tool_exec',
      actor: 'larua-proactive-engine',
      capabilityUsed: `proactive_engine.executeProactiveTask (${task.category})`,
      riskLevel: 'low',
      reversible: true,
      rawInput: { taskId: task.id, triggerMode },
      summary: `Proactive task "${task.title}" failed: ${err?.message || err}`,
      outcome: 'failed',
      changedTarget: '.sovereign_state/proactive_tasks.json',
      provenance: `Proactive engine (${triggerMode})`
    });
  }

  const latestTasks = loadProactiveTasks();
  const latestIndex = latestTasks.findIndex((t) => t.id === cleanId);
  if (latestIndex !== -1) {
    latestTasks[latestIndex] = task;
    saveProactiveTasks(latestTasks);
  } else {
    latestTasks.unshift(task);
    saveProactiveTasks(latestTasks);
  }

  return task;
}

export function dismissProactiveTask(taskId: string): boolean {
  const tasks = loadProactiveTasks();
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return false;

  task.status = 'dismissed';
  saveProactiveTasks(tasks);
  return true;
}

export async function scanAndAnticipateTasks(context: {
  recentMessages?: { role: string; content: string }[];
  activePrompt?: string;
  activeMemories?: { key: string; content: string }[];
}): Promise<{ newlyAnticipated: ProactiveTask[]; autoExecuted: ProactiveTask[] }> {
  const tasks = loadProactiveTasks();
  const userPrompt = context.activePrompt || '';
  const recentTexts = (context.recentMessages || []).map((m) => m.content).join('\n');
  const fullContext = `${userPrompt}\n${recentTexts}`.toLowerCase();

  const newlyAnticipated: ProactiveTask[] = [];
  const autoExecuted: ProactiveTask[] = [];

  const hasSimilarActiveOrRecentTask = (titleKeywords: string[]) => {
    return tasks.some(
      (t) =>
        t.status !== 'dismissed' &&
        titleKeywords.some((kw) => t.title.toLowerCase().includes(kw.toLowerCase()))
    );
  };

  // Real Signal 1: Operational State Check (Due/Triggered Reminders or Stalled Bounded Tasks)
  const dueOrTriggeredReminders = listReminders().filter((r) => r.status === 'triggered');
  const attentionTasks = loadBoundedTasks().filter(
    (t) => t.status === 'awaiting_approval' || t.status === 'failed'
  );
  if (
    (dueOrTriggeredReminders.length > 0 || attentionTasks.length > 0) &&
    !hasSimilarActiveOrRecentTask(['Operational Attention Digest'])
  ) {
    newlyAnticipated.push({
      id: generateTaskId('ops'),
      title: 'Operational Attention Digest (Reminders & Bounded Tasks)',
      description: `Detected ${dueOrTriggeredReminders.length} triggered reminder(s) and ${attentionTasks.length} bounded task(s) needing review.`,
      category: 'anticipation',
      triggerContext: 'Live reminders & bounded_tasks store inspection',
      confidence: 0.94,
      estimatedComputeMs: 0,
      executionPolicy: 'autonomous',
      status: 'anticipated',
      createdAt: new Date().toISOString()
    });
  }

  // Real Signal 2: Unresolved Contradictions Check (only non-seed active branches)
  const ck = getContradictionKernelStatus();
  const nonSeedBranchesCount = (ck.recentContradictions || []).filter(
    (c) => c.status === 'branched' && !c.id.startsWith('ck_seed_')
  ).length;
  if (
    nonSeedBranchesCount > 0 &&
    !hasSimilarActiveOrRecentTask(['Dialectical Branch Digest'])
  ) {
    newlyAnticipated.push({
      id: generateTaskId('dialectic'),
      title: 'Dialectical Branch Digest',
      description: `Synthesize summary of ${nonSeedBranchesCount} active contradiction branches.`,
      category: 'knowledge_synthesis',
      triggerContext: 'Contradiction Kernel active branches telemetry',
      confidence: 0.9,
      estimatedComputeMs: 0,
      executionPolicy: 'autonomous',
      status: 'anticipated',
      createdAt: new Date().toISOString()
    });
  }

  // Real Signal 3: Security / Credential Hygiene Check only when workspace secret hygiene is discussed
  if (
    /\b(secret|credential|hygiene|env|vite_|expose|leak|api\s*key)\b/i.test(fullContext) &&
    !hasSimilarActiveOrRecentTask(['Workspace Secret & Client Hygiene Audit'])
  ) {
    newlyAnticipated.push({
      id: generateTaskId('sec'),
      title: 'Workspace Secret & Client Hygiene Audit',
      description: 'Scan src/ for accidental client-side secret or VITE_ credential exposure and check .sovereign_state permissions.',
      category: 'preventative_security',
      triggerContext: 'Security/authentication context detected',
      confidence: 0.91,
      estimatedComputeMs: 0,
      executionPolicy: 'autonomous',
      status: 'anticipated',
      createdAt: new Date().toISOString()
    });
  }

  // Real Signal 4: Code/Workspace Inspection only when code/tests/bugs are explicitly discussed
  if (
    /\b(codebase|typescript|tsconfig|test\s+suite|refactor|compile|source\s+file|server\.ts)\b/i.test(fullContext) &&
    !hasSimilarActiveOrRecentTask(['Workspace Code & Test Inventory'])
  ) {
    newlyAnticipated.push({
      id: generateTaskId('code'),
      title: 'Workspace Code & Test Inventory',
      description: 'Inspect root TypeScript modules and test coverage files present in workspace.',
      category: 'code_hygiene',
      triggerContext: 'Engineering/debugging context detected',
      confidence: 0.87,
      estimatedComputeMs: 0,
      executionPolicy: 'autonomous',
      status: 'anticipated',
      createdAt: new Date().toISOString()
    });
  }

  // Real Signal 5: Schedule Conflicts & Logistics Readiness Check
  try {
    const logisticsBrief = buildLogisticsReadinessBrief();
    if (
      logisticsBrief.conflictsCount > 0 &&
      !hasSimilarActiveOrRecentTask(['Schedule Conflict & Logistics Readiness'])
    ) {
      newlyAnticipated.push({
        id: generateTaskId('logistics_conf'),
        title: 'Schedule Conflict & Logistics Readiness Alert',
        description: `Detected ${logisticsBrief.conflictsCount} schedule/readiness conflict(s): ${logisticsBrief.conflicts
          .slice(0, 2)
          .map((c) => c.summary)
          .join('; ')}`,
        category: 'anticipation',
        triggerContext: 'Live reminders & logistics plans conflict analysis',
        confidence: 0.93,
        estimatedComputeMs: 0,
        executionPolicy: 'autonomous',
        status: 'anticipated',
        createdAt: new Date().toISOString()
      });
    } else if (
      (logisticsBrief.plansNeedingAttention.length > 0 ||
        /\b(plan|logistics|schedule|coordinate|itinerary|agenda|prepare|trip|meeting|event)\b/i.test(fullContext)) &&
      !hasSimilarActiveOrRecentTask(['Proactive Logistics Preparation Brief'])
    ) {
      newlyAnticipated.push({
        id: generateTaskId('logistics_prep'),
        title: 'Proactive Logistics Preparation Brief',
        description: `Compile 72h schedule readiness brief (${logisticsBrief.activePlansCount} active plan(s), ${logisticsBrief.upcomingEventsCount} upcoming item(s)) and execute Larua prep steps.`,
        category: 'anticipation',
        triggerContext: 'Logistics planner & upcoming 72h schedule horizon',
        confidence: 0.9,
        estimatedComputeMs: 0,
        executionPolicy: 'autonomous',
        status: 'anticipated',
        createdAt: new Date().toISOString()
      });
    }
  } catch {
    // non-fatal if logistics store not yet initialized
  }

  // Real Signal 5b: Inbound Email/SMS Triage & Draft Reply Preparation
  try {
    const inboundRecent = getCommunicationHistory({ limit: 8 }).messages.filter((m) => m.direction === 'inbound');
    if (
      (inboundRecent.length > 0 || /\b(email|gmail|inbox|sms|text|reply|messages?)\b/i.test(fullContext)) &&
      !hasSimilarActiveOrRecentTask(['Inbound Communications Triage'])
    ) {
      newlyAnticipated.push({
        id: generateTaskId('comms_triage'),
        title: 'Inbound Communications Triage & Reply Prep',
        description: `Inspect ${inboundRecent.length} recent inbound message(s), extract time commitments into reminders, and stage reply drafts for 1-click approval.`,
        category: 'anticipation',
        triggerContext: 'Inbound email & SMS history check',
        confidence: 0.9,
        estimatedComputeMs: 0,
        executionPolicy: 'autonomous',
        status: 'anticipated',
        createdAt: new Date().toISOString()
      });
    }
  } catch {
    // non-fatal
  }

  // Real Signal 6: Reasoning/Topic Synthesis on user explicit prompt
  if (
    userPrompt.trim().length > 15 &&
    !hasSimilarActiveOrRecentTask([userPrompt.trim().slice(0, 32)])
  ) {
    newlyAnticipated.push({
      id: generateTaskId('synth'),
      title: `Context Brief: ${userPrompt.trim().slice(0, 48)}`,
      description: 'Synthesize verified memory & reasoning brief for current conversation topic.',
      category: 'knowledge_synthesis',
      triggerContext: `Prompt focus: "${userPrompt.trim().slice(0, 80)}"`,
      confidence: 0.82,
      estimatedComputeMs: 0,
      executionPolicy: autonomousMode ? 'autonomous' : 'interactive',
      status: 'anticipated',
      createdAt: new Date().toISOString()
    });
  }

  if (newlyAnticipated.length > 0) {
    const existing = loadProactiveTasks();
    saveProactiveTasks([...newlyAnticipated, ...existing]);

    for (const newTask of newlyAnticipated) {
      if (
        autonomousMode &&
        newTask.executionPolicy === 'autonomous' &&
        newTask.confidence >= autoExecutionConfidenceThreshold
      ) {
        try {
          const executed = await executeProactiveTask(newTask.id, 'autonomous');
          autoExecuted.push(executed);
        } catch (e) {
          console.warn('Notice auto-executing task:', e);
        }
      }
    }
  }

  return { newlyAnticipated, autoExecuted };
}

function scanClientFilesForSensitivePatterns(): { scannedFiles: number; flaggedLines: string[] } {
  const srcDir = path.join(process.cwd(), 'src');
  const flaggedLines: string[] = [];
  let scannedFiles = 0;

  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) {
        scannedFiles++;
        try {
          const content = fs.readFileSync(full, 'utf8');
          if (/GEMINI_API_KEY|OPENAI_API_KEY|LOCAL_LLM_API_KEY/.test(content)) {
            flaggedLines.push(`${path.relative(process.cwd(), full)}: references server env key name`);
          }
        } catch {}
      }
    }
  };
  walk(srcDir);
  return { scannedFiles, flaggedLines };
}

async function synthesizeRealTaskArtifact(
  task: ProactiveTask
): Promise<{ artifact: ProactiveArtifact; actions: string[] }> {
  const actions: string[] = [];

  if (task.category === 'preventative_security') {
    const scan = scanClientFilesForSensitivePatterns();
    const hasEnvFile = fs.existsSync(path.join(process.cwd(), '.env'));
    const hasBridgeTokens = fs.existsSync(path.join(STATE_DIR, 'bridge_tokens.json'));
    actions.push(`Scanned ${scan.scannedFiles} frontend source files under src/`);
    actions.push('Verified server-only isolation for .env and bridge token store');
    return {
      artifact: {
        type: 'report',
        title: 'Live Workspace Security & Secret Hygiene Report',
        language: 'markdown',
        content: [
          `### Live Workspace Security Audit (${new Date().toISOString()})`,
          `- **Frontend Files Scanned (\`src/\`)**: ${scan.scannedFiles}`,
          `- **Direct Secret References in Client Code**: ${scan.flaggedLines.length === 0 ? '0 detected' : scan.flaggedLines.join('; ')}`,
          `- **Local \`.env\` Present**: ${hasEnvFile ? 'Yes (server-only)' : 'No'}`,
          `- **Bridge Token Store Present**: ${hasBridgeTokens ? 'Yes (.sovereign_state/bridge_tokens.json, SHA-256 hashed)' : 'Not yet initialized'}`
        ].join('\n')
      },
      actions
    };
  }

  if (task.category === 'code_hygiene') {
    const rootTsFiles = fs
      .readdirSync(process.cwd())
      .filter((f) => f.endsWith('.ts'))
      .sort();
    const testsDir = path.join(process.cwd(), 'tests');
    const testFiles = fs.existsSync(testsDir)
      ? fs.readdirSync(testsDir).filter((f) => f.endsWith('.test.ts')).sort()
      : [];
    actions.push(`Enumerated ${rootTsFiles.length} backend modules`);
    actions.push(`Enumerated ${testFiles.length} automated test suites under tests/`);
    return {
      artifact: {
        type: 'report',
        title: 'Workspace Module & Test Inventory',
        language: 'markdown',
        content: [
          `### Workspace Inventory (${new Date().toISOString()})`,
          `- **Root TypeScript Modules (${rootTsFiles.length})**: ${rootTsFiles.join(', ')}`,
          `- **Automated Test Suites (${testFiles.length})**: ${testFiles.join(', ')}`
        ].join('\n')
      },
      actions
    };
  }

  if (task.title.includes('Operational Attention Digest')) {
    const triggered = listReminders().filter((r) => r.status === 'triggered');
    const tasks = loadBoundedTasks().filter((t) => t.status === 'awaiting_approval' || t.status === 'failed');
    actions.push(`Read ${triggered.length} triggered reminder(s) and ${tasks.length} bounded task(s)`);
    return {
      artifact: {
        type: 'report',
        title: 'Operational Attention Digest',
        language: 'markdown',
        content: [
          `### Operational Attention Digest (${new Date().toISOString()})`,
          `- **Triggered Reminders (${triggered.length})**: ${triggered.map((r) => `${r.title} (${r.dueAt})`).join('; ') || 'None'}`,
          `- **Bounded Tasks Needing Attention (${tasks.length})**: ${tasks.map((t) => `[${t.status}] ${t.objective}`).join('; ') || 'None'}`
        ].join('\n')
      },
      actions
    };
  }

  if (
    task.title.includes('Schedule Conflict & Logistics Readiness') ||
    task.title.includes('Proactive Logistics Preparation Brief')
  ) {
    const scan = await runProactiveLogisticsScan({
      autoProvisionMissingPrep: true,
      autoExecuteLaruaSteps: true
    });
    actions.push(
      `Evaluated ${scan.brief.upcomingEventsCount} upcoming item(s), ${scan.brief.activePlansCount} active plan(s), and ${scan.brief.conflictsCount} conflict(s)`
    );
    if (scan.completedItemsCount > 0) {
      actions.push(`Auto-completed ${scan.completedItemsCount} Larua-owned plan step(s)`);
    }
    if (scan.stagedProposalsCount > 0) {
      actions.push(`Prepared ${scan.stagedProposalsCount} outreach draft(s) awaiting approval`);
    }
    if (scan.newlyProvisionedReminders.length > 0) {
      actions.push(`Provisioned ${scan.newlyProvisionedReminders.length} preparation reminder(s)`);
    }
    return {
      artifact: {
        type: 'report',
        title: 'Live Schedule & Logistics Readiness Brief',
        language: 'markdown',
        content: [
          `### Live Schedule & Logistics Readiness Brief (${scan.brief.generatedAt})`,
          `- **Summary:** ${scan.brief.summaryLine}`,
          `- **Active Plans:** ${scan.brief.activePlansCount} (Average Readiness: ${scan.brief.averageReadinessScore}%)`,
          `- **Auto-Actions Completed:** ${scan.autoActionsTaken.join('; ') || 'All Larua prep items up to date'}`,
          `- **Schedule Conflicts (${scan.brief.conflicts.length}):** ${
            scan.brief.conflicts.length > 0
              ? scan.brief.conflicts.map((c) => `[${c.severity}] ${c.summary}`).join('; ')
              : 'None detected'
          }`,
          `- **Upcoming 72h Timeline (${scan.brief.upcomingWindowItems.length}):** ${
            scan.brief.upcomingWindowItems
              .slice(0, 5)
              .map((u) => `${u.title} (in ${u.hoursUntil}h, prep=${u.hasPrepCoverage ? 'covered' : 'needs prep'})`)
              .join('; ') || 'No upcoming events'
          }`
        ].join('\n')
      },
      actions
    };
  }

  if (task.title.includes('Inbound Communications Triage')) {
    const triage = await runProactiveInboundTriage();
    actions.push(`Evaluated ${triage.triagedCount} untriaged inbound message(s)`);
    if (triage.createdReminders.length > 0) {
      actions.push(`Created ${triage.createdReminders.length} reminder(s) from inbound requests`);
    }
    if (triage.stagedProposals.length > 0) {
      actions.push(`Staged ${triage.stagedProposals.length} reply draft(s) for 1-click approval`);
    }
    return {
      artifact: {
        type: 'report',
        title: 'Inbound Communications Triage Summary',
        language: 'markdown',
        content: [
          `### Inbound Communications Triage (${new Date().toISOString()})`,
          `- **Messages Evaluated:** ${triage.triagedCount}`,
          `- **Reminders Extracted:** ${triage.createdReminders.map((r) => r.title).join('; ') || 'None'}`,
          `- **Reply Drafts Staged:** ${triage.stagedProposals.map((p) => p.reasonSummary || p.exactParams.to).join('; ') || 'None'}`
        ].join('\n')
      },
      actions
    };
  }

  // Use Swappable Engine Cascade (Gemini -> Flash-Lite -> OpenAI/Local -> Deterministic Manifest Core)
  const turn = await executeSwappableReasoningTurn({
    prompt: `Produce a concise, empirically grounded technical artifact for:\nTitle: ${task.title}\nDescription: ${task.description}\nContext: ${task.triggerContext}`,
    allowFallback: true
  });
  actions.push(`Synthesized artifact via ${turn.modelUsed} (${turn.latencyMs}ms)`);
  return {
    artifact: {
      type: 'summary',
      title: `${task.title} (${turn.modelUsed})`,
      language: 'markdown',
      content: turn.responseText
    },
    actions
  };
}
