# Changelog

All notable changes to `@atensec/thoth` are documented in this file.

## Unreleased

### Changed

- The local scan counts a labelled date of birth with a year up to 2029; it stopped at 2026. The
  scanner's ruleset hash changes to `f1efa71400ed5c123b4fad9c0a2a77a87f519774bb67c40a812e3149520ccc61`. If your
  workspace accepts local scans, add this hash to `accepted_scanner_ruleset_hashes` before you upgrade,
  and keep the earlier one until every client is upgraded. Otherwise calls that withhold their
  arguments are treated as if no scan had run, and some are held for approval.

### Added

- `withPromptRef("<id>", () => ...)` names the prompt behind the governed calls made inside the function, by your own ID for it, such as a message or trace ID. Thoth records the ID with each decision, so a reviewer can find the prompt in your logs. Use 1 to 128 letters, digits, `.`, `_`, `:` or `-`; an ID that does not fit is left out with a warning. The ID never affects a decision, and Thoth never receives the prompt through it.

## 0.7.0 - 2026-12-11

### Changed

- **Upgrade note: the SDK now always applies Thoth's decision.** A client's `enforcement` setting, including the one `init()` passes through, no longer lets a call through: a BLOCK refuses the call, a STEP_UP holds it until a person decides, a MODIFY applies the rewrite or refuses, and a DEFER refuses. If your code sets `enforcement: "observe"` for an agent whose mode in Thoth is enforce, those calls are now blocked or held. What to do: set the agent's mode in Thoth instead, in the dashboard, with `thothctl agents mode set --agent-id <id> --mode observe`, with the Terraform resource `thoth_agent_enforcement`, or with the configuration MCP server's `preview_enforcement_mode`. A signed-in admin makes that change; an API key cannot move an agent toward observe, and the organisation's enforcement floor can forbid it. An agent observing in Thoth gets ALLOW, and what enforcing would have done is recorded in Thoth. The option stays and only labels the request; any value other than `block` logs one warning.
- With observe set in code, an enforcer failure now blocks unless fail-open is set in code, and a call whose request cannot be built is blocked. It is still recorded without its arguments.

## 0.6.0 - 2026-12-11

### Changed

- **Upgrade note: fail-open is now set in code only.** The SDK no longer reads `THOTH_FAIL_OPEN` and logs one warning if it is set. Remove the variable; to fail open, set it in code: `failOpen: true`. The default is unchanged: off.
- **Upgrade note: a rate-limited check (HTTP 429) now blocks the call, whether or not fail-open is on.** The reason is `enforcer rate limited (status=429)`. Fail-open still covers network errors, timeouts and 5xx responses. Treat the refusal as temporary and retry the call later.

## 0.5.2 - 2026-12-09

### Fixed

- A billing error from Thoth now blocks the call with Thoth's own message and the reason code `billing_<code>`, whatever the `failOpen` setting, as the Python SDK does.

## 0.5.1 - 2026-11-29

Requires platform: v0.6.44

### Fixed

- Observe mode now records a call whose request cannot be built when the SDK talks to the hosted API. Needs platform v0.6.44 or later.

## 0.5.0 - 2026-11-28

### Added

- In observe mode, a call whose request cannot be built is now recorded, so it appears in the would-have-blocked summary. The tool still runs, and the record carries no tool arguments. Needs a Thoth platform release that supports it.

## 0.4.0 - 2026-11-28

### Changed

- A request too large for Thoth to evaluate is refused in the SDK before it is sent: the call is blocked with the reason `enforcer_request_too_large`, whether or not fail-open is on.

### Fixed

- Security fix in fail-open handling. Upgrade if you use fail-open.

### Added

- Opt-in withholding of values at the source: set `dataHandlingToolArguments` (`hash`, `redact` or `drop`) and `dataHandlingPrompts` (`hash` or `drop`), or the `THOTH_DATA_HANDLING_*` environment variables. Needs the matching Thoth platform release.
- Local scanning when tool arguments are withheld: the SDK scans the arguments in your process and sends counts and categories only (`client_findings`), never values. A workspace relies on the report only after it sets `accept_local_scan` and lists the scanner's ruleset hash in `accepted_scanner_ruleset_hashes`.
- Local scan adds two categories, `mrn` and `dob` (labelled medical record numbers and dates of birth). These are pattern detectors and make no compliance or PHI claim.

## 0.3.0 - 2026-11-06

### Fixed

- Security fix in argument handling for held calls that are approved. Upgrade.
- Observe mode now sends each call to Thoth, which records what would have been held or blocked. The tool always runs with its original arguments.
- A deferred action that Thoth holds for review is now waited on like any other held action.

### Added

- When a held action is approved or denied, the decision carries the signed `terminalReceipt`. While it waits, the SDK prints where to approve or deny it.
- The copy of the tool arguments sent to Thoth keeps its structure (Maps, Sets and objects with `toJSON`), so a policy sees the same fields the tool does.

### Changed

- `apiUrl` defaults to `https://api.atensecurity.com`, the API for trial and self-serve workspaces. Enterprise workspaces keep setting their own host.

## 0.2.0 - 2026-10-31

### Fixed

- `actingFor(userId, fn, { sessionId })`: two users who name the same session never share one in Thoth.
- README: the LangChain.js example now uses `governLangChainTools`.

### Added

- `init()` and `actingFor()`: one call at startup governs every LangChain.js and LangGraph.js tool and every MCP client call in the process. `init()` also governs Strands Agents and Google ADK.
- `actingFor()` now covers every governed tool, including those governed with `instrument()` or a `govern*` function, and no longer needs `init()`.
- New helpers that return governed tools: `governLangChainTools`, `governMastraTools`, `governOpenAIAgentTools`, `governStrandsTools`, `governAdkTools`, `governAiSdkTools` (Vercel AI SDK, also for Cloudflare Agents), `governMcpClient`, `governClaudeAgentOptions` and `thothGenkitMiddleware`. A refused call never runs.
- OpenAI Agents SDK: local tools Thoth can't check (shell, apply_patch, computer) make `governOpenAIAgentTools` throw unless named in `options.ungoverned`.

## 0.1.22 - 2026-10-18

### Added

- Tool inventory: on instrumentation, the SDK sends each tool's name, description and input-schema structure to your Thoth API, so Thoth can propose an effect class for an admin to confirm. Proposals are advisory: only an admin's confirmation changes decisions.

### Privacy

- Schema default and example values are removed before sending. Descriptions are sent as written, so keep secrets out of tool metadata.
- Set `THOTH_TOOL_INVENTORY=off` to disable collection.

## 0.1.21 - 2026-09-11

### Fixed

- An unresolved STEP_UP hold is polled until it is resolved or the configured deadline passes. Timeouts and malformed responses still fail closed.

## 0.1.20 - 2026-09-11

### Added

- A per-action attestation ID across authorization, lifecycle telemetry, decisions and policy errors.
- Human explanations for blocked and step-up decisions, exposed on decisions and `ThothPolicyViolation`.
- Exported behavioral-event emission and per-event delivery status types.

### Changed

- Default telemetry is limited to an explicit field allowlist and omits tool arguments and free-text context.
- Telemetry delivery retries never replay a governed tool call.

## 0.1.19 - 2026-06-20

### Changed

- Added an opt-in fail-open mode via `failOpen` for when Thoth cannot be reached. Authentication failures always block. (The `THOTH_FAIL_OPEN` variable this release also read is no longer read from 0.6.0.)

## 0.1.18 - 2026-05-14

### Changed

- Added handling for `MODIFY` and `DEFER` decisions: `MODIFY` lets Thoth rewrite tool arguments before execution, and `DEFER` raises `ThothPolicyViolation` with `deferTimeoutSeconds` so callers can retry later.
- Older decision names are normalized (`DENY` to `BLOCK`, `CHALLENGE`/`ESCALATE` to `STEP_UP`, `TRANSFORM` to `MODIFY`, `HOLD` to `DEFER`).
- `EnforcementMode.OBSERVE` is the canonical value; `EnforcementMode.SHADOW` is removed.
- More policy context can be passed with each call: `environment`, `sessionIntent`, `purpose`, `dataClassification` and `taskContext`.
- Clearer error messages for 401 and 403 responses.
- Legacy `0.5.x` package versions were removed from the npm registry.

## 0.1.17 - 2026-05-10

Maintenance release. Corrected the public release line to `0.1.17`.

## 0.5.10 - 2026-05-05

Maintenance release.
