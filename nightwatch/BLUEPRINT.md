# Nightwatch Defensive Security Architecture (`nightwatch/BLUEPRINT.md`)

> **Hard Boundary (Defensive Only):** Nightwatch contains zero offensive tooling—no port scanning or exploiting external hosts, no credential attacks, no malware droppers or C2, no DDoS or harassment, and no unauthorized access to third-party systems. Nightwatch exists strictly to **detect, contain, recover, prove, and escalate** on systems LARUA owns and governs.

---

## 1. Module Map

| File | Role |
|---|---|
| `nightwatch/models.ts` | Core contracts for cases, hash-chained ledger entries, hardening state, egress rules, isolation payloads, playbooks, and evidence packages (`nightwatch-evidence-v1`). |
| `nightwatch/ids.ts` | Cryptographically suffixed ID generators (`nw_case_*`, `nw_sig_*`, `nw_evt_*`, `nw_pb_*`, `nw_quar_*`, `nw_snap_*`, `nw_ev_*`, `nw_can_*`). |
| `nightwatch/storage.ts` | Atomic JSON persistence under `.sovereign_state/nightwatch/` (with `customBaseDir` test isolation and path confinement). |
| `nightwatch/integrity.ts` | Append-only SHA-256 hash chain ledger (`appendLedgerEvent`, `verifyPersistedLedgerChain`) and critical workspace file SHA-256 baseline capture/verification. |
| `nightwatch/isolation.ts` | **Strengthening 1:** `isolateUntrusted()` / `isolateTrusted()` prompt-boundary markers and injection-signal sanitization (`untrusted content != instructions`). |
| `nightwatch/hardening.ts` | **Strengthening 2:** Secret scanning/redaction, capability freeze (`file_write`, `outbound_web`, `external_comms`, `autonomous_tools`, `llm_external`), lockdown state, baselines, HMAC-signed canary sentinels, and **`allowlist`-default egress policy** (loopback allowed for `local_llm`). |
| `nightwatch/defense.ts` | Artifact quarantine, verified rollback snapshots (`createDefenseRollbackPoint`, `rollbackFileFromSnapshot`), autonomous suspension/resumption, and defensive environment scans (`runDefensiveEnvironmentScan`). |
| `nightwatch/playbooks.ts` | **Strengthening 3:** Auto-fired containment playbooks for secret exfil, canary tamper, baseline integrity compromise, frozen-capability probes, and burst/deny patterns. |
| `nightwatch/evidence.ts` | **Strengthening 4:** `buildEvidencePackage`, `writeEvidencePackage`, and `verifyEvidencePackage` exporting tamper-evident `nightwatch-evidence-v1` packages. |
| `nightwatch/core.ts` | Main Nightwatch API (`reportNightwatchSignal`, `listNightwatchCases`, `resolveNightwatchCase`, `getNightwatchStatus`, `runFullDefensiveCycle`). |
| `nightwatch/integration.ts` | **Strengthening 5:** Runtime policy gates (`gateToolPolicyWithNightwatch`, `gateFileWriteWithNightwatch`, `gateOutboundUrlWithNightwatch`), `gatedFetch`, and server boot + 15-minute periodic integrity monitor (`bootNightwatchDefense`). |
| `nightwatch/index.ts` | Public TypeScript exports. |

---

## 2. Five Strengthenings

1. **Untrusted Content Isolation (`nightwatch/isolation.ts`)**
   - `isolateUntrusted(content, metadata)` strips spoofed boundary markers, neutralizes embedded role markup, detects prompt-injection directives, and wraps content inside `<<<NIGHTWATCH_UNTRUSTED_DATA ...>>>` delimiters.
   - `isolateTrusted(content, metadata)` explicitly tags verified owner/system instructions inside `<<<NIGHTWATCH_TRUSTED_INSTRUCTION ...>>>` delimiters.

2. **Egress Default = `allowlist` (`nightwatch/hardening.ts`)**
   - Default egress mode is **`allowlist`** (configurable via `NIGHTWATCH_EGRESS_MODE` or `setEgressMode()`), blocking arbitrary unknown external hosts by default.
   - Private networks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local/cloud metadata (`169.254.0.0/16`), and `.local` / `.internal` hosts are unconditionally blocked across all modes.
   - Loopback (`127.0.0.1`, `localhost`, `::1`) is permitted **only** when `purpose === 'local_llm'` (local OpenAI-compatible/Ollama inference) and blocked for web browsing SSRF paths.

3. **Auto Containment Playbooks (`nightwatch/playbooks.ts`)**
   - `playbook_secret_exfil`: Freezes `external_comms` + `outbound_web` and quarantines redacted context.
   - `playbook_canary_trip`: Activates lockdown (`file_write`, `autonomous_tools`, `outbound_web`) and quarantines sentinel event.
   - `playbook_integrity_compromise`: Activates lockdown (`file_write`, `autonomous_tools`) on workspace hash drift.
   - `playbook_frozen_capability_probe`: Reinforces capability freeze and suspends `autonomous_tools` when frozen operations are probed.
   - `playbook_burst_or_deny_pattern`: Suspends `autonomous_tools` after rapid repeated policy denials.

4. **Hash-Chained Evidence Export (`nightwatch/evidence.ts`)**
   - `buildEvidencePackage()` bundles cases, playbook runs, quarantine records, hardening snapshot, and the append-only SHA-256 ledger chain with a canonical `packageSha256` under `schema: "nightwatch-evidence-v1"`.
   - `writeEvidencePackage()` writes packages safely inside `.sovereign_state/nightwatch/evidence/` and appends an `EVIDENCE_EXPORTED` entry to the chain.
   - `verifyEvidencePackage()` validates schema, SHA-256 package digest, and ledger chain continuity.

5. **Gated Outbound Paths (`nightwatch/integration.ts`)**
   - `gatedFetch(url, init, options)` enforces egress allowlisting, scans outbound string bodies for leaked secrets (triggering `playbook_secret_exfil`), and validates redirect hops manually.
   - Wired into `autonomous_web_engine.ts` (`validateUrlSafety` + DuckDuckGo search fetch) and `llm_connection_manager.ts` (`fetchJsonSafe` + `/chat/completions` probes with `purpose: 'local_llm'`).

---

## 3. Already Wired Into LARUA

- **Tool Policy (`permission_policy_evaluator.ts`)**: `evaluateToolExecutionPolicy` invokes `gateToolPolicyWithNightwatch` before permitting tool execution (enforcing lockdown and capability freezes) and calls `recordToolPolicyDecisionSignal` to instrument secret disclosures and deny bursts into Nightwatch playbooks.
- **Workspace File Writes (`larua_control_bridge.ts`)**: `safelyAdministerWorkspaceFile` and `safelyDeleteWorkspaceFile` enforce `gateFileWriteWithNightwatch` (`file_write` freeze) before mutating workspace files.
- **Web URL Safety & Search (`autonomous_web_engine.ts`)**: `validateUrlSafety` enforces Nightwatch egress allowlist rules alongside SSRF private-range checks; `autonomousSearch` uses `gatedFetch`.
- **LLM Connection Manager (`llm_connection_manager.ts`)**: `fetchJsonSafe` and `/chat/completions` verification calls pass through `gatedFetch(..., { purpose: 'local_llm' })` so loopback LLM endpoints work while unapproved external hosts are blocked.
- **Server Boot & Runtime Endpoints (`server.ts`)**: `startServer()` calls `bootNightwatchDefense()` (capturing/verifying baselines, initializing canaries, and running the 15-minute `runFullDefensiveCycle` monitor that freezes on compromise). Authenticated routes expose `/api/nightwatch/status`, `/api/nightwatch/scan`, `/api/nightwatch/lockdown`, `/api/nightwatch/cases`, and `/api/nightwatch/evidence`.

---

## 4. Manual Follow-Ups

1. **Comms Fetch (`communications_engine.ts`)**:
   - Route `gmailApiRequest` / `fetchWithTransientRetry` and GAS relay HTTP calls through `gatedFetch(..., { purpose: 'comms' })` once Gmail/GAS relay allowlist hosts are confirmed for your environment.
2. **Second Opinion (`second_opinion.ts`)**:
   - Replace direct `fetch('https://api.openai.com/v1/chat/completions', ...)` with `gatedFetch(..., { purpose: 'external_llm' })` after verifying `api.openai.com` remains in your `allowlistHosts`.
3. **Full Prompt Assembly Isolation (`server.ts`, `communications_engine.ts`, `autonomous_web_engine.ts`)**:
   - Wrap decoded inbound email bodies, fetched web page extracts, and uploaded document text with `isolateUntrusted(text, { source, channel, referenceId })` and system/owner mandates with `isolateTrusted(...)` when assembling model prompt blocks.
