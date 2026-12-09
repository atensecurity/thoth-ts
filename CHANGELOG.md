# Changelog

All notable changes to `@atensec/thoth` are documented in this file.

## Unreleased

## 0.5.2 - 2026-12-09

### Fixed

- A 402 from the enforcer whose body is a billing error now blocks with Thoth's own message and the reason code `billing_<code>`, whatever the `failOpen` setting, as the Python SDK does. Before, it was an ordinary rejection (`enforcer rejected request (status=402)`), so a workspace that had used its governed actions got no explanation. Any other 402 is unchanged. The message is logged once per reason, not once per tool call.

## 0.5.1 - 2026-11-29

Requires platform: v0.6.44

### Fixed

- The check that decides whether observe mode may send the record for a request that cannot be built (added in 0.5.0) now reads `GET /v1/capabilities` first and falls back to `GET /health`. On the hosted API only `/v1/*` reaches the enforcer, so 0.5.0 read an answer with no capabilities there and sent nothing. The new path carries no credentials, follows no redirects, reads at most 64 KiB and has the same 2 second limit and cache as before; an older or customer-hosted enforcer without `/v1/capabilities` is still read on `/health`. It needs platform v0.6.44 or later, which serves `/v1/capabilities`.

## 0.5.0 - 2026-11-28

### Added

- In observe mode a call whose request cannot be built (a non-finite number, an unserialisable value, an invalid date, or a body over 4 MiB) is now recorded. The call is handled
  exactly as before and the tool still runs; the SDK then sends one second, small request to the enforcer that names the failure class
  (`non_finite_number`, `unserialisable_value`, `too_deep`, `invalid_date` or `too_large`) and carries
  no tool arguments, no findings, no data handling and no usage, so the call appears in the
  would-have-blocked summary. Enforce mode sends nothing extra. When the client has any data handling
  configured, the request carries identifiers only (agent, tenant, user, tool, session, trace and attestation ids, scope, environment, mode,
  the data classification label, and an identity binding rebuilt from the agent, tenant and user ids).
  The request goes only to an enforcer that reports support: the SDK reads `GET /health` (no credentials, no redirects, at most 64 KiB, 2 second timeout), caches a clean answer for 10 minutes and a failure for 60 seconds, and sends nothing, logging one warning, when `capabilities.client_request_error` is not `true`. **That is the case until the platform release that carries the matching enforcer change is deployed;** until then behaviour is exactly as before (the known limit under 0.4.0 still applies).

## 0.4.0 - 2026-11-28

### Changed

- A request larger than 4 MiB, the enforcer's default limit, is refused in the SDK before it is
  sent: the call is blocked with the reason `enforcer_request_too_large` and the tool does not run,
  whether or not fail-open is on. Before, the enforcer's refusal could arrive as a dropped
  connection, which fail-open read as an allow. Use smaller tool arguments or ask a reviewer for a
  held action. This check is in the SDK and needs no enforcer change.

### Fixed

- With fail-open on, an enforcer reply that could not be understood no longer allows the call; it is blocked. A reply with a field of the wrong type is treated the same way. A tool call whose arguments hold NaN, Infinity or an invalid date is blocked before anything is sent, because they would otherwise reach the enforcer as a missing value. The reason for a rejected request now names the status.

### Known limits

- In observe mode a request that cannot be built (a non-finite number, an unserialisable value, an invalid date) is not sent and leaves no record: it appears nowhere in the would-have-blocked summary.

### Added

- Local scan detects labelled medical record numbers and labelled dates of birth in tool
  arguments: two new `dlp` categories, `mrn` and `dob`, reported as a category and a count (the
  matched text is never kept or sent). A match needs a label next to the value: `MRN`, `medical
  record number`, `patient id` or `chart number` followed by an identifier; `DOB`, `date of birth`,
  `birthdate`, `birthday` or `born` followed by an ISO, numeric day-month-year or written-month
  date with a year from 1900 to 2026. A bare number or a bare date is not matched. These are
  pattern detectors: they have false positives (for example a UUID right after `patient id`) and
  false negatives (for example `user_dob`, two-digit years, or a year after 2026), and they make
  no compliance or PHI claim. The detector set's `ruleset_hash` is `9e7e25ec9d1f280b12f6006726cfc9efdaf5a0dc24585b08eb513e140ff3ae46`: workspace
  owners add it to `accepted_scanner_ruleset_hashes` before relying on a client that sends it. The email detector's quantifiers are now bounded (local part up to 64 characters, domain up to 253), so scanning long text is linear; an address whose local part is one run of more than 64 letters or digits is no longer matched. The scan runs in your process; the server side needs the matching Thoth platform release. There `mrn` and `dob` are findings only (rule conditions, evidence): the server does not redact them from what a tool receives unless redaction for them is switched on, which is an explicit workspace choice. An enforcer built between 8 and 24 November rejects a report containing `mrn` or `dob` with a 422, because it only knows the original five categories, and the SDK blocks that call even with fail-open on. An older enforcer ignores the new `client_findings` field; the matching platform release accepts and evaluates it.

- Opt-in withholding of values at the source. Set `dataHandlingToolArguments`
  (`hash`, `redact` or `drop`) and `dataHandlingPrompts` (`hash` or `drop`) on
  `init()`, `instrument()`, the `wrap*`/`govern*` helpers or `ThothClient`, or the
  environment variables `THOTH_DATA_HANDLING_TOOL_ARGUMENTS`,
  `THOTH_DATA_HANDLING_PROMPTS` and `THOTH_DATA_HANDLING_SALT`. Hashes use a
  client-held salt (HMAC-SHA256, `node:crypto`). The enforce and explain requests
  declare what was applied in `data_handling`, a rule that needs argument values
  holds the call (`args_withheld`) and says why, and modified arguments are never
  applied to a call whose arguments were withheld: if the server returns a rewrite
  anyway, the call fails closed (the tool does not run, `ThothPolicyViolation`)
  because that is a server or contract problem. Nothing changes when unset; an
  invalid value throws when the client is built. No new runtime dependencies. Holding a call on `args_withheld` needs the matching Thoth platform change: against an enforcer without it, hashed or redacted argument values are evaluated as if they were real, so rules on argument values would not hold and those calls could be allowed.
- Local scanning when tool arguments are withheld. With
  `dataHandlingToolArguments` set to `hash`, `redact` or `drop`, the SDK scans the
  raw arguments (and the destination host in the request metadata) in your process
  before withholding them, and sends `client_findings` next to `data_handling`:
  counts and categories of credentials, email addresses, phone numbers, SSN-shaped
  numbers and confidentiality phrases, whether a path looks sensitive, a
  destination hostname, and recipient domains. The enforcer must be on a Thoth platform release that accepts `client_findings`. The report never contains values,
  paths, local parts or display names. The detectors are heuristic. The scanner
  identifies itself as `atensec-thoth-ts` with ruleset `thoth-detectors.v1`,
  ruleset hash
  `9e7e25ec9d1f280b12f6006726cfc9efdaf5a0dc24585b08eb513e140ff3ae46`; a workspace
  relies on the report only after it sets `accept_local_scan` and lists that hash
  in `accepted_scanner_ruleset_hashes`. A check that fails, hits the depth or value
  bound, or would not fit the 4 KB limit is left out of `scanned` instead of
  reported clean. `THOTH_DATA_HANDLING_LOCAL_SCAN=off` (or
  `dataHandlingLocalScan: false`) sends no findings. A workspace with
  `require_client_findings` holds calls from a client that withholds arguments and
  sends no findings. The detector spec ships in the package
  (`dist/detectors.v1.json`, `src/detectors.v1.json`); `resolveJsonModule` is now
  on in the build so the JSON is emitted next to the code.
- The local scan leaves `recipient` out of `scanned`, instead of reporting it clean or milder, when a
  recipient field holds one of the 23 spaces that Python splits words on and ASCII does not (U+001C
  to U+001F, U+0085, U+00A0, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000).
  Accented letters and other text in recipient fields still scan.

## 0.3.0 - 2026-11-06

### Fixed

- Observe mode now sends each call to the enforcer, as the product defines
  observe (evaluate, record what would have been held or blocked, allow). The
  SDK used to skip the enforcer entirely when `enforcement` was `observe`, so
  those agents produced no "would have blocked" data and the ready-to-enforce
  checks had nothing to read. The tool always runs with its original arguments,
  a hold or modification in the answer is ignored, and an enforcer failure
  never fails the call.
- Enforce, explain and hold-status requests send the API key in both
  `X-Api-Key` and `Authorization: Bearer`, as event ingestion already does. The
  SDK sent only Bearer, so behind an ingress that strips `Authorization` every
  call was blocked.
- A held call that is approved now runs with the arguments the enforcer redacted
  when it held the call. The approval comes back as a plain allow, so the call
  used to start with the original arguments (an approved email to an outside
  recipient was sent with its card number). A modification the SDK cannot map
  back onto the call, or one that arrives with no arguments, now refuses the
  call with a `ThothPolicyViolation` instead of running the original arguments.
  A tool whose own parameter is named `args` is no longer misread as the
  positional form.
- A deferred action that the enforcer holds for review is now waited on like any
  other held action. It used to fail straight away as an unanswered deferral,
  although the hold was open.

### Added

- When a held action is approved or denied, the decision carries the signed
  `terminalReceipt` (and the `receipt` from when it was held). While it waits,
  the SDK prints one line saying where to approve or deny it. `EnforcementDecision`
  also carries `profileId`, `profileVersion`, `tenantDeclarationsStatus` and
  `riskClassification` when the enforcer returns them.
- The copy of the tool arguments sent to the enforcer no longer loses
  structure. Maps and Sets keep their contents (they used to serialise as `{}`),
  objects with `toJSON` use it, and nothing nested up to 64 levels is replaced by
  `"[truncated]"`; deeper values are kept as JSON text. An object that appears
  twice in the arguments is no longer marked `"[circular]"` the second time; only
  a real cycle is. The tool still runs on your original objects, so a policy sees
  the same fields the tool does, such as the recipient of a message. Arguments
  with more than 100,000 values, such as one shared object repeated until it
  explodes, throw before the tool runs.

### Changed

- `apiUrl` defaults to `https://api.atensecurity.com`, the API for trial and
  self-serve workspaces, when neither `apiUrl` nor `THOTH_API_URL` is set.
  Previously the SDK refused to start without one. Enterprise workspaces keep
  setting their own host; an explicit `apiUrl` or `THOTH_API_URL` always wins.

## 0.2.0 - 2026-10-31

### Fixed

- `actingFor(userId, fn, { sessionId })`: Thoth now sees a session ID derived
  from the tenant, agent, user and your session ID, rather than your ID
  itself, so two users who name the same session never share one in Thoth.
  The ID is stable across processes, and the Python SDK derives the same ID.
- README: the LangChain.js example passed an `AgentExecutor` to `instrument()`,
  which wraps tools with a `.run` method. LangChain.js tools have none, so no
  tool in that example was governed. The section now uses
  `governLangChainTools`.

### Added

- `actingFor(userId, fn, { sessionId })` now covers every governed tool given
  no `userId`, including those governed with `instrument()` or a `govern*`
  function (the AI SDK, OpenAI Agents, Mastra, Genkit, the Claude Agent SDK
  and the rest), and no longer needs `init()`. Govern the tools once at
  startup and each call in a block is checked as that user. Every governed
  tool of the same agent in a block shares one session ID and tool-call
  history, while each is still checked with its own config (approved scope,
  enforcement, API key, purpose and the rest), and a named session continues
  across requests even when the tools are governed anew per request. A
  `userId` set in a tool's config still wins.
- `init()` now also governs Strands Agents and Google ADK. For Strands, every
  agent-loop tool call and every direct `agent.tool.<name>()` call is checked
  with exactly the input that runs; a streaming tool runs inside the check
  and its events still stream as they come, and a refused call ends with an
  error tool result, "Thoth refused this call: <reason>". For ADK, each tool
  an `LlmAgent` uses is governed as the agent resolves its tools, so your own
  `BaseTool` subclasses are governed too; a refused call throws
  `ThothPolicyViolation` from `runAsync`. Tested with `@strands-agents/sdk` 1.23.0
  and `@google/adk` 2.4.0.
- `init()` and `actingFor()`: one call at startup governs every LangChain.js
  and LangGraph.js tool and every MCP client call (`@modelcontextprotocol/sdk`)
  in the process, including tools and clients created before it, with no
  tools wrapped. `actingFor(userId, fn, { sessionId })` runs a request for the
  user it serves, in its own session or a named one shared by that user's
  blocks. An MCP call that a governed LangChain tool already checked (the same
  arguments, under the MCP tool's name or a prefixed form of it) isn't checked
  twice. `init()` reads `THOTH_AGENT_ID` and `THOTH_TENANT_ID` with the
  existing variables; `shutdown()` removes it. Frameworks whose tools are plain
  objects keep their `govern*` functions. Tested with `@langchain/core` 1.3.2
  and `@modelcontextprotocol/sdk` 1.32.2.
- Cloudflare Agents: documented governing a chat agent's tools with
  `governAiSdkTools`, since `AIChatAgent` (`@cloudflare/ai-chat`) runs tools
  through the AI SDK and `this.mcp.getAITools()` returns MCP tools as an AI SDK
  tool set. Tested with a tool set in that shape.
- LangChain.js and LangGraph.js: `governLangChainTools(tools, config)` (also
  `@atensec/thoth/langchain`) returns governed copies of LangChain tools for
  LangGraph's `ToolNode` and `createReactAgent` and for LangChain agents. Each
  `invoke` (and `call`) is checked with the tool's arguments, a `ToolCall` by
  its `args`; a refused call never runs. The tools passed in are unchanged.
  Tested with `@langchain/core` 1.3.2 and `@langchain/langgraph` 1.6.0.
- Mastra: `governMastraTools(tools, config)` (also `@atensec/thoth/mastra`)
  returns governed copies of a Mastra agent's tools, keyed the same. Each
  `execute` is checked with the tool's input, Mastra's execution context passes
  through unchanged, and a refused call never runs. Copies keep each tool's
  fields and class; the tools passed in are unchanged. Tested with a Mastra
  `Agent` from `@mastra/core` 1.81.0.
- OpenAI Agents SDK: `governOpenAIAgentTools(tools, config)` (also
  `@atensec/thoth/openai-agents`) governs an agent's function tools. Each call
  is checked with the model's arguments before the tool runs, and the tool runs
  with exactly the arguments Thoth checked; arguments that aren't a JSON object
  are refused. A refused call never runs, and the model gets "Thoth refused
  this call: <reason>" as the tool's output. Hosted tools are left as they
  are; local tools Thoth can't check (shell, apply_patch, computer) make it
  throw unless named in `options.ungoverned`. Tested with `@openai/agents`
  0.21.0's `run()`.
- Strands Agents: `governStrandsTools(tools, config)` (also
  `@atensec/thoth/strands`) returns governed copies of a Strands agent's
  tools. Each call is checked with its final input when the tool runs, and the
  tool runs with exactly the input Thoth checked, so a later hook can't change
  it after the check; a refused call never runs. Tested with a Strands `Agent`
  from `@strands-agents/sdk` 1.23.0.
- Google ADK: `governAdkTools(tools, config)` (also
  `@atensec/thoth/google-adk`) returns governed copies of an ADK agent's
  tools. Each call is checked with its final arguments when the tool's
  `runAsync` runs, and the tool runs with exactly the arguments Thoth checked,
  so a `beforeToolCallback` can't change them after the check; a refused call
  never runs. Tested with an `LlmAgent` and `InMemoryRunner` from
  `@google/adk` 2.4.0.
- Genkit: `thothGenkitMiddleware(generateMiddleware, config)` (also
  `@atensec/thoth/genkit`) builds Genkit generate middleware whose `tool` hook
  checks every tool call before it runs and runs the tool with exactly the
  input Thoth checked. Pass it last in `use` (`use: [thoth()]`), so no other
  middleware can change the input after the check. A refused call never runs,
  and the model gets "Thoth refused this call: <reason>" as the tool's output.
  Tested with `genkit` 1.43.0's `generate`.

- Claude Agent SDK: `governClaudeAgentOptions(options, config)` (also
  `@atensec/thoth/claude-agent-sdk`) adds Thoth as PreToolUse, PostToolUse
  and PostToolUseFailure hooks, so every tool call is checked before it runs,
  including tools in `allowedTools`. An allowed call is left to the SDK's own
  permission rules; a refused call, or one Thoth can't check, is denied with
  the reason; a held call waits up to 16 minutes. Tested with
  `@anthropic-ai/claude-agent-sdk` 0.3.316's hook types.

- MCP clients: `governMcpClient(client, config)` (also `@atensec/thoth/mcp`)
  governs every `callTool` an `@modelcontextprotocol/sdk` client makes, from
  your code or a framework's MCP adapter. Tools are governed by name as they
  are first called, in one session; a refused call never reaches the MCP
  server; listed tools are reported to the tool inventory. A call a governed
  wrapper already checked is not checked again. Tested with
  `@modelcontextprotocol/sdk` 1.32.2.

- Vercel AI SDK: `governAiSdkTools(tools, config)` (also
  `@atensec/thoth/ai-sdk`) governs a tool set for `generateText`,
  `streamText` or an `Agent`. Each tool with an `execute` is checked before it
  runs, with only the tool's input sent as its arguments; the call options
  reach `execute` unchanged, and tools without `execute` are left alone. Input
  schemas (Zod or JSON Schema) are reported to the tool inventory as JSON
  Schema. Tested with AI SDK 7.0.159.

## 0.1.22 - 2026-10-18

### Added

- Tool inventory: on instrumentation, the SDK sends each tool's name,
  description and input-schema structure to your Thoth API in the background,
  so Thoth can propose an effect class for an admin to confirm. Proposals are
  advisory: they never grant execution, and only an admin's confirmation
  changes decisions. Collection runs off the startup path, cannot raise into
  your code, and times out after 2 seconds.

### Privacy

- Schema `default`, `example`, `examples`, `const` and `enum` values are
  removed recursively before sending; parameters with those names are kept.
  Descriptions are sent as written, so keep secrets out of tool metadata.
- Set `THOTH_TOOL_INVENTORY=off` to disable collection. In runtimes without
  `process`, such as browsers and edge runtimes, collection stays on.

## 0.1.21 - 2026-09-11

### Fixed

- Continue polling canonical unresolved STEP_UP hold responses until resolution
  or the configured deadline instead of treating a missing decision field as a
  terminal fallback block. Timeout and malformed-response handling remain
  fail-closed.

## 0.1.20 - 2026-09-11

### Added

- Added a per-action attestation ID, generated for each tool call unless the
  caller supplies one, and propagated it through authorization, lifecycle
  telemetry, decisions, and policy errors.
- Added bounded human-explanation requests for blocked and step-up decisions and
  exposed the explanation on decisions and `ThothPolicyViolation`.
- Exported behavioral-event emission and per-event delivery status types for
  applications that need process-local telemetry health signals.

### Changed

- Minimize default telemetry with an explicit field allowlist; omit tool arguments and free-text context, reasons, explanations and full receipts. Authorization inputs and enforcement behavior are unchanged. See PRIVACY.md for wire data and migration limits.
- Remove payload-bearing diagnostic logs and verify the installed npm artifact against a local HTTP collector.
- Make telemetry delivery resilient: bounded retries with stable event IDs, so a
  retried delivery is de-duplicable server-side and never replays a governed tool
  call or re-requests authorization.
- Use native Node ESM imports throughout the published package.
- Restrict the published package to built output, source and user-facing docs via
  an explicit `files` allowlist. Development-only files (tests, CI workflows,
  `tsconfig.json`, fixtures and internal notes) are no longer published, and a
  packing artifact can no longer be swept into the tarball.

## 0.1.19 - 2026-06-20

### Changed

- Added configurable resilience mode via `failOpen` / `THOTH_FAIL_OPEN`.
  When enabled, enforcer transport failures and retryable statuses (`429`, `5xx`)
  return `ALLOW` so tool execution can continue.
- Auth failures (`401`/`403`) remain fail-closed and continue returning `BLOCK`.
- Added regression tests for fail-open timeout/status behavior and auth-failure handling.
- Added vendor-runtime compatibility regression tests for Datadog, LangSmith,
  OpenTelemetry, and Sentry coexistence with Thoth tool interception.
- Added compatibility matrix CI coverage with per-stack TypeScript runtime test runs.

## 0.1.18 - 2026-05-14

### Changed

- Added SDK handling for `MODIFY` and `DEFER` decision types:
  - `MODIFY` allows the enforcer to rewrite tool arguments before execution.
  - `DEFER` raises `ThothPolicyViolation` with `deferTimeoutSeconds` context so callers can retry later.
- Expanded enforcement decision aliases: `DENY→BLOCK`, `CHALLENGE/ESCALATE→STEP_UP`, `TRANSFORM→MODIFY`, `HOLD→DEFER`.
- `EnforcementMode.OBSERVE` is the canonical shadow-mode value; `EnforcementMode.SHADOW` removed.
- Added `decisionEnvelopeVersion`, `enforcementTraceId`, `fastmlFeatures`, `scoreComponents`,
  `topContributors`, and `decisionEvidence` to `EnforcementDecision` and `ThothPolicyViolation`
  for full parity with Python SDK v0.1.16 decision envelope schema.
- Added expanded policy context propagation: `toolArgs`, `environment`, `enforcementTraceId`,
  `sessionIntent`, `purpose`, `dataClassification`, `taskContext`.
- Improved HTTP diagnostics for auth/ingress failures with actionable hints for 401/403 responses.
- Removed legacy `0.5.x` package versions from npm registry.

## 0.1.17 - 2026-05-10

### Changed

- Corrected the public TypeScript SDK release line to `0.1.17`.
- Updated release metadata/changelog for the `sdk/npm/v0.1.17` tag line.

## 0.5.10 - 2026-05-05

### Changed

- Declared the current stable TypeScript SDK release line in a versioned changelog.
- Added customer-facing release-note structure for future tagged releases.
