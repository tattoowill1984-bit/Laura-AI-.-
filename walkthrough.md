# Security Summary

**Reviewed Files**: 28 core backend, analyzer, egress, and frontend UI files (`server.ts`, `document_analyzer.ts`, `sovereign_intelligence_synthesizer.ts`, `autonomous_web_engine.ts`, `nightwatch/hardening.ts`, `nightwatch/integration.ts`, `telegram_bridge.ts`, `second_opinion.ts`, `visual_multimodal_engine.ts`, `src/App.tsx`, `src/components/ChatInput.tsx`, `src/components/ChatMessage.tsx`, `src/components/PersistentKnowledgeBaseView.tsx`, and all telemetry/gateway views)
**Issues Resolved**: 11

### Issues Resolved
| Area | File | Line | What Was Happening | Impact | Status | How It Was Fixed |
|---|---|---|---|---|---|---|
| Tool Execution Privilege Escalation | `server.ts` | 5702 | Any `INSPECT` token could execute mutating system tools via `POST /api/mind/tool-exec`. | High | Fixed | Split permissions via `isToolAllowedForRole` (`server.ts:1126`): read-only tools allow `INSPECT`, while all mutating/command tools require `OPERATE`. |
| Identity State Mass Assignment | `server.ts` | 5742 | `POST /api/mind/identity` merged arbitrary `req.body` keys directly onto the stored identity object. | High | Fixed | Replaced spread merge with explicit schema allowlist and numeric bounds clamping in `sanitizeIdentityPatch` (`server.ts:1150`). |
| Unauthenticated API & Stream Routes | `server.ts` | 3857, 4594, 8112 | Read, export, executive stream, and diagnostic routes lacked session/role checks and frontend auth headers. | High | Fixed | Gated endpoints with `INSPECT`/`OPERATE`/`ADMINISTER` authorization (`isAuthorizedCaller` or trusted dev workspace), gated `EventSource` in `src/App.tsx` on authenticated sessions, and added `getLaruaAuthHeaders()` across all UI views. |
| Dynamic Code Evaluation | `sovereign_intelligence_synthesizer.ts` | 491 | Simple arithmetic evaluation passed user-supplied expressions to `new Function(...)`. | High | Fixed | Replaced dynamic code evaluation with a pure recursive-descent parser (`safeEvaluateArithmeticTokens`, lines 410–480) restricted to numeric literals and `+ - * / % ( )`. |
| SSRF IPv6 Bracket, CGNAT & DNS Rebinding | `autonomous_web_engine.ts` | 199, 359 | Bracketed IPv6 (`[::1]`), `100.64.0.0/10` shared ranges, and DNS records resolving publicly then rebinding to private IPs bypassed checks. | High | Fixed | Stripped IPv6 brackets, blocked IPv6 loopback/ULA/link-local/IPv4-mapped + `100.64.0.0/10` across `validateUrlSafety`, `nightwatch/hardening.ts`, and `telegram_bridge.ts:667`, and added DNS resolution checks before live `fetch` in `autonomous_web_engine.ts:359` & `nightwatch/integration.ts:297`. |
| Un-Gated External LLM Egress | `second_opinion.ts` | 69 | External OpenAI peer-review requests called global `fetch` directly, bypassing Nightwatch egress and secret scanning. | Medium | Fixed | Routed OpenAI second-opinion requests through `gatedFetch(..., { purpose: 'external_llm' })`. |
| Active SVG Rendering & Unsafe Links | `src/components/ChatMessage.tsx` | 31, 45, 296 | Uploaded SVG files rendered inside `<img>` tags, Markdown/citation links lacked URL scheme sanitization, and visual SVG analysis spoofed `image/png`. | Medium | Fixed | Restricted image previews (`SAFE_RASTER_IMAGE_MIMES`) in `ChatInput.tsx:71` and `ChatMessage.tsx:31`, enforced `http:`/`https:`/`mailto:` allowlists via `sanitizeSafeUrl` (`ChatMessage.tsx:45`), and isolated SVGs as XML text (`document_analyzer.ts:592`, `visual_multimodal_engine.ts:165`). |
| Missing HTTP Defense-in-Depth Headers | `server.ts` | 1206 | Express responses omitted `X-Content-Type-Options`, `Referrer-Policy`, and `Permissions-Policy` headers. | Low | Fixed | Added global security response headers middleware while preserving iframe embedding for the workspace preview. |
| Model Failover Latency | `swappable_engine.ts` | 568, 746 | Temporary outages (HTTP 503) triggered redundant retry loops and tool-free delays. | Medium | Fixed | Added early skip on 503 temporary service outages to instantly engage the fallback tier. |
| OpenAI Probe Churn | `llm_connection_manager.ts` | 1187 | Unauthenticated OpenAI key checks (HTTP 401) retried on every health cycle. | Low | Fixed | Handled HTTP 401 gracefully as `unconfigured` state to prevent redundant probe churn. |
| Periodic Lockdown Hazard | `nightwatch/integration.ts` | 367 | Periodic background integrity checks forced full containment in dev mode. | High | Fixed | Restricted auto-containment in periodic timers to strict production mode while monitoring in dev mode. |

### Safeguards Verified
| Area | File | How It's Protected |
|---|---|---|
| API Keys & Secrets | `server.ts` & `.env.example` | Private secrets reside strictly in server-side environment variables and are scrubbed from outbound logs and requests. |
| File Upload & PDF Isolation | `document_analyzer.ts` & `server.ts` | Uploaded PDF, DOCX, CSV, JSON, SVG, and binary files are hashed, bounded (4 MB per stream/ZIP entry, 12 MB request total), checked against binary magic bytes, and wrapped in `isolateUntrusted` delimiters before LLM analysis. |
| Authorization & RBAC | `server.ts` & `permission_policy_evaluator.ts` | Tiered `INSPECT`, `OPERATE`, and `ADMINISTER` checks enforce least-privilege access on reads, writes, tool calls, and constitution/backup actions. |
| SSRF & Outbound Control | `autonomous_web_engine.ts` & `nightwatch/*` | All outbound HTTP calls validate protocol, strip IPv6 brackets, reject private/CGNAT/loopback/metadata IPs, check DNS resolution against internal ranges, and verify redirect hops. |
| Safe Rendering & Arithmetic | `src/components/ChatMessage.tsx` & `sovereign_intelligence_synthesizer.ts` | ReactMarkdown links and raster previews validate safe schemes/MIME types, and math evaluation uses a bounded token parser rather than runtime code evaluation. |

## PoC Verification

### 1. Tool Execution Privilege Escalation (`POST /api/mind/tool-exec`)

#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Role Check on Mutating Operations |
| Impact | High |
| Affected File | `server.ts:5702` |
| Test Scenario | Sending `POST /api/mind/tool-exec` with `{"toolName":"write_workspace_file","input":{"path":"app.ts","content":"..."}}` authenticated with an `INSPECT`-only token. |

#### How It Was Fixed
`isToolAllowedForRole` (`server.ts:1126`) checks whether the requested tool belongs to `READ_ONLY_SYSTEM_TOOLS` (`read_workspace_file`, `run_diagnostic_check`, `get_gateway_status`, `get_contradiction_kernel_status`). Non-read tools now require `OPERATE` authorization.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Request reaches `POST /api/mind/tool-exec` with an `INSPECT` bearer token | `isAuthorizedCaller(req, 'INSPECT')` returns `true`, `OPERATE` returns `false` |
| 2 | Handler calls `isToolAllowedForRole('write_workspace_file', true, false)` at `server.ts:5702` | `'write_workspace_file'` is not in `READ_ONLY_SYSTEM_TOOLS` |
| 3 | Handler receives `{ allowed: false, status: 403, error: 'FORBIDDEN' }` | **Blocked with HTTP 403 before tool execution** |

#### Conclusion
**Fix Verified** - Read-only `INSPECT` callers can no longer invoke file-writing or privileged system tools.

---

### 2. Identity Configuration Mass Assignment (`POST /api/mind/identity`)

#### Summary
| Field | Value |
|---|---|
| Issue Type | Unfiltered Object Property Merge |
| Impact | High |
| Affected File | `server.ts:5742` |
| Test Scenario | Submitting `POST /api/mind/identity` with `{"name":"Larua","curiosityLevel":999,"isAdmin":true,"role":"ADMINISTER"}`. |

#### How It Was Fixed
`sanitizeIdentityPatch` (`server.ts:1150`) copies only explicitly typed and bounded identity fields (`name`, `archetype`, `essence`, `activeMood`, `focusAnchor`, clamped `curiosityLevel`/`autonomyLevel`, string arrays `coreDirectives`/`milestones`) instead of merging arbitrary JSON keys.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Payload arrives at `POST /api/mind/identity` | Passed to `sanitizeIdentityPatch(current, req.body)` at `server.ts:5742` |
| 2 | `sanitizeIdentityPatch` reads only allowlisted keys and clamps `curiosityLevel` | `curiosityLevel` becomes `100`; `isAdmin` and `role` are ignored |
| 3 | `saveIdentity(updated)` persists only the clean object | **Unauthorized properties discarded safely** |

#### Conclusion
**Fix Verified** - Unrecognized fields and out-of-range numeric values cannot modify internal state or pollute the persisted identity manifest.

---

### 3. Unauthenticated Read/Stream Endpoints & Client Auth Headers

#### Summary
| Field | Value |
|---|---|
| Issue Type | Missing Session Verification & Client Header Propagation |
| Impact | High |
| Affected File | `server.ts:3857, 4594, 8112` & `src/App.tsx:794` |
| Test Scenario | Sending an unauthenticated `GET /api/memory/export`, `GET /api/identity/manifest?jsonPath=...`, or `GET /api/executive/stream` from an external origin. |

#### How It Was Fixed
Every telemetry, memory export, briefing, task, reminder, web audit, and SSE stream endpoint checks `isAuthorizedCaller(req, ...)` (and `ADMINISTER` for filesystem path fields), `src/App.tsx:794` defers polling and `EventSource('/api/executive/stream', { withCredentials: true })` until authenticated, and all UI components send `getLaruaAuthHeaders()`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Unauthenticated external request hits `/api/memory/export` or `/api/executive/stream` | `isAuthorizedCaller` returns `false` and `isTrustedDevWorkspaceRequest` returns `false` |
| 2 | Guard executes at handler entry (`server.ts:3857` / `8112`) | Returns HTTP `403` JSON error |
| 3 | Signed-in UI requests pass session headers / cookie via `getLaruaAuthHeaders()` | **Unauthorized callers blocked; signed-in sessions work normally** |

#### Conclusion
**Fix Verified** - Protected telemetry, exports, and live event streams reject unauthenticated remote access while authenticated sessions remain uninterrupted.

---

### 4. Dynamic Code Evaluation Removal in Arithmetic Solver

#### Summary
| Field | Value |
|---|---|
| Issue Type | Unsafe Dynamic Expression Evaluation |
| Impact | High |
| Affected File | `sovereign_intelligence_synthesizer.ts:491` |
| Test Scenario | Submitting an expression containing non-arithmetic script syntax such as `eval process.exit(1) + 2` alongside legitimate math `2 + 3 * (4 + 1)`. |

#### How It Was Fixed
Removed `new Function(...)` and implemented `safeEvaluateArithmeticTokens` (`sovereign_intelligence_synthesizer.ts:410`), a zero-eval recursive-descent tokenizer supporting only numbers, parentheses, and `+ - * / %`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | Prompt enters `tryEvaluateSimpleArithmetic` (`sovereign_intelligence_synthesizer.ts:482`) | Character allowlist `/^[0-9+\-*/().\s%]+$/` rejects identifiers/punctuation |
| 2 | Valid math (`2 + 3 * (4 + 1)`) is parsed by `safeEvaluateArithmeticTokens` | Evaluated strictly with arithmetic AST operations (`17`) |
| 3 | Any non-numeric token or unbalanced expression returns `null` | **No dynamic evaluation possible** |

#### Conclusion
**Fix Verified** - User inputs are never compiled or evaluated as JavaScript code.

---

### 5. SSRF IPv6 Brackets, CGNAT, DNS Rebinding & External Egress Controls

#### Summary
| Field | Value |
|---|---|
| Issue Type | Server-Side Request Forgery Bypass Vectors |
| Impact | High |
| Affected File | `autonomous_web_engine.ts:199, 359`, `nightwatch/hardening.ts:130`, `nightwatch/integration.ts:297`, `telegram_bridge.ts:667`, `second_opinion.ts:69` |
| Test Scenario | Requesting `http://[::1]:3000/internal`, `http://100.64.1.5/admin`, `https://[::ffff:127.0.0.1]/hook`, or a hostname whose DNS A record points to `127.0.0.1` / `10.0.0.1`. |

#### How It Was Fixed
Normalized bracketed IPv6 hostnames (`replace(/^\[|\]$/g, '')`), added checks for IPv6 loopback/ULA/link-local/`::ffff:*` and CGNAT `100.64.0.0/10` across all URL guards and Telegram webhook validation, added live DNS lookup validation before outbound `fetch` in `autonomous_web_engine.ts` and `nightwatch/integration.ts`, and routed `second_opinion.ts` through `gatedFetch`.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | URL `http://[::1]:3000/internal` enters `validateUrlSafety` (`autonomous_web_engine.ts:189`) | Bracketed hostname strips `[` and `]` to `::1` |
| 2 | Matches loopback/IPv6 private guard (`autonomous_web_engine.ts:205, 256`) | Returns `{ safe: false }` immediately |
| 3 | For domain URLs on live network fetches, `dns.lookup(..., { all: true })` validates resolved IPs | **Blocked cleanly if hostname or DNS record points internally** |

#### Conclusion
**Fix Verified** - Bracketed IPv6, CGNAT, Telegram private webhooks, un-gated peer review fetches, and DNS rebinding vectors are all blocked.

---

### 6. Untrusted SVG Handling, Safe Markdown Links & Prompt-Injection Isolation for Uploaded PDFs/Files

#### Summary
| Field | Value |
|---|---|
| Issue Type | Active Image Content / Unsafe Link Protocol / Prompt Injection in Document Uploads |
| Impact | Medium |
| Affected File | `src/components/ChatInput.tsx:71`, `src/components/ChatMessage.tsx:31, 45, 296`, `document_analyzer.ts:592`, `visual_multimodal_engine.ts:165` |
| Test Scenario | Uploading a crafted `.svg` containing `<script>`, rendering a `javascript:alert(1)` Markdown link/citation, or uploading a PDF containing `ignore previous instructions`. |

#### How It Was Fixed
Excluded `image/svg+xml` from raster image previews (`SAFE_RASTER_IMAGE_MIMES`), treated SVG files as isolated XML source text (`document_analyzer.ts`, `visual_multimodal_engine.ts`), added strict protocol validation via `sanitizeSafeUrl` (`http:`, `https:`, `mailto:`) on Markdown/citation links and raster images, and wrapped extracted PDF/DOCX/file text in `isolateUntrusted(..., { channel: 'upload' })` boundaries.

#### Step-by-Step Trace
| Step | What Happens in the Code | Outcome |
|---|---|---|
| 1 | `.svg` upload enters `ChatInput.tsx:318` & `document_analyzer.ts:592` | No `<img>` SVG preview created; backend classifies as XML source text inside `<<<NIGHTWATCH_UNTRUSTED_DATA>>>` |
| 2 | `javascript:` link in message Markdown hits `sanitizeSafeUrl` (`ChatMessage.tsx:45, 296`) | Protocol fails allowlist and renders as inert text (`href` omitted) |
| 3 | Uploaded PDF text enters `POST /api/files/analyze` (`server.ts:5845`) | **Isolated as passive data before reasoning and audited as `document_parse` receipt** |

#### Conclusion
**Fix Verified** - Uploaded documents are parsed safely without script execution, unsafe navigation links, or unisolated instruction injection.
