import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { redactSecrets } from './nightwatch/index.js';
import { appendToLedger } from './sovereign_spine.js';
import {
  applyControlledModification,
  validateModificationBoundary
} from './self_improvement_engine.js';
import type { SelfImprovementFilePatch, SelfImprovementProposal } from './src/types.js';

export type SandboxFailureClass =
  | 'none'
  | 'syntax_error'
  | 'type_error'
  | 'test_failure'
  | 'runtime_exception'
  | 'timeout'
  | 'disallowed_command';

export interface SandboxRunCommand {
  command: 'node' | 'npm' | 'npx' | 'tsx';
  args: string[];
  timeoutMs?: number;
}

export interface SandboxIterationRecord {
  iteration: number;
  passed: boolean;
  exitCode: number;
  failureClass: SandboxFailureClass;
  diagnosis: string;
  appliedPatchSummary?: string;
  stdoutExcerpt: string;
  stderrExcerpt: string;
  durationMs: number;
}

export interface SandboxCorrectionPatch {
  summary: string;
  filePatches: SelfImprovementFilePatch[];
}

export interface SandboxSelfCorrectionOptions {
  targetFiles: string[];
  initialFiles?: Array<{ path: string; content: string }>;
  verifyCommand: SandboxRunCommand;
  maxIterations?: number;
  promoteOnSuccess?: boolean;
  explicitApproval?: boolean;
  customRoot?: string;
  customBaseDir?: string;
  actor?: string;
  patchGenerator?: (ctx: {
    iteration: number;
    sandboxDir: string;
    failureClass: SandboxFailureClass;
    diagnosis: string;
    stdout: string;
    stderr: string;
    currentFiles: Record<string, string>;
  }) => Promise<SandboxCorrectionPatch | null> | SandboxCorrectionPatch | null;
}

export interface SandboxSelfCorrectionResult {
  runId: string;
  passed: boolean;
  promoted: boolean;
  promotionError?: string;
  iterationsExecuted: number;
  finalFailureClass: SandboxFailureClass;
  finalDiagnosis: string;
  targetFiles: string[];
  iterations: SandboxIterationRecord[];
  verifiedFiles?: Record<string, string>;
  startedAt: string;
  completedAt: string;
}

const ALLOWED_SANDBOX_BINARIES = new Set(['node', 'npm', 'npx', 'tsx']);

export function classifySandboxFailure(
  stdout: string,
  stderr: string,
  exitCode: number,
  timedOut = false
): { failureClass: SandboxFailureClass; diagnosis: string } {
  if (timedOut) {
    return {
      failureClass: 'timeout',
      diagnosis: 'Sandbox execution exceeded its bounded timeout and was terminated cleanly.'
    };
  }
  if (exitCode === 0) {
    return { failureClass: 'none', diagnosis: 'Sandbox verification passed with exit code 0.' };
  }
  const combined = `${stderr}\n${stdout}`;
  if (/SyntaxError|Unexpected token|Unexpected end of input|Transform failed/i.test(combined)) {
    const line = combined.split('\n').find((l) => /SyntaxError|Unexpected|Transform failed/i.test(l)) || '';
    return {
      failureClass: 'syntax_error',
      diagnosis: redactSecrets(line.trim() || 'JavaScript/TypeScript syntax error detected in sandbox.').redactedText.slice(0, 240)
    };
  }
  if (/error TS\d+|TypeError:|Cannot find name|is not assignable to type/i.test(combined)) {
    const line = combined.split('\n').find((l) => /error TS\d+|TypeError:|Cannot find name|is not assignable/i.test(l)) || '';
    return {
      failureClass: 'type_error',
      diagnosis: redactSecrets(line.trim() || 'Type or runtime type mismatch detected in sandbox.').redactedText.slice(0, 240)
    };
  }
  if (/AssertionError|\bnot ok\b|\bfail(?:ed)?:\s*[1-9]/i.test(combined)) {
    const line = combined.split('\n').find((l) => /AssertionError|\bnot ok\b|\bfail(?:ed)?:\s*[1-9]/i.test(l)) || '';
    return {
      failureClass: 'test_failure',
      diagnosis: redactSecrets(line.trim() || 'One or more assertions/tests failed inside the sandbox.').redactedText.slice(0, 240)
    };
  }
  const fallbackLine =
    combined
      .split('\n')
      .map((l) => l.trim())
      .find(Boolean) || `Exited with status ${exitCode}`;
  return {
    failureClass: 'runtime_exception',
    diagnosis: redactSecrets(fallbackLine).redactedText.slice(0, 240)
  };
}

function executeInSandboxDir(
  cmd: SandboxRunCommand,
  cwd: string
): Promise<{ passed: boolean; exitCode: number; stdout: string; stderr: string; timedOut: boolean; durationMs: number }> {
  const startMs = Date.now();
  const cleanBin = path.basename(String(cmd.command || '').trim());
  if (!ALLOWED_SANDBOX_BINARIES.has(cleanBin)) {
    return Promise.resolve({
      passed: false,
      exitCode: 126,
      stdout: '',
      stderr: `Disallowed sandbox binary "${cmd.command}".`,
      timedOut: false,
      durationMs: 0
    });
  }
  const timeoutMs = Math.max(500, Math.min(cmd.timeoutMs ?? 20_000, 45_000));
  const safeArgs = (cmd.args || []).map((a) => String(a));
  const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_ENV: 'test' };
  delete childEnv.NODE_TEST_CONTEXT;

  return new Promise((resolve) => {
    execFile(
      cleanBin,
      safeArgs,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 512 * 1024,
        env: childEnv
      },
      (err, stdout, stderr) => {
        const out = redactSecrets(String(stdout || '')).redactedText.slice(0, 6000);
        const errOut = redactSecrets(String(stderr || '')).redactedText.slice(0, 6000);
        const durationMs = Math.max(0, Date.now() - startMs);
        if (err) {
          const timedOut = Boolean((err as any).killed && (err as any).signal === 'SIGTERM');
          const code = typeof (err as any).status === 'number' ? (err as any).status : 1;
          resolve({ passed: false, exitCode: code, stdout: out, stderr: errOut || err.message, timedOut, durationMs });
        } else {
          resolve({ passed: true, exitCode: 0, stdout: out, stderr: errOut, timedOut: false, durationMs });
        }
      }
    );
  });
}

function resolveSafeRelativePath(rootDir: string, rawPath: string): string | null {
  const clean = String(rawPath || '').trim().replace(/\\/g, '/');
  if (!clean || clean.includes('\0') || path.isAbsolute(clean)) return null;
  const resolved = path.resolve(rootDir, clean);
  if (resolved !== rootDir && !resolved.startsWith(rootDir + path.sep)) return null;
  return path.relative(rootDir, resolved).replace(/\\/g, '/');
}

/**
 * Isolated temp-directory sandbox runner with closed-loop self-correction.
 * Never mutates the live workspace during failing iterations or experiments.
 * Promotes changes to the main workspace ONLY when promoteOnSuccess=true AND
 * sandbox verification passes AND security boundaries allow the target paths.
 */
export async function runSandboxedSelfCorrection(
  options: SandboxSelfCorrectionOptions
): Promise<SandboxSelfCorrectionResult> {
  const startedAt = new Date().toISOString();
  const runId = `sbx_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
  const workspaceRoot = options.customRoot ? path.resolve(options.customRoot) : process.cwd();
  const maxIterations = Math.max(1, Math.min(options.maxIterations ?? 3, 5));

  const targetFiles = Array.from(
    new Set((options.targetFiles || []).map((f) => String(f || '').trim()).filter(Boolean))
  );

  // Check boundary BEFORE copying or promoting anything
  const boundary = validateModificationBoundary(targetFiles, workspaceRoot, options.explicitApproval);
  if (!boundary.allowed && options.promoteOnSuccess) {
    return {
      runId,
      passed: false,
      promoted: false,
      promotionError: boundary.blockedReason || 'Target file is protected by immutable security boundary.',
      iterationsExecuted: 0,
      finalFailureClass: 'disallowed_command',
      finalDiagnosis: boundary.blockedReason || 'Target file cannot be promoted due to security policy.',
      targetFiles,
      iterations: [],
      startedAt,
      completedAt: new Date().toISOString()
    };
  }

  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'larua-sandbox-'));
  const iterations: SandboxIterationRecord[] = [];
  const currentFiles: Record<string, string> = {};

  try {
    // 1. Populate sandbox strictly from authorized relative paths
    for (const rel of targetFiles) {
      const safeRel = resolveSafeRelativePath(workspaceRoot, rel);
      if (!safeRel) continue;
      const srcPath = path.join(workspaceRoot, safeRel);
      const dstPath = path.join(sandboxDir, safeRel);
      const override = options.initialFiles?.find((f) => f.path.replace(/\\/g, '/') === safeRel);
      let content: string | null = null;
      if (override) {
        content = override.content;
      } else if (fs.existsSync(srcPath) && fs.statSync(srcPath).isFile()) {
        content = fs.readFileSync(srcPath, 'utf8');
      }
      if (content !== null) {
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        fs.writeFileSync(dstPath, content, 'utf8');
        currentFiles[safeRel] = content;
      }
    }

    for (const extra of options.initialFiles || []) {
      const safeRel = resolveSafeRelativePath(sandboxDir, extra.path);
      if (!safeRel || safeRel in currentFiles) continue;
      const dstPath = path.join(sandboxDir, safeRel);
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.writeFileSync(dstPath, extra.content, 'utf8');
      currentFiles[safeRel] = extra.content;
    }

    let lastPassed = false;
    let lastFailureClass: SandboxFailureClass = 'none';
    let lastDiagnosis = '';
    let lastPatchSummary: string | undefined;

    // 2. Closed-loop execute -> diagnose -> patch inside isolated sandbox
    for (let iter = 1; iter <= maxIterations; iter++) {
      const execOut = await executeInSandboxDir(options.verifyCommand, sandboxDir);
      const classified = classifySandboxFailure(
        execOut.stdout,
        execOut.stderr,
        execOut.exitCode,
        execOut.timedOut
      );

      iterations.push({
        iteration: iter,
        passed: execOut.passed,
        exitCode: execOut.exitCode,
        failureClass: classified.failureClass,
        diagnosis: classified.diagnosis,
        ...(lastPatchSummary ? { appliedPatchSummary: lastPatchSummary } : {}),
        stdoutExcerpt: execOut.stdout.slice(0, 1000),
        stderrExcerpt: execOut.stderr.slice(0, 1000),
        durationMs: execOut.durationMs
      });

      lastPassed = execOut.passed;
      lastFailureClass = classified.failureClass;
      lastDiagnosis = classified.diagnosis;
      lastPatchSummary = undefined;

      if (execOut.passed) break;
      if (iter >= maxIterations) break;
      if (!options.patchGenerator) break;

      const proposed = await options.patchGenerator({
        iteration: iter,
        sandboxDir,
        failureClass: classified.failureClass,
        diagnosis: classified.diagnosis,
        stdout: execOut.stdout,
        stderr: execOut.stderr,
        currentFiles: { ...currentFiles }
      });

      if (!proposed || !Array.isArray(proposed.filePatches) || proposed.filePatches.length === 0) {
        break;
      }

      let wroteAny = false;
      for (const fp of proposed.filePatches) {
        const safeRel = resolveSafeRelativePath(sandboxDir, fp.path);
        if (!safeRel) continue;
        const dstPath = path.join(sandboxDir, safeRel);
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        fs.writeFileSync(dstPath, fp.content, 'utf8');
        currentFiles[safeRel] = fp.content;
        wroteAny = true;
      }
      if (!wroteAny) break;
      lastPatchSummary = redactSecrets(proposed.summary || `Iteration ${iter} sandbox patch`).redactedText.slice(0, 180);
    }

    // 3. Only promote to main workspace when sandbox passed AND promotion explicitly requested
    let promoted = false;
    let promotionError: string | undefined;
    if (lastPassed && options.promoteOnSuccess && Object.keys(currentFiles).length > 0) {
      const promotePatches: SelfImprovementFilePatch[] = Object.entries(currentFiles)
        .filter(([rel]) => targetFiles.length === 0 || targetFiles.includes(rel))
        .map(([rel, content]) => ({
          path: rel,
          content,
          summary: `Verified sandbox promotion (${runId})`
        }));
      const proposal: SelfImprovementProposal = {
        id: runId,
        observationId: runId,
        signature: `sandbox_${runId}`,
        title: `Promote sandbox-verified changes (${promotePatches.length} file(s))`,
        rootCause: iterations[0]?.diagnosis || 'Sandbox verification requested',
        affectedComponents: promotePatches.map((p) => p.path),
        researchNotes: iterations.map((i) => `Iteration ${i.iteration}: ${i.diagnosis}`),
        implementationPlan: promotePatches.map((p) => `Update ${p.path} after sandbox verification passed`),
        targetScope: 'code',
        targetPaths: promotePatches.map((p) => p.path),
        filePatches: promotePatches,
        verificationPlan: {
          mode: 'command',
          command: options.verifyCommand.command,
          args: options.verifyCommand.args,
          expectedCriteria: ['Passed inside isolated sandbox before promotion']
        },
        boundaryCheck: boundary,
        createdAt: startedAt
      };
      const modRes = applyControlledModification(proposal, {
        customRoot: workspaceRoot,
        customBaseDir: options.customBaseDir,
        explicitApproval: options.explicitApproval,
        actor: options.actor || 'sandbox_runner'
      });
      if (modRes.success) {
        promoted = true;
      } else {
        promotionError = modRes.error || 'Failed to promote verified sandbox files.';
      }
    }

    appendToLedger(
      lastPassed ? 'SANDBOX_VERIFICATION_PASSED' : 'SANDBOX_VERIFICATION_FAILED',
      {
        runId,
        targetFiles,
        iterationsExecuted: iterations.length,
        promoted,
        finalFailureClass: lastFailureClass,
        finalDiagnosis: lastDiagnosis
      },
      options.customBaseDir
    );

    return {
      runId,
      passed: lastPassed,
      promoted,
      ...(promotionError ? { promotionError } : {}),
      iterationsExecuted: iterations.length,
      finalFailureClass: lastFailureClass,
      finalDiagnosis: lastDiagnosis,
      targetFiles,
      iterations,
      ...(lastPassed ? { verifiedFiles: { ...currentFiles } } : {}),
      startedAt,
      completedAt: new Date().toISOString()
    };
  } finally {
    // Always delete temporary sandbox directory cleanly
    try {
      fs.rmSync(sandboxDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}
