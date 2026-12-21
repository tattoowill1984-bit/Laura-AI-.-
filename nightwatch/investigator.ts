import fs from 'node:fs';
import path from 'node:path';
import type {
  EvidenceSourceKind,
  InvestigationFindingRecord,
  NightwatchCase,
  NightwatchSeverity,
  NightwatchSignalKind,
  NightwatchVerdict,
  QuarantineArtifactRecord,
  ThreatIntelLookupResult
} from './models.js';
import { createFindingId } from './ids.js';
import { appendLedgerEvent } from './integrity.js';
import {
  loadCases,
  loadInvestigationFindings,
  saveCases,
  saveInvestigationFindings
} from './storage.js';
import { reportNightwatchSignal } from './core.js';
import { analyzePromptInjection } from './isolation.js';
import {
  analyzeAndroidApkSafely,
  analyzeJavaScriptAstSafely,
  analyzeStaticMalwareIndicators,
  analyzeUrlPhishingRisk,
  auditWorkspaceSecurityDefensively,
  computeFileDigests,
  type AnalyzerFinding
} from './analyzers.js';
import {
  lookupHashThreatIntel,
  lookupPackageVulnerabilitiesOsv,
  lookupUrlThreatIntel,
  type ThreatIntelLookupOptions
} from './threat_intel.js';
import { quarantineFileToVault } from './vault.js';
import { getDefenseState } from '../ransomware_defense_engine.js';

export interface InvestigateArtifactInput {
  targetType: 'auto' | 'file' | 'script' | 'apk' | 'url' | 'text';
  targetLabel?: string;
  filePath?: string; // Workspace-confined relative path
  contentBase64?: string;
  contentText?: string;
  url?: string;
  staticHtmlSnippet?: string;
  autoQuarantine?: boolean; // Defaults to true for suspicious/confirmed file artifacts (reversible vault copy!)
  moveOriginalOnQuarantine?: boolean; // Defaults to false unless explicitly requested
  queryThreatIntel?: boolean; // Defaults to true
}

export interface InvestigationOutcome {
  caseRecord: NightwatchCase | null;
  verdict: NightwatchVerdict | 'clean';
  verdictReason: string;
  confidence: 'high' | 'medium' | 'low';
  findings: InvestigationFindingRecord[];
  threatIntelResults: ThreatIntelLookupResult[];
  quarantinedRecord: QuarantineArtifactRecord | null;
  digests?: { sha256: string; sha1: string; md5: string; entropy: number; magicType: string; sizeBytes: number };
  apkSummary?: ReturnType<typeof analyzeAndroidApkSafely>;
  astSummary?: { parsedOk: boolean; parseError?: string; nodesInspected: number; extractedUrls: string[] };
  limitations: string[];
}

function highestSeverity(severities: NightwatchSeverity[]): NightwatchSeverity {
  if (severities.includes('critical')) return 'critical';
  if (severities.includes('high')) return 'high';
  if (severities.includes('medium')) return 'medium';
  return 'low';
}

function pickOverallVerdict(findings: AnalyzerFinding[]): {
  verdict: NightwatchVerdict | 'clean';
  confidence: 'high' | 'medium' | 'low';
  reason: string;
} {
  if (findings.length === 0) {
    return {
      verdict: 'clean',
      confidence: 'medium',
      reason: 'No local or configured threat-intel indicators detected (unconfigured external engines were skipped).'
    };
  }
  const confirmed = findings.filter((f) => f.verdict === 'confirmed_threat');
  if (confirmed.length > 0) {
    return {
      verdict: 'confirmed_threat',
      confidence: 'high',
      reason: `Authoritative evidence confirmed threat: ${confirmed.map((c) => c.title).slice(0, 3).join('; ')}.`
    };
  }
  const suspicious = findings.filter((f) => f.verdict === 'suspicious_indicator');
  if (suspicious.length > 0) {
    const highConf = suspicious.some((s) => s.confidence === 'high');
    return {
      verdict: 'suspicious_indicator',
      confidence: highConf ? 'high' : 'medium',
      reason: `Detected ${suspicious.length} suspicious indicator(s) without authoritative malware DB confirmation. Do NOT treat as confirmed malware until corroborated.`
    };
  }
  return {
    verdict: 'inconclusive',
    confidence: 'low',
    reason: 'Analysis was inconclusive due to missing data, malformed input, or unconfigured external engines.'
  };
}

function inferSignalKind(artifactType: InvestigationFindingRecord['artifactType'], verdict: NightwatchVerdict | 'clean'): NightwatchSignalKind {
  if (artifactType === 'apk') return 'apk_risk_detected';
  if (artifactType === 'url') return 'suspicious_url';
  if (artifactType === 'text') return 'prompt_injection_detected';
  if (artifactType === 'workspace_audit') return 'vulnerability_found';
  if (artifactType === 'behavioral') return 'behavioral_anomaly';
  return verdict === 'confirmed_threat' ? 'threat_intel_hit' : 'malware_indicator';
}

function persistFindingsAndCase(params: {
  target: string;
  artifactType: InvestigationFindingRecord['artifactType'];
  rawFindings: AnalyzerFinding[];
  digests?: { sha256: string; sha1?: string; md5?: string };
  threatIntelResults: ThreatIntelLookupResult[];
  customBaseDir?: string;
}): {
  caseRecord: NightwatchCase | null;
  savedFindings: InvestigationFindingRecord[];
  overall: ReturnType<typeof pickOverallVerdict>;
} {
  const overall = pickOverallVerdict(params.rawFindings);
  const now = new Date().toISOString();

  const savedFindings: InvestigationFindingRecord[] = params.rawFindings.map((f) => ({
    findingId: createFindingId(),
    createdAt: now,
    target: params.target,
    artifactType: params.artifactType,
    evidenceSource: f.evidenceSource,
    verdict: f.verdict,
    severity: f.severity,
    confidence: f.confidence,
    title: f.title,
    summary: f.summary,
    matchedIndicators: f.matchedIndicators,
    ...(params.digests ? { digests: params.digests } : {}),
    ...(f.details ? { details: f.details } : {})
  }));

  if (savedFindings.length === 0) {
    return { caseRecord: null, savedFindings: [], overall };
  }

  const allExisting = loadInvestigationFindings(params.customBaseDir);
  const severity = highestSeverity(savedFindings.map((f) => f.severity));
  const signalKind = inferSignalKind(params.artifactType, overall.verdict);
  const outcome = reportNightwatchSignal(
    {
      kind: signalKind,
      severity,
      source: 'nightwatch-investigator',
      summary: `${overall.verdict === 'confirmed_threat' ? '[CONFIRMED]' : '[SUSPICIOUS]'} ${params.target}: ${savedFindings[0].title}${savedFindings.length > 1 ? ` (+${savedFindings.length - 1} more)` : ''}`,
      target: params.target,
      autoPlaybook: false,
      metadata: {
        verdict: overall.verdict,
        findingCount: savedFindings.length,
        sources: Array.from(new Set(savedFindings.map((f) => f.evidenceSource))),
        sha256: params.digests?.sha256 || null
      }
    },
    params.customBaseDir
  );

  const caseId = outcome.caseRecord.caseId;
  for (const sf of savedFindings) sf.caseId = caseId;
  allExisting.push(...savedFindings);
  saveInvestigationFindings(allExisting, params.customBaseDir);

  const cases = loadCases(params.customBaseDir);
  const cIdx = cases.findIndex((c) => c.caseId === caseId);
  let finalCase = outcome.caseRecord;
  if (cIdx !== -1) {
    const sources = Array.from(
      new Set<EvidenceSourceKind>([
        ...(cases[cIdx].evidenceSources || []),
        ...savedFindings.map((f) => f.evidenceSource)
      ])
    );
    cases[cIdx] = {
      ...cases[cIdx],
      status: cases[cIdx].status === 'open' ? 'investigating' : cases[cIdx].status,
      verdict: overall.verdict === 'clean' ? 'false_positive' : overall.verdict,
      verdictReason: overall.reason,
      confidence: overall.confidence,
      evidenceSources: sources,
      findingIds: [...(cases[cIdx].findingIds || []), ...savedFindings.map((f) => f.findingId)],
      updatedAt: new Date().toISOString()
    };
    saveCases(cases, params.customBaseDir);
    finalCase = cases[cIdx];
  }

  return { caseRecord: finalCase, savedFindings, overall };
}

function threatIntelToFindings(results: ThreatIntelLookupResult[]): AnalyzerFinding[] {
  const out: AnalyzerFinding[] = [];
  for (const r of results) {
    if (r.status === 'hit') {
      const isMalwareDb = r.provider === 'malwarebazaar' || r.provider === 'urlhaus';
      out.push({
        evidenceSource: r.provider === 'osv' ? 'vuln_audit' : isMalwareDb ? 'malware_db' : 'external_av',
        verdict: r.provider === 'osv' ? 'suspicious_indicator' : 'confirmed_threat',
        severity: r.provider === 'osv' ? 'high' : 'critical',
        confidence: 'high',
        title: `${r.provider} confirmed hit on ${r.indicator}`,
        summary: r.summary,
        matchedIndicators: [r.provider, ...(r.rawTags || [])],
        details: {
          maliciousCount: r.maliciousCount,
          suspiciousCount: r.suspiciousCount,
          totalEngines: r.totalEngines,
          referenceUrl: r.referenceUrl
        }
      });
    } else if (r.status === 'unknown' && (r.suspiciousCount || 0) > 0) {
      out.push({
        evidenceSource: 'external_av',
        verdict: 'suspicious_indicator',
        severity: 'medium',
        confidence: 'medium',
        title: `${r.provider} flagged suspicious indicators`,
        summary: r.summary,
        matchedIndicators: [r.provider]
      });
    }
  }
  return out;
}

export async function investigateArtifact(
  input: InvestigateArtifactInput,
  options: {
    workspaceRoot?: string;
    customBaseDir?: string;
    threatIntelOptions?: ThreatIntelLookupOptions;
  } = {}
): Promise<InvestigationOutcome> {
  const queryThreatIntel = input.queryThreatIntel !== false;
  const autoQuarantine = input.autoQuarantine !== false;
  const tiOpts: ThreatIntelLookupOptions = {
    customBaseDir: options.customBaseDir,
    ...(options.threatIntelOptions || {})
  };
  const limitations: string[] = [];
  const rawFindings: AnalyzerFinding[] = [];
  let threatIntelResults: ThreatIntelLookupResult[] = [];
  let digests: InvestigationOutcome['digests'];
  let apkSummary: ApkInspectionSummary | undefined;
  let astSummary: InvestigationOutcome['astSummary'];
  let quarantinedRecord: QuarantineArtifactRecord | null = null;

  // 1. URL Investigation
  if (input.targetType === 'url' || (input.targetType === 'auto' && input.url)) {
    const rawUrl = String(input.url || '').trim();
    const urlCheck = analyzeUrlPhishingRisk(rawUrl, input.staticHtmlSnippet);
    rawFindings.push(...urlCheck.findings);

    if (queryThreatIntel && urlCheck.hostname) {
      threatIntelResults = await lookupUrlThreatIntel(urlCheck.normalizedUrl, tiOpts);
      rawFindings.push(...threatIntelToFindings(threatIntelResults));
      for (const r of threatIntelResults) {
        if (r.status === 'unconfigured' || r.status === 'skipped_egress' || r.status === 'error') {
          limitations.push(r.summary);
        }
      }
    }

    const persisted = persistFindingsAndCase({
      target: urlCheck.defangedUrl,
      artifactType: 'url',
      rawFindings,
      threatIntelResults,
      customBaseDir: options.customBaseDir
    });

    return {
      caseRecord: persisted.caseRecord,
      verdict: persisted.overall.verdict,
      verdictReason: persisted.overall.reason,
      confidence: persisted.overall.confidence,
      findings: persisted.savedFindings,
      threatIntelResults,
      quarantinedRecord: null,
      limitations
    };
  }

  // 2. Text / Prompt-Injection Investigation
  if (input.targetType === 'text' || (input.targetType === 'auto' && input.contentText && !input.filePath && !input.contentBase64)) {
    const text = String(input.contentText || '');
    const label = input.targetLabel || 'text_input';
    const inj = analyzePromptInjection(text);

    if (inj.verdict !== 'clean') {
      rawFindings.push({
        evidenceSource: 'prompt_injection',
        verdict: inj.verdict === 'confirmed_injection_attempt' ? 'confirmed_threat' : 'suspicious_indicator',
        severity: inj.severity,
        confidence: inj.verdict === 'confirmed_injection_attempt' ? 'high' : 'medium',
        title:
          inj.verdict === 'confirmed_injection_attempt'
            ? 'Direct prompt-injection attack detected'
            : 'Suspicious prompt-injection indicator(s)',
        summary: inj.summary,
        matchedIndicators: inj.matches.map((m) => m.label),
        details: { riskScore: inj.riskScore, categories: inj.categories, matches: inj.matches }
      });
    }

    // Also run static signature check if snippet looks like code/script
    const staticCheck = analyzeStaticMalwareIndicators(Buffer.from(text, 'utf8'), label);
    digests = staticCheck.digests;
    rawFindings.push(...staticCheck.findings);

    if (/\b(?:function|const|let|var|import|export|require\(|eval\(|fetch\(|child_process)\b/.test(text)) {
      const ast = analyzeJavaScriptAstSafely(text, label);
      astSummary = {
        parsedOk: ast.parsedOk,
        parseError: ast.parseError,
        nodesInspected: ast.nodesInspected,
        extractedUrls: ast.extractedUrls
      };
      rawFindings.push(...ast.findings);
      if (!ast.parsedOk && ast.parseError) limitations.push(ast.parseError);
    }

    limitations.push('Zero-execution policy: analyzed strictly via static rules and in-process AST parsing (no runtime sandbox).');

    const persisted = persistFindingsAndCase({
      target: label,
      artifactType: 'text',
      rawFindings,
      digests: { sha256: digests.sha256, sha1: digests.sha1, md5: digests.md5 },
      threatIntelResults,
      customBaseDir: options.customBaseDir
    });

    return {
      caseRecord: persisted.caseRecord,
      verdict: persisted.overall.verdict,
      verdictReason: persisted.overall.reason,
      confidence: persisted.overall.confidence,
      findings: persisted.savedFindings,
      threatIntelResults,
      quarantinedRecord: null,
      digests,
      astSummary,
      limitations
    };
  }

  // 3. File / Script / APK Investigation
  let buf: Buffer;
  let targetLabel = input.targetLabel || 'artifact';
  let resolvedRelPath: string | undefined;

  if (input.filePath) {
    const root = path.resolve(options.workspaceRoot || process.cwd());
    const cleanRel = input.filePath.replace(/\\/g, '/').replace(/^\/+/, '');
    const full = path.resolve(root, cleanRel);
    if (full === root || !full.startsWith(root + path.sep)) {
      throw new Error(`Access denied: "${input.filePath}" escapes workspace boundary.`);
    }
    if (!fs.existsSync(full)) {
      throw new Error(`File not found: ${cleanRel}`);
    }
    const stat = fs.statSync(full);
    if (!stat.isFile()) throw new Error(`Target is not a regular file: ${cleanRel}`);
    if (stat.size > 50 * 1024 * 1024) throw new Error(`File exceeds 50 MB inspection limit (${stat.size} bytes).`);
    buf = fs.readFileSync(full);
    resolvedRelPath = cleanRel;
    targetLabel = input.targetLabel || cleanRel;
  } else if (input.contentBase64) {
    const cleanB64 = input.contentBase64.includes('base64,')
      ? input.contentBase64.split('base64,')[1] || ''
      : input.contentBase64;
    buf = Buffer.from(cleanB64, 'base64');
  } else if (input.contentText) {
    buf = Buffer.from(input.contentText, 'utf8');
  } else {
    throw new Error('Provide filePath, url, contentBase64, or contentText to investigate.');
  }

  const fileDigests = computeFileDigests(buf);
  digests = fileDigests;
  const staticRes = analyzeStaticMalwareIndicators(buf, targetLabel);
  rawFindings.push(...staticRes.findings);

  const isApk =
    input.targetType === 'apk' ||
    targetLabel.toLowerCase().endsWith('.apk') ||
    (fileDigests.magicType === 'zip_archive' && buf.includes(Buffer.from('AndroidManifest.xml')));

  let artifactType: InvestigationFindingRecord['artifactType'] = isApk ? 'apk' : 'file';

  if (isApk) {
    apkSummary = analyzeAndroidApkSafely(buf, targetLabel);
    rawFindings.push(...apkSummary.findings);
    limitations.push('APK analyzed statically in Node (AXML/DEX strings/signing certs). Full Java decompilation (jadx) is not installed in this container.');
  } else if (
    input.targetType === 'script' ||
    /\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(targetLabel) ||
    fileDigests.magicType === 'text_or_script'
  ) {
    artifactType = /\.(?:js|mjs|cjs|jsx)$/i.test(targetLabel) ? 'script' : artifactType;
    const textSample = buf.subarray(0, Math.min(buf.length, 150_000)).toString('utf8');

    // Prompt-injection check on text/script documents too
    const inj = analyzePromptInjection(textSample);
    if (inj.verdict !== 'clean') {
      rawFindings.push({
        evidenceSource: 'prompt_injection',
        verdict: inj.verdict === 'confirmed_injection_attempt' ? 'confirmed_threat' : 'suspicious_indicator',
        severity: inj.severity,
        confidence: inj.verdict === 'confirmed_injection_attempt' ? 'high' : 'medium',
        title: `Prompt-injection indicators inside ${targetLabel}`,
        summary: inj.summary,
        matchedIndicators: inj.matches.map((m) => m.label)
      });
    }

    if (/\.(?:js|mjs|cjs|jsx)$/i.test(targetLabel) || input.targetType === 'script') {
      const ast = analyzeJavaScriptAstSafely(textSample, targetLabel);
      astSummary = {
        parsedOk: ast.parsedOk,
        parseError: ast.parseError,
        nodesInspected: ast.nodesInspected,
        extractedUrls: ast.extractedUrls
      };
      rawFindings.push(...ast.findings);
      if (!ast.parsedOk && ast.parseError) limitations.push(ast.parseError);
    }
  }

  if (queryThreatIntel) {
    threatIntelResults = await lookupHashThreatIntel(fileDigests.sha256, tiOpts);
    rawFindings.push(...threatIntelToFindings(threatIntelResults));
    for (const r of threatIntelResults) {
      if (r.status === 'unconfigured' || r.status === 'skipped_egress' || r.status === 'error') {
        limitations.push(r.summary);
      }
    }
  }

  limitations.push('No untrusted code was executed on the host. No local ClamAV/YARA daemon or OS VM sandbox is installed here.');

  const persisted = persistFindingsAndCase({
    target: targetLabel,
    artifactType,
    rawFindings,
    digests: { sha256: fileDigests.sha256, sha1: fileDigests.sha1, md5: fileDigests.md5 },
    threatIntelResults,
    customBaseDir: options.customBaseDir
  });

  // Auto-quarantine risky files (reversible locked vault copy; permanent deletion ALWAYS awaits owner approval!)
  const shouldAutoQuarantine =
    autoQuarantine &&
    persisted.overall.verdict !== 'clean' &&
    persisted.overall.verdict !== 'inconclusive';

  if (shouldAutoQuarantine) {
    const quarantineVerdict: NightwatchVerdict =
      persisted.overall.verdict === 'confirmed_threat' ? 'confirmed_threat' : 'suspicious_indicator';
    try {
      quarantinedRecord = quarantineFileToVault(
        {
          ...(resolvedRelPath ? { targetPath: resolvedRelPath } : { contentBuffer: buf, filenameHint: targetLabel }),
          reason: `Auto-quarantined by Nightwatch (${quarantineVerdict}): ${persisted.savedFindings[0]?.title || 'security indicator'}`,
          verdict: quarantineVerdict,
          caseId: persisted.caseRecord?.caseId,
          actor: 'nightwatch-investigator',
          moveFile: Boolean(input.moveOriginalOnQuarantine && resolvedRelPath)
        },
        {
          workspaceRoot: options.workspaceRoot,
          customBaseDir: options.customBaseDir
        }
      );
    } catch (qErr: any) {
      limitations.push(`Auto-quarantine skipped: ${qErr?.message || 'vault error'}`);
    }
  }

  return {
    caseRecord: persisted.caseRecord,
    verdict: persisted.overall.verdict,
    verdictReason: persisted.overall.reason,
    confidence: persisted.overall.confidence,
    findings: persisted.savedFindings,
    threatIntelResults,
    quarantinedRecord,
    digests: fileDigests,
    apkSummary,
    astSummary,
    limitations
  };
}

/**
 * Runs defensive workspace code & dependency security audit (including free OSV.dev advisory lookup).
 */
export async function runDefensiveWorkspaceSecurityAudit(options: {
  workspaceRoot?: string;
  customBaseDir?: string;
  includeOsv?: boolean;
  threatIntelOptions?: ThreatIntelLookupOptions;
} = {}): Promise<{
  filesScanned: number;
  dependenciesChecked: number;
  findings: AnalyzerFinding[];
  osvResults: ThreatIntelLookupResult[];
  limitations: string[];
}> {
  const local = auditWorkspaceSecurityDefensively(options.workspaceRoot || process.cwd());
  const findings = [...local.findings];
  const limitations: string[] = [
    'Defensive static audit only — no exploits generated or tested against external systems.'
  ];
  let osvResults: ThreatIntelLookupResult[] = [];

  if (options.includeOsv !== false && local.dependencies.length > 0) {
    osvResults = await lookupPackageVulnerabilitiesOsv(local.dependencies, {
      customBaseDir: options.customBaseDir,
      ...(options.threatIntelOptions || {})
    });
    findings.push(...threatIntelToFindings(osvResults));
    for (const r of osvResults) {
      if (r.status === 'skipped_egress' || r.status === 'error') {
        limitations.push(r.summary);
      }
    }
  }

  return {
    filesScanned: local.filesScanned,
    dependenciesChecked: local.dependencies.length,
    findings,
    osvResults,
    limitations
  };
}

/**
 * Correlates recent Nightwatch signals & ransomware state into behavioral anomaly insights.
 * Never mistakes suspicious bursts for confirmed malware.
 */
export function correlateBehavioralAnomalies(customBaseDir?: string): {
  anomalies: Array<{
    code: string;
    severity: NightwatchSeverity;
    verdict: NightwatchVerdict;
    summary: string;
    relatedCaseIds: string[];
  }>;
} {
  const cases = loadCases(customBaseDir);
  const windowCutoff = Date.now() - 60 * 60 * 1000; // last hour
  const recentOpen = cases.filter(
    (c) => c.status !== 'resolved' && Date.parse(c.updatedAt || c.createdAt) >= windowCutoff
  );

  const anomalies: Array<{
    code: string;
    severity: NightwatchSeverity;
    verdict: NightwatchVerdict;
    summary: string;
    relatedCaseIds: string[];
  }> = [];

  const injectionCases = recentOpen.filter((c) => c.kind === 'prompt_injection_detected');
  if (injectionCases.length >= 2) {
    anomalies.push({
      code: 'repeated_prompt_injection_probes',
      severity: 'high',
      verdict: 'suspicious_indicator',
      summary: `${injectionCases.length} prompt-injection cases triggered within the last hour (possible coordinated probing).`,
      relatedCaseIds: injectionCases.map((c) => c.caseId)
    });
  }

  const egressCases = recentOpen.filter((c) => c.kind === 'egress_blocked');
  if (egressCases.length >= 3) {
    anomalies.push({
      code: 'egress_denial_burst',
      severity: 'medium',
      verdict: 'suspicious_indicator',
      summary: `${egressCases.length} outbound egress blocks in the last hour.`,
      relatedCaseIds: egressCases.map((c) => c.caseId)
    });
  }

  const rw = getDefenseState(customBaseDir);
  if (rw.containmentActive || rw.state === 'CRITICAL_EMERGENCY') {
    anomalies.push({
      code: 'ransomware_containment_active',
      severity: 'critical',
      verdict: 'confirmed_threat',
      summary: `Ransomware defense is in ${rw.state}: ${rw.stateReason}`,
      relatedCaseIds: []
    });
  }

  return { anomalies };
}

export function markCaseFalsePositive(
  caseId: string,
  reason: string,
  actor = 'owner',
  customBaseDir?: string
): NightwatchCase | null {
  const cases = loadCases(customBaseDir);
  const idx = cases.findIndex((c) => c.caseId === caseId);
  if (idx === -1) return null;

  const now = new Date().toISOString();
  cases[idx] = {
    ...cases[idx],
    status: 'resolved',
    verdict: 'false_positive',
    verdictReason: reason.trim() || 'Reviewed and cleared as false positive.',
    resolvedAt: now,
    updatedAt: now,
    resolutionNote: `False positive: ${reason.trim() || 'Verified benign by owner'}`
  };
  saveCases(cases, customBaseDir);

  appendLedgerEvent(
    {
      eventType: 'CASE_MARKED_FALSE_POSITIVE',
      actor,
      caseId,
      summary: `Marked case ${caseId} as false positive: ${cases[idx].verdictReason}`,
      details: { verdict: 'false_positive' }
    },
    customBaseDir
  );

  return cases[idx];
}

// Re-export type alias used internally
type ApkInspectionSummary = ReturnType<typeof analyzeAndroidApkSafely>;
