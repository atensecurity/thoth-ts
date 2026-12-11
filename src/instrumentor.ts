import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";

import {
  ThothConfig,
  ThothPolicyViolation,
  EnforcementMode,
  DecisionType,
  EnforcementDecision,
  BehavioralEvent,
  SourceType,
  EventType,
} from "./models.js";
import {
  awaitStepUpDecision,
  checkEnforce,
  reportClientRequestError,
  type ClientRequestError,
  hasNonFiniteNumber,
  requestHumanExplanation,
} from "./enforcer-client.js";
import { emitBehavioralEvent } from "./emitter.js";
import {
  argumentsWithheld,
  dataHandlingFor,
  localScanEnabled,
} from "./data-handling.js";

/** The call a governed wrapper has checked and is running now. */
interface CheckedCall {
  name: string;
  args: string;
  claimed: boolean;
}

// A lower layer (an MCP client under a framework's tool) may skip checking the
// call again, but only once, and only that exact call: the same tool name with
// the same arguments Thoth checked. Any other call inside the wrapper, and a
// second one, is checked as usual.
const governedCall = new AsyncLocalStorage<CheckedCall>();

/** A stable JSON rendering, keys sorted, for comparing arguments. */
function canonical(value: unknown): string {
  const seen = new WeakSet<object>();
  const order = (item: unknown): unknown => {
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item)) return "[circular]";
    seen.add(item);
    if (Array.isArray(item)) return item.map(order);
    return Object.fromEntries(
      Object.keys(item as Record<string, unknown>)
        .sort()
        .map((key) => [key, order((item as Record<string, unknown>)[key])]),
    );
  };
  try {
    return JSON.stringify(order(value)) ?? "undefined";
  } catch {
    return `[unserializable:${Math.random()}]`;
  }
}

/**
 * True, once, when this is the exact call a governed wrapper already checked
 * and is running: the same tool and the same arguments. Every other call,
 * including a repeat of it, must be checked.
 */
export function claimCheckedCall(toolName: string, args: unknown): boolean {
  const call = governedCall.getStore();
  if (
    !call ||
    call.claimed ||
    call.name !== toolName ||
    call.args !== canonical(args)
  ) {
    return false;
  }
  call.claimed = true;
  return true;
}

// Separators frameworks put between a server or toolset prefix and an MCP
// tool's own name (github_create_issue, github-create_issue, github.create_issue).
const MCP_PREFIX_SEPARATORS = ["_", "-", ".", ":", "/"];

/**
 * True, once, when this MCP call is the one a governed framework tool already
 * checked. Frameworks often expose an MCP tool under a prefixed name, so the
 * checked call may be named `<prefix><separator><toolName>`. The arguments
 * must be identical, and it is claimed once (owner decision, 31 October 2026:
 * a prefixed-name match, not a name-blind one).
 */
export function claimCheckedMcpCall(toolName: string, args: unknown): boolean {
  const call = governedCall.getStore();
  if (!call || call.claimed || call.args !== canonical(args)) return false;
  if (
    call.name !== toolName &&
    !MCP_PREFIX_SEPARATORS.some((separator) =>
      call.name.endsWith(separator + toolName),
    )
  ) {
    return false;
  }
  call.claimed = true;
  return true;
}

const DEFAULT_ENVIRONMENT = (
  (typeof process !== "undefined" &&
    (process.env?.THOTH_ENVIRONMENT || process.env?.THOTH_ENV)) ||
  "prod"
)
  .trim()
  .toLowerCase();

let failOpenEnvWarned = false;
let clientEnforcementWarned = false;

// The client's enforcement option once changed what the SDK did with a decision.
// It only labels the request now; say so once.
function warnClientEnforcementIgnored(mode: EnforcementMode | undefined): void {
  if (
    clientEnforcementWarned ||
    mode === undefined ||
    mode === EnforcementMode.BLOCK
  ) {
    return;
  }
  clientEnforcementWarned = true;
  console.warn(
    `thoth: enforcement: "${mode}" is set in code but no longer changes enforcement; whether an agent observes or enforces is set in Thoth for the agent, and the SDK applies Thoth's decision`,
  );
}

// THOTH_FAIL_OPEN once set the failOpen default. It is no longer read; say so once.
function warnFailOpenEnvIgnored(): void {
  if (
    failOpenEnvWarned ||
    typeof process === "undefined" ||
    !process.env?.THOTH_FAIL_OPEN?.trim()
  ) {
    return;
  }
  failOpenEnvWarned = true;
  console.warn(
    "thoth: THOTH_FAIL_OPEN is set but is no longer honoured; enforcer failures block unless fail-open is set in code (failOpen: true)",
  );
}

const DEFAULTS = {
  enforcement: EnforcementMode.BLOCK,
  apiKey:
    (typeof process !== "undefined" && process.env?.THOTH_API_KEY) || undefined,
  userId: "system",
  stepUpTimeoutMinutes: 15,
  stepUpPollIntervalMs: 5000,
  environment: DEFAULT_ENVIRONMENT || "prod",
  // Set in code only: THOTH_FAIL_OPEN is not read.
  failOpen: false,
};

type ResolvedLogLevel = "debug" | "info" | "warn" | "error";

function resolveSdkLogLevel(): ResolvedLogLevel | null {
  const raw = (
    (typeof process !== "undefined" &&
      (process.env?.THOTH_LOG_LEVEL || process.env?.LOG_LEVEL)) ||
    ""
  ).trim();
  if (!raw) {
    return null;
  }

  if (/^-?\d+$/.test(raw)) {
    const numeric = Number(raw);
    if (!Number.isFinite(numeric)) {
      return null;
    }
    if (numeric <= 10) return "debug";
    if (numeric <= 20) return "info";
    if (numeric <= 30) return "warn";
    return "error";
  }

  switch (raw.toUpperCase()) {
    case "TRACE":
    case "DEBUG":
    case "NOTSET":
      return "debug";
    case "INFO":
      return "info";
    case "WARN":
    case "WARNING":
      return "warn";
    case "ERROR":
    case "CRITICAL":
    case "FATAL":
      return "error";
    default:
      return null;
  }
}

function shouldLogDecisionDebug(): boolean {
  const level = resolveSdkLogLevel();
  return level === null || level === "debug";
}

function tenantScopedEventId(tenantId: string): string {
  const tenant = tenantId.trim() || "unknown";
  return `${tenant}:${crypto.randomUUID()}`;
}

/**
 * The API for trial and self-serve workspaces. Enterprise workspaces have
 * their own host and set it with config.apiUrl or THOTH_API_URL.
 */
export const DEFAULT_API_URL = "https://api.atensecurity.com";

function resolveApiUrl(config: ThothConfig): string {
  const fromConfig = config.apiUrl?.trim() ?? "";
  const fromEnv = (
    (typeof process !== "undefined" && process.env?.THOTH_API_URL) ||
    ""
  ).trim();
  return (fromConfig || fromEnv || DEFAULT_API_URL).replace(/\/$/, "");
}

// Helper to detect async generator functions
function isAsyncGeneratorFunction(
  fn: unknown,
): fn is (...args: unknown[]) => AsyncGenerator {
  return (
    typeof fn === "function" &&
    fn.constructor?.name === "AsyncGeneratorFunction"
  );
}

/**
 * Arguments that cannot be sent faithfully: NaN or Infinity (JSON writes them as null, which
 * the enforcer reads as a missing value) or a value that cannot be rendered, such as an
 * invalid Date. The call is blocked, and nothing is sent about it.
 */
class UnbuildableArgs extends Error {
  constructor(readonly kind: ClientRequestError) {
    super("request could not be built");
  }
}

const MAX_SERIALIZE_DEPTH = 64;
const MAX_SERIALIZE_NODES = 100_000;

// Copies a value into plain JSON types for the enforcer. The tool runs on the
// original objects, so the copy has to keep every field a policy might read
// (the recipient of a message, for one): Maps and Sets keep their contents,
// objects with toJSON use it, and a value nested past the depth limit is kept
// as JSON text instead of a placeholder. `seen` holds the objects on the
// current path only, so a value that appears twice is copied twice and only a
// real cycle is marked. A value with more than 100,000 nodes (one shared
// object repeated until it explodes, for one) throws, so the call is refused
// rather than evaluated on a partial copy.
function toSerializable(
  value: unknown,
  seen: WeakSet<object>,
  depth = 0,
  budget: { left: number } = { left: MAX_SERIALIZE_NODES },
): unknown {
  budget.left -= 1;
  if (budget.left < 0) {
    throw new Error("tool arguments are too large to evaluate");
  }
  if (value == null) return value;
  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new UnbuildableArgs("non_finite_number");
  }
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return value;
  }
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "symbol") return value.toString();
  if (typeof value === "function") return "[function]";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new UnbuildableArgs("invalid_date");
    }
    return value.toISOString();
  }
  if (typeof value !== "object") return String(value);
  if (seen.has(value)) return "[circular]";
  if (depth > MAX_SERIALIZE_DEPTH) {
    // The subtree is sent as one string, so look inside it first: JSON would
    // turn a non-finite number in it into null.
    if (hasNonFiniteNumber(value)) {
      throw new UnbuildableArgs("non_finite_number");
    }
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => toSerializable(item, seen, depth + 1, budget));
    }
    if (value instanceof Set) {
      return Array.from(value, (item) =>
        toSerializable(item, seen, depth + 1, budget),
      );
    }
    if (value instanceof Map) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of value) {
        out[String(k)] = toSerializable(v, seen, depth + 1, budget);
      }
      return out;
    }
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") {
      return toSerializable(
        (toJSON as () => unknown).call(value),
        seen,
        depth + 1,
        budget,
      );
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = toSerializable(v, seen, depth + 1, budget);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function toolArgsFromCall(
  args: unknown[],
): Record<string, unknown> | undefined {
  if (args.length === 0) return undefined;
  const seen = new WeakSet<object>();
  if (
    args.length === 1 &&
    args[0] !== null &&
    typeof args[0] === "object" &&
    !Array.isArray(args[0])
  ) {
    return toSerializable(args[0], seen) as Record<string, unknown>;
  }
  return { args: toSerializable(args, seen) };
}

/** Why the call's arguments cannot be built into a request, or undefined when they can. */
function argsUnbuildableKind(args: unknown[]): ClientRequestError | undefined {
  try {
    toolArgsFromCall(args);
    return undefined;
  } catch (err) {
    if (err instanceof UnbuildableArgs) return err.kind;
    throw err;
  }
}

/** True when the call's arguments cannot be built into a request. */
function argsUnbuildable(args: unknown[]): boolean {
  return argsUnbuildableKind(args) !== undefined;
}

/** The call's arguments for telemetry, or undefined when they cannot be built. */
function safeToolArgs(args: unknown[]): Record<string, unknown> | undefined {
  try {
    return toolArgsFromCall(args);
  } catch (err) {
    if (err instanceof UnbuildableArgs) return undefined;
    throw err;
  }
}

function pendingSessionToolCalls(
  toolCalls: string[],
  toolName: string,
): string[] {
  if (toolCalls.length === 0 || toolCalls[toolCalls.length - 1] !== toolName) {
    return [...toolCalls, toolName];
  }
  return [...toolCalls];
}

function resolveActionAttestationId(config: ThothConfig): string {
  const configured = config.actionAttestationId?.trim();
  if (configured) {
    return configured;
  }
  return crypto.randomUUID();
}

function buildDeferredReason(decision: {
  reason?: string;
  deferReason?: string;
  deferTimeoutSeconds?: number;
}): string {
  const base =
    decision.deferReason ??
    decision.reason ??
    "deferred pending additional context";
  if (
    typeof decision.deferTimeoutSeconds === "number" &&
    Number.isFinite(decision.deferTimeoutSeconds) &&
    decision.deferTimeoutSeconds > 0
  ) {
    return `${base} (retry in ${decision.deferTimeoutSeconds}s)`;
  }
  return base;
}

function logDecision(
  toolName: string,
  decision: {
    decision: DecisionType;
    decisionReasonCode?: string;
    reason?: string;
    holdToken?: string;
    actionAttestationId?: string;
  },
  phase: "enforce" | "step_up_resolved" | "observe",
  sessionId: string,
  traceId: string,
  actionAttestationId: string,
): void {
  if (typeof console?.debug !== "function" || !shouldLogDecisionDebug()) {
    return;
  }
  console.debug(
    "thoth %s decision tool=%s decision=%s reason_code=%s trace_id=%s action_attestation_id=%s session_id=%s",
    phase,
    toolName,
    decision.decision,
    decision.decisionReasonCode ?? "",
    traceId,
    decision.actionAttestationId ?? actionAttestationId,
    sessionId,
  );
}

// Maps the enforcer's modified arguments back onto the call. The shape follows
// how the call was sent (see toolArgsFromCall): one object argument is sent as
// itself, anything else as { args: [...] }. Returns undefined when the
// modification cannot be applied, so the caller refuses the call instead of
// running the original, unmodified arguments.
function applyModifiedArgs(
  args: unknown[],
  modifiedToolArgs?: Record<string, unknown>,
): unknown[] | undefined {
  if (!modifiedToolArgs || Object.keys(modifiedToolArgs).length === 0) {
    return undefined;
  }

  if (
    args.length === 1 &&
    args[0] !== null &&
    typeof args[0] === "object" &&
    !Array.isArray(args[0])
  ) {
    return [modifiedToolArgs];
  }

  const argsValue = modifiedToolArgs.args;
  if (Array.isArray(argsValue)) {
    return argsValue;
  }

  if ("arg0" in modifiedToolArgs) {
    return [modifiedToolArgs["arg0"]];
  }
  if ("input" in modifiedToolArgs) {
    return [modifiedToolArgs["input"]];
  }

  const indexed = Object.entries(modifiedToolArgs)
    .map(([key, value]) => {
      const match = /^arg(\d+)$/.exec(key);
      return match ? { index: Number(match[1]), value } : null;
    })
    .filter(
      (entry): entry is { index: number; value: unknown } => entry !== null,
    )
    .sort((a, b) => a.index - b.index);
  if (
    indexed.length > 0 &&
    indexed[0].index === 0 &&
    indexed[indexed.length - 1].index === indexed.length - 1
  ) {
    return indexed.map((entry) => entry.value);
  }

  return undefined;
}

type EnforceOutcome = {
  effectiveArgs: unknown[];
  decision?: EnforcementDecision;
};

type EmitEventArgs = {
  eventType: EventType;
  content: string;
  sessionToolCalls: string[];
  metadata?: Record<string, unknown>;
  violationId?: string;
};

function payloadSizeBytes(value: unknown): number | undefined {
  try {
    return JSON.stringify(value).length;
  } catch {
    return undefined;
  }
}

function decisionToMetadata(
  decision: EnforcementDecision | undefined,
): Record<string, unknown> {
  if (!decision) {
    return {};
  }
  const metadata: Record<string, unknown> = {
    authorization_decision: decision.authorizationDecision ?? decision.decision,
  };
  if (decision.decisionReasonCode) {
    metadata.decision_reason_code = decision.decisionReasonCode;
  }
  if (decision.actionClassification) {
    metadata.action_classification = decision.actionClassification;
  }
  if (decision.actionAttestationId) {
    metadata.action_attestation_id = decision.actionAttestationId;
  }
  if (decision.deferTimeoutSeconds) {
    metadata.defer_timeout_seconds = decision.deferTimeoutSeconds;
  }
  if (decision.stepUpTimeoutSeconds) {
    metadata.step_up_timeout_seconds = decision.stepUpTimeoutSeconds;
  }
  if (typeof decision.riskScore === "number") {
    metadata.risk_score = decision.riskScore;
  }
  if (typeof decision.latencyMs === "number") {
    metadata.latency_ms = decision.latencyMs;
  }
  if (decision.packId) {
    metadata.pack_id = decision.packId;
  }
  if (decision.packVersion) {
    metadata.pack_version = decision.packVersion;
  }
  if (typeof decision.ruleVersion === "number") {
    metadata.rule_version = decision.ruleVersion;
  }
  if (decision.regulatoryRegimes) {
    metadata.regulatory_regimes = decision.regulatoryRegimes;
  }
  if (decision.matchedRuleIds) {
    metadata.matched_rule_ids = decision.matchedRuleIds;
  }
  if (decision.matchedControlIds) {
    metadata.matched_control_ids = decision.matchedControlIds;
  }
  if (decision.policyReferences) {
    metadata.policy_references = decision.policyReferences;
  }
  if (decision.modelSignals) {
    metadata.model_signals = decision.modelSignals;
  }
  if (decision.receipt) {
    metadata.receipt = decision.receipt;
  }
  return metadata;
}

const ARGS_WITHHELD = "args_withheld";
const ARGS_WITHHELD_NOTE =
  "Thoth was not sent this call's argument values (data handling is set to withhold them), so a rule that needs the " +
  "values could not be checked and the call was held for review. Approve it, or change the data handling setting " +
  "(THOTH_DATA_HANDLING_TOOL_ARGUMENTS) if value-based rules should run.";

function createPolicyViolation(
  toolName: string,
  decision: EnforcementDecision,
  fallbackReason: string,
  explanation?: EnforcementDecision["explanation"],
): ThothPolicyViolation {
  let reason = decision.reason ?? fallbackReason;
  if (
    decision.decisionReasonCode === ARGS_WITHHELD &&
    !reason.includes(ARGS_WITHHELD_NOTE)
  ) {
    reason = `${reason} [args_withheld: ${ARGS_WITHHELD_NOTE}]`;
  }
  return new ThothPolicyViolation(toolName, reason, decision.violationId, {
    decisionReasonCode: decision.decisionReasonCode,
    actionClassification: decision.actionClassification,
    authorizationDecision: decision.authorizationDecision ?? decision.decision,
    deferTimeoutSeconds: decision.deferTimeoutSeconds,
    stepUpTimeoutSeconds: decision.stepUpTimeoutSeconds,
    riskScore: decision.riskScore,
    latencyMs: decision.latencyMs,
    packId: decision.packId,
    packVersion: decision.packVersion,
    ruleVersion: decision.ruleVersion,
    regulatoryRegimes: decision.regulatoryRegimes,
    matchedRuleIds: decision.matchedRuleIds,
    matchedControlIds: decision.matchedControlIds,
    policyReferences: decision.policyReferences,
    modelSignals: decision.modelSignals,
    receipt: decision.receipt,
    decisionEnvelopeVersion: decision.decisionEnvelopeVersion,
    enforcementTraceId: decision.enforcementTraceId,
    actionAttestationId: decision.actionAttestationId,
    fastmlFeatures: decision.fastmlFeatures,
    scoreComponents: decision.scoreComponents,
    topContributors: decision.topContributors,
    decisionEvidence: decision.decisionEvidence,
    explanation,
  });
}

function baseToolEventMetadata(
  toolName: string,
  args: unknown[],
  cfg: Required<ThothConfig> & { apiUrl: string },
  enforcementTraceId: string,
  actionAttestationId: string,
): Record<string, unknown> {
  const toolArgs = safeToolArgs(args);
  return {
    sdk_language: "typescript",
    environment: cfg.environment,
    enforcement_trace_id: enforcementTraceId,
    action_attestation_id: actionAttestationId,
    ...(cfg.purpose !== undefined ? { purpose: cfg.purpose } : {}),
    ...(cfg.purpose !== undefined ? { purpose_context: cfg.purpose } : {}),
    ...(cfg.dataClassification !== undefined
      ? { data_classification: cfg.dataClassification }
      : {}),
    ...(cfg.taskContext !== undefined
      ? {
          task_context: cfg.taskContext,
          delegation_context: cfg.taskContext,
        }
      : {}),
    tool_call: {
      name: toolName,
      ...(toolArgs !== undefined && { arguments: toolArgs }),
    },
    ...(toolArgs !== undefined && { tool_args: toolArgs }),
  };
}

function policyViolationMetadata(
  violation: ThothPolicyViolation,
): Record<string, unknown> {
  const metadata: Record<string, unknown> = {
    authorization_decision:
      violation.authorizationDecision ?? DecisionType.BLOCK,
  };
  if (violation.decisionReasonCode) {
    metadata.decision_reason_code = violation.decisionReasonCode;
  }
  if (violation.actionClassification) {
    metadata.action_classification = violation.actionClassification;
  }
  if (violation.deferTimeoutSeconds) {
    metadata.defer_timeout_seconds = violation.deferTimeoutSeconds;
  }
  if (violation.stepUpTimeoutSeconds) {
    metadata.step_up_timeout_seconds = violation.stepUpTimeoutSeconds;
  }
  if (typeof violation.riskScore === "number") {
    metadata.risk_score = violation.riskScore;
  }
  if (typeof violation.latencyMs === "number") {
    metadata.latency_ms = violation.latencyMs;
  }
  if (violation.packId) {
    metadata.pack_id = violation.packId;
  }
  if (violation.packVersion) {
    metadata.pack_version = violation.packVersion;
  }
  if (typeof violation.ruleVersion === "number") {
    metadata.rule_version = violation.ruleVersion;
  }
  if (violation.regulatoryRegimes) {
    metadata.regulatory_regimes = violation.regulatoryRegimes;
  }
  if (violation.matchedRuleIds) {
    metadata.matched_rule_ids = violation.matchedRuleIds;
  }
  if (violation.matchedControlIds) {
    metadata.matched_control_ids = violation.matchedControlIds;
  }
  if (violation.policyReferences) {
    metadata.policy_references = violation.policyReferences;
  }
  if (violation.modelSignals) {
    metadata.model_signals = violation.modelSignals;
  }
  if (violation.receipt) {
    metadata.receipt = violation.receipt;
  }
  if (violation.explanation) {
    metadata.human_explanation = violation.explanation;
  }
  return metadata;
}

function wrapAsAsyncGenerator(
  toolName: string,
  fn: (...args: unknown[]) => AsyncGenerator,
  toolCalls: string[],
  enforce: (
    args: unknown[],
    actionAttestationId: string,
  ) => Promise<EnforceOutcome>,
  emit: (args: EmitEventArgs) => Promise<void>,
  baseMetadataForArgs: (
    args: unknown[],
    actionAttestationId: string,
  ) => Record<string, unknown>,
  resolveActionAttestationIdForCall: () => string,
  guard: (args: unknown[]) => void,
): (...args: unknown[]) => AsyncGenerator {
  return async function* (...args: unknown[]) {
    guard(args);
    const actionAttestationId = resolveActionAttestationIdForCall();
    const baseMetadata = baseMetadataForArgs(args, actionAttestationId);
    const start = Date.now();
    const sessionToolCalls = pendingSessionToolCalls(toolCalls, toolName);
    await emit({
      eventType: EventType.TOOL_CALL_PRE,
      content: "tool invocation requested",
      sessionToolCalls,
      metadata: {
        ...baseMetadata,
        event_phase: "pre",
      },
    });
    let effectiveArgs: unknown[];
    let decision: EnforcementDecision | undefined;
    try {
      const outcome = await enforce(args, actionAttestationId);
      effectiveArgs = outcome.effectiveArgs;
      decision = outcome.decision;
    } catch (error) {
      if (error instanceof ThothPolicyViolation) {
        await emit({
          eventType: EventType.TOOL_CALL_BLOCK,
          content: error.reason,
          sessionToolCalls,
          violationId: error.violationId,
          metadata: {
            ...baseMetadata,
            ...policyViolationMetadata(error),
            event_phase: "block",
            duration_ms: Date.now() - start,
          },
        });
      }
      throw error;
    }
    toolCalls.push(toolName);
    const gen = fn(...effectiveArgs);
    const results: unknown[] = [];
    try {
      for await (const chunk of gen) {
        results.push(chunk);
        yield chunk;
      }
      await emit({
        eventType: EventType.TOOL_CALL_POST,
        content: "tool invocation completed",
        sessionToolCalls: toolCalls,
        metadata: {
          ...baseMetadata,
          ...decisionToMetadata(decision),
          event_phase: "post",
          duration_ms: Date.now() - start,
          result_type: "array",
          result_size_bytes: payloadSizeBytes(results),
        },
      });
    } finally {
      // no-op: handled above so we can emit richer metadata and duration
    }
  };
}

export function instrument<T extends object>(agent: T, config: ThothConfig): T {
  // Resolved first, as before: a missing API URL throws even without tools.
  resolveApiUrl(config);
  const tools = (agent as Record<string, unknown>).tools;
  if (!Array.isArray(tools)) return agent;
  const session = openSession(config);
  session.report(tools);
  for (const tool of tools) {
    const originalRun = tool.run?.bind(tool);
    if (!originalRun) continue;
    tool.run = session.wrap(tool.name ?? String(tool), originalRun);
  }
  return agent;
}

/** A tool as the inventory reads it. */
export interface InventoryTool {
  name?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  input_schema?: unknown;
}

// --- actingFor ---------------------------------------------------------------

/**
 * What the governed tools of one agent share in an actingFor block: the
 * session's ID and its tool-call history. Nothing that decides a check is
 * shared: each tool is checked with its own config.
 */
interface SharedSession {
  sessionId: string;
  toolCalls: string[];
}

/** The user a block of governed calls acts for (actingFor). */
interface ActingFor {
  userId: string;
  /** The caller's session name, when the block continues a named session. */
  sessionId?: string;
  /** The block's own sessions, one per agent, when it names none. */
  sessions: Map<string, SharedSession>;
}

const actingForStore = new AsyncLocalStorage<ActingFor>();

// Sessions named by the caller (actingFor(..., { sessionId })), kept so a
// later request resuming one continues its tool-call history. Oldest dropped first.
const MAX_NAMED_SESSIONS = 10_000;
const namedSessions = new Map<string, SharedSession>();

/** Runs `fn` with governed calls acting for `userId`; see actingFor(). */
export function runActingFor<T>(
  userId: string,
  sessionId: string | undefined,
  fn: () => T,
): T {
  return actingForStore.run({ userId, sessionId, sessions: new Map() }, fn);
}

/**
 * The session ID Thoth sees for a caller-named session. The caller's ID is
 * only unique within one user's sessions, so two users naming the same ID
 * must never share a session in Thoth: the ID sent is derived from the
 * tenant, agent, user and the caller's ID. It is stable across processes, so
 * a later request resuming the session continues it, and the Python SDK
 * derives the same ID.
 */
export function namedSessionId(
  config: Pick<ThothConfig, "tenantId" | "agentId">,
  userId: string,
  sessionId: string,
): string {
  const hex = createHash("sha256")
    .update(
      [
        "thoth-named-session-v1",
        config.tenantId,
        config.agentId,
        userId,
        sessionId,
      ].join("\u0000"),
    )
    .digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The shared session a call inside an actingFor block runs in, for a session
 * opened with no userId: one per agent and block, or the named session it
 * continues. Every governed tool of the same agent in the block shares its ID
 * and history, however its tools were governed (init(), instrument() or a
 * govern* function); each is still checked with its own config.
 */
function actingForShared(config: ThothConfig, actor: ActingFor): SharedSession {
  const agent = [config.tenantId, config.agentId, resolveApiUrl(config)].join(
    "\u0000",
  );
  if (!actor.sessionId) {
    let shared = actor.sessions.get(agent);
    if (!shared) {
      shared = { sessionId: crypto.randomUUID(), toolCalls: [] };
      actor.sessions.set(agent, shared);
    }
    return shared;
  }
  // Keyed by user too, so one user's history never feeds another's decisions.
  const key = [agent, actor.userId, actor.sessionId].join("\u0000");
  let shared = namedSessions.get(key);
  if (shared) {
    namedSessions.delete(key);
  } else {
    shared = {
      sessionId: namedSessionId(config, actor.userId, actor.sessionId),
      toolCalls: [],
    };
  }
  namedSessions.set(key, shared);
  while (namedSessions.size > MAX_NAMED_SESSIONS) {
    namedSessions.delete(namedSessions.keys().next().value as string);
  }
  return shared;
}

/** One Thoth session that governs tools by name (openSession). */
export interface GovernedSession {
  readonly sessionId: string;
  /** Governs one tool's function: checked by Thoth before it runs. */
  wrap(
    toolName: string,
    run: (...args: unknown[]) => unknown,
  ): (...args: unknown[]) => unknown;
  /** Sends tools' names and schemas to the tool inventory, in the background. */
  report(tools: InventoryTool[]): void;
}

/**
 * Opens one Thoth session. Every function it wraps shares the session's ID and
 * tool-call history, including tools first seen after it opens (an MCP
 * server's, for example). instrument() is a session wrapping an agent's tools.
 */
export function openSession(
  config: ThothConfig,
  options: { sessionId?: string; toolCalls?: string[] } = {},
): GovernedSession {
  warnFailOpenEnvIgnored();
  warnClientEnforcementIgnored(config.enforcement);
  const apiUrl = resolveApiUrl(config);
  const cfg = { ...DEFAULTS, ...config } as Required<ThothConfig> & {
    apiUrl: string;
  };
  cfg.apiUrl = apiUrl;
  // Resolve data handling now so an invalid setting fails when the client is
  // built, never on a call that would then send values unprotected.
  dataHandlingFor(cfg);
  localScanEnabled(cfg);
  const sessionId = options.sessionId || crypto.randomUUID();
  const enforcementTraceId = cfg.enforcementTraceId ?? sessionId;
  // Shared with other sessions only for actingFor (actingForShared).
  const toolCalls: string[] = options.toolCalls ?? [];

  const report = (tools: InventoryTool[]): void => {
    if (
      typeof process !== "undefined" &&
      process.env?.THOTH_TOOL_INVENTORY?.toLowerCase() === "off"
    ) {
      return;
    }
    // Defer metadata conversion as well as transport; neither can break startup.
    void Promise.resolve()
      .then(() => {
        const strip = (
          value: unknown,
          depth = 0,
          namedMap = false,
        ): unknown => {
          if (depth > 32) throw new Error("schema too deep");
          if (Array.isArray(value))
            return value.map((item) => strip(item, depth + 1));
          if (value && typeof value === "object")
            return Object.fromEntries(
              Object.entries(value)
                .filter(
                  ([key]) =>
                    namedMap ||
                    ![
                      "default",
                      "examples",
                      "example",
                      "const",
                      "enum",
                    ].includes(key),
                )
                .map(([key, item]) => [
                  key,
                  strip(
                    item,
                    depth + 1,
                    !namedMap &&
                      [
                        "properties",
                        "patternProperties",
                        "$defs",
                        "definitions",
                      ].includes(key),
                  ),
                ]),
            );
          return value;
        };
        for (let offset = 0; offset < tools.length; offset += 100) {
          try {
            const inventory = tools
              .slice(offset, offset + 100)
              .map((tool) => ({
                name: String(tool.name ?? ""),
                description: String(tool.description ?? "").slice(0, 4096),
                input_schema: strip(
                  tool.inputSchema ?? tool.input_schema ?? {},
                ),
              }))
              .filter((tool) => tool.name);
            const body = JSON.stringify({
              agent_id: cfg.agentId,
              source: "typescript_sdk",
              tools: inventory,
            });
            void fetch(
              `${apiUrl.replace(/\/$/, "")}/${encodeURIComponent(cfg.tenantId)}/thoth/tool-inventory`,
              {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  ...(cfg.apiKey ? { "x-api-key": cfg.apiKey } : {}),
                },
                body,
                signal: AbortSignal.timeout(2000),
              },
            ).catch(() => undefined);
          } catch {
            /* Advisory metadata must not affect instrumentation. */
          }
        }
      })
      .catch(() => undefined);
  };

  const llmInvocationEvent: BehavioralEvent = {
    eventId: tenantScopedEventId(cfg.tenantId),
    eventType: EventType.LLM_INVOCATION,
    agentId: cfg.agentId,
    tenantId: cfg.tenantId,
    sessionId,
    purpose: cfg.purpose,
    dataClassification: cfg.dataClassification,
    taskContext: cfg.taskContext,
    initiatedBy:
      typeof cfg.taskContext?.["initiated_by"] === "string"
        ? (cfg.taskContext["initiated_by"] as string)
        : typeof cfg.taskContext?.["initiatedBy"] === "string"
          ? (cfg.taskContext["initiatedBy"] as string)
          : undefined,
    taskId:
      typeof cfg.taskContext?.["task_id"] === "string"
        ? (cfg.taskContext["task_id"] as string)
        : typeof cfg.taskContext?.["taskId"] === "string"
          ? (cfg.taskContext["taskId"] as string)
          : undefined,
    delegationChain: Array.isArray(cfg.taskContext?.["chain"])
      ? (cfg.taskContext?.["chain"] as unknown[])
          .map((item) => String(item).trim())
          .filter((item) => item.length > 0)
      : undefined,
    toolName: "thoth_sdk",
    occurredAt: new Date(),
    content: "thoth_sdk_session_start",
    sourceType: SourceType.AGENT_LLM_INVOCATION,
    userId: cfg.userId,
    approvedScope: cfg.approvedScope,
    enforcementMode: cfg.enforcement,
    sessionToolCalls: [],
    metadata: {
      enforcement_trace_id: enforcementTraceId,
      environment: cfg.environment,
      ...(cfg.purpose !== undefined ? { purpose: cfg.purpose } : {}),
      ...(cfg.purpose !== undefined ? { purpose_context: cfg.purpose } : {}),
      ...(cfg.dataClassification !== undefined
        ? { data_classification: cfg.dataClassification }
        : {}),
      ...(cfg.taskContext !== undefined
        ? {
            task_context: cfg.taskContext,
            delegation_context: cfg.taskContext,
          }
        : {}),
    },
  };
  void emitBehavioralEvent(
    llmInvocationEvent,
    cfg.apiUrl,
    cfg.apiKey ?? "",
  ).catch(() => undefined);

  const wrap = (
    toolName: string,
    originalRun: (...args: unknown[]) => unknown,
  ): ((...args: unknown[]) => unknown) => {
    // Runs first, before any request about the call (telemetry, explain, enforce):
    // arguments that cannot be built block the call and send nothing. A client
    // labelled observe goes on to enforce(), which records the call without its
    // arguments and then blocks it the same way.
    const guard = (args: unknown[]): void => {
      if (cfg.enforcement === EnforcementMode.OBSERVE) return;
      if (argsUnbuildable(args)) {
        console.error(
          "thoth: tool arguments cannot be built into a request, call blocked (tool=%s)",
          toolName,
        );
        throw createPolicyViolation(
          toolName,
          {
            decision: DecisionType.BLOCK,
            reason: "request could not be built",
          },
          "request could not be built",
        );
      }
    };
    const enforce = async (
      args: unknown[],
      actionAttestationId: string,
    ): Promise<EnforceOutcome> => {
      if (cfg.enforcement === EnforcementMode.OBSERVE) {
        const unbuildable = argsUnbuildableKind(args);
        if (unbuildable !== undefined) {
          // Only the class is logged and sent, never a value. The record is best effort
          // and waits no longer than its short timeouts; the call is blocked either way.
          console.error(
            "thoth: tool arguments cannot be built into a request, call blocked (tool=%s kind=%s)",
            toolName,
            unbuildable,
          );
          await reportClientRequestError(
            cfg,
            toolName,
            sessionId,
            pendingSessionToolCalls(toolCalls, toolName),
            unbuildable,
            enforcementTraceId,
            actionAttestationId,
          );
          throw createPolicyViolation(
            toolName,
            {
              decision: DecisionType.BLOCK,
              reason: "request could not be built",
            },
            "request could not be built",
          );
        }
      }
      // The decision is Thoth's: cfg.enforcement only labels the request. Whether
      // the agent observes or enforces is set in Thoth for the agent; an observing
      // agent gets ALLOW, with the would-be decision kept server-side.

      const decision = await checkEnforce(
        cfg,
        toolName,
        sessionId,
        pendingSessionToolCalls(toolCalls, toolName),
        toolArgsFromCall(args),
        enforcementTraceId,
        actionAttestationId,
      );
      if (!decision.actionAttestationId) {
        decision.actionAttestationId = actionAttestationId;
      }
      const initialExplanation = await requestHumanExplanation(
        cfg,
        decision,
        toolName,
        sessionId,
        pendingSessionToolCalls(toolCalls, toolName),
        toolArgsFromCall(args),
        actionAttestationId,
      );
      if (initialExplanation) {
        decision.explanation = initialExplanation;
      }
      const applyModification = (
        modified: Record<string, unknown> | undefined,
        finalDecision: EnforcementDecision,
      ): EnforceOutcome => {
        if (argumentsWithheld(cfg)) {
          // The server only saw hashes or placeholders, so a rewrite (which a
          // conforming server never sends) would feed those into the tool, and
          // running the original arguments would hide a server or contract
          // problem. Fail closed: the tool does not run.
          throw createPolicyViolation(
            toolName,
            {
              ...finalDecision,
              reason:
                "the server returned an argument rewrite although argument values were withheld (data handling); this indicates a server or contract problem; the call was not run",
            },
            "argument rewrite refused",
            initialExplanation,
          );
        }
        const effectiveArgs = applyModifiedArgs(args, modified);
        if (!effectiveArgs) {
          throw createPolicyViolation(
            toolName,
            finalDecision,
            "modified arguments could not be applied; the call was not run",
            initialExplanation,
          );
        }
        return { effectiveArgs, decision: finalDecision };
      };
      logDecision(
        toolName,
        decision,
        "enforce",
        sessionId,
        enforcementTraceId,
        actionAttestationId,
      );
      if (decision.decision === DecisionType.STEP_UP) {
        const holdToken = decision.holdToken;
        if (!holdToken) {
          throw createPolicyViolation(
            toolName,
            decision,
            "step-up required but hold token missing",
            initialExplanation,
          );
        }
        const resolved = await awaitStepUpDecision(cfg, holdToken);
        if (!resolved.actionAttestationId) {
          resolved.actionAttestationId = actionAttestationId;
        }
        logDecision(
          toolName,
          resolved,
          "step_up_resolved",
          sessionId,
          enforcementTraceId,
          actionAttestationId,
        );
        if (resolved.decision === DecisionType.BLOCK) {
          const resolvedExplanation =
            (await requestHumanExplanation(
              cfg,
              resolved,
              toolName,
              sessionId,
              pendingSessionToolCalls(toolCalls, toolName),
              toolArgsFromCall(args),
              actionAttestationId,
            )) ?? initialExplanation;
          throw createPolicyViolation(
            toolName,
            resolved,
            "step-up blocked",
            resolvedExplanation,
          );
        }
        if (resolved.decision === DecisionType.STEP_UP) {
          throw new ThothPolicyViolation(
            toolName,
            "step-up unresolved",
            decision.violationId ?? resolved.violationId,
            {
              decisionReasonCode:
                resolved.decisionReasonCode ?? decision.decisionReasonCode,
              actionClassification:
                resolved.actionClassification ?? decision.actionClassification,
              authorizationDecision: DecisionType.STEP_UP,
              stepUpTimeoutSeconds:
                resolved.stepUpTimeoutSeconds ?? decision.stepUpTimeoutSeconds,
              riskScore: resolved.riskScore ?? decision.riskScore,
              latencyMs: resolved.latencyMs ?? decision.latencyMs,
              packId: resolved.packId ?? decision.packId,
              packVersion: resolved.packVersion ?? decision.packVersion,
              ruleVersion: resolved.ruleVersion ?? decision.ruleVersion,
              regulatoryRegimes:
                resolved.regulatoryRegimes ?? decision.regulatoryRegimes,
              matchedRuleIds:
                resolved.matchedRuleIds ?? decision.matchedRuleIds,
              matchedControlIds:
                resolved.matchedControlIds ?? decision.matchedControlIds,
              policyReferences:
                resolved.policyReferences ?? decision.policyReferences,
              modelSignals: resolved.modelSignals ?? decision.modelSignals,
              receipt: resolved.receipt ?? decision.receipt,
              actionAttestationId:
                resolved.actionAttestationId ??
                decision.actionAttestationId ??
                actionAttestationId,
              explanation: initialExplanation,
            },
          );
        }
        if (resolved.decision === DecisionType.DEFER) {
          throw new ThothPolicyViolation(
            toolName,
            buildDeferredReason(resolved),
            resolved.violationId,
            {
              decisionReasonCode: resolved.decisionReasonCode,
              actionClassification: resolved.actionClassification,
              authorizationDecision: DecisionType.DEFER,
              deferTimeoutSeconds: resolved.deferTimeoutSeconds,
              riskScore: resolved.riskScore,
              latencyMs: resolved.latencyMs,
              packId: resolved.packId,
              packVersion: resolved.packVersion,
              ruleVersion: resolved.ruleVersion,
              regulatoryRegimes: resolved.regulatoryRegimes,
              matchedRuleIds: resolved.matchedRuleIds,
              matchedControlIds: resolved.matchedControlIds,
              policyReferences: resolved.policyReferences,
              modelSignals: resolved.modelSignals,
              receipt: resolved.receipt,
              actionAttestationId:
                resolved.actionAttestationId ?? actionAttestationId,
              explanation: initialExplanation,
            },
          );
        }
        // A held call that is approved comes back as a plain ALLOW, so the
        // arguments the enforcer redacted when it held the call are on the
        // initial decision.
        const heldModification =
          resolved.decision === DecisionType.ALLOW &&
          decision.modifiedToolArgs &&
          Object.keys(decision.modifiedToolArgs).length > 0
            ? decision.modifiedToolArgs
            : undefined;
        if (resolved.decision === DecisionType.MODIFY || heldModification) {
          return applyModification(
            heldModification ?? resolved.modifiedToolArgs,
            resolved,
          );
        }
        return { effectiveArgs: args, decision: resolved };
      }
      if (decision.decision === DecisionType.BLOCK) {
        throw createPolicyViolation(
          toolName,
          decision,
          "blocked",
          initialExplanation,
        );
      }
      if (decision.decision === DecisionType.DEFER) {
        throw new ThothPolicyViolation(
          toolName,
          buildDeferredReason(decision),
          decision.violationId,
          {
            decisionReasonCode: decision.decisionReasonCode,
            actionClassification: decision.actionClassification,
            authorizationDecision: DecisionType.DEFER,
            deferTimeoutSeconds: decision.deferTimeoutSeconds,
            riskScore: decision.riskScore,
            latencyMs: decision.latencyMs,
            packId: decision.packId,
            packVersion: decision.packVersion,
            ruleVersion: decision.ruleVersion,
            regulatoryRegimes: decision.regulatoryRegimes,
            matchedRuleIds: decision.matchedRuleIds,
            matchedControlIds: decision.matchedControlIds,
            policyReferences: decision.policyReferences,
            modelSignals: decision.modelSignals,
            receipt: decision.receipt,
            actionAttestationId:
              decision.actionAttestationId ?? actionAttestationId,
            explanation: initialExplanation,
          },
        );
      }
      if (decision.decision === DecisionType.MODIFY) {
        return applyModification(decision.modifiedToolArgs, decision);
      }
      return { effectiveArgs: args, decision };
    };

    const emit = async ({
      eventType,
      content,
      sessionToolCalls,
      metadata,
      violationId,
    }: EmitEventArgs): Promise<void> => {
      const event: BehavioralEvent = {
        eventId: tenantScopedEventId(cfg.tenantId),
        eventType,
        agentId: cfg.agentId,
        tenantId: cfg.tenantId,
        sessionId,
        purpose: cfg.purpose,
        dataClassification: cfg.dataClassification,
        taskContext: cfg.taskContext,
        initiatedBy:
          typeof cfg.taskContext?.["initiated_by"] === "string"
            ? (cfg.taskContext["initiated_by"] as string)
            : typeof cfg.taskContext?.["initiatedBy"] === "string"
              ? (cfg.taskContext["initiatedBy"] as string)
              : undefined,
        taskId:
          typeof cfg.taskContext?.["task_id"] === "string"
            ? (cfg.taskContext["task_id"] as string)
            : typeof cfg.taskContext?.["taskId"] === "string"
              ? (cfg.taskContext["taskId"] as string)
              : undefined,
        delegationChain: Array.isArray(cfg.taskContext?.["chain"])
          ? (cfg.taskContext?.["chain"] as unknown[])
              .map((item) => String(item).trim())
              .filter((item) => item.length > 0)
          : undefined,
        toolName,
        occurredAt: new Date(),
        content,
        sourceType: SourceType.AGENT_TOOL_CALL,
        userId: cfg.userId,
        approvedScope: cfg.approvedScope,
        enforcementMode: cfg.enforcement,
        sessionToolCalls,
        metadata,
        violationId,
      };
      await emitBehavioralEvent(event, cfg.apiUrl, cfg.apiKey ?? "");
    };

    let wrapped: (...args: unknown[]) => unknown;

    if (isAsyncGeneratorFunction(originalRun)) {
      wrapped = wrapAsAsyncGenerator(
        toolName,
        originalRun as (...args: unknown[]) => AsyncGenerator,
        toolCalls,
        enforce,
        emit,
        (args: unknown[], actionAttestationId: string) =>
          baseToolEventMetadata(
            toolName,
            args,
            cfg,
            enforcementTraceId,
            actionAttestationId,
          ),
        () => resolveActionAttestationId(cfg),
        guard,
      );
    } else {
      const wrappedAsync = async (...args: unknown[]) => {
        guard(args);
        const start = Date.now();
        const actionAttestationId = resolveActionAttestationId(cfg);
        const baseMetadata = baseToolEventMetadata(
          toolName,
          args,
          cfg,
          enforcementTraceId,
          actionAttestationId,
        );
        const sessionToolCalls = pendingSessionToolCalls(toolCalls, toolName);
        await emit({
          eventType: EventType.TOOL_CALL_PRE,
          content: "tool invocation requested",
          sessionToolCalls,
          metadata: {
            ...baseMetadata,
            event_phase: "pre",
          },
        });
        let outcome: EnforceOutcome;
        try {
          outcome = await enforce(args, actionAttestationId);
        } catch (error) {
          if (error instanceof ThothPolicyViolation) {
            await emit({
              eventType: EventType.TOOL_CALL_BLOCK,
              content: error.reason,
              sessionToolCalls,
              violationId: error.violationId,
              metadata: {
                ...baseMetadata,
                ...policyViolationMetadata(error),
                event_phase: "block",
                duration_ms: Date.now() - start,
              },
            });
          }
          throw error;
        }
        const checked: CheckedCall = {
          name: toolName,
          args: canonical(safeToolArgs(outcome.effectiveArgs) ?? {}),
          claimed: false,
        };
        const result = await governedCall.run(checked, () =>
          originalRun(...outcome.effectiveArgs),
        );
        toolCalls.push(toolName);
        await emit({
          eventType: EventType.TOOL_CALL_POST,
          content: "tool invocation completed",
          sessionToolCalls: toolCalls,
          metadata: {
            ...baseMetadata,
            ...decisionToMetadata(outcome.decision),
            event_phase: "post",
            duration_ms: Date.now() - start,
            result_type: result === null ? "null" : typeof result,
            result_size_bytes: payloadSizeBytes(result),
          },
        });
        return result;
      };
      wrapped = wrappedAsync;
    }

    // Preserve the original function name (equivalent of functools.wraps)
    Object.defineProperty(wrapped, "name", {
      value: originalRun.name,
      configurable: true,
    });

    return wrapped;
  };

  if (config.userId) return { sessionId, wrap, report };

  // Opened with no userId: a call inside an actingFor block is checked as
  // that user, with this session's own config, in the block's shared session
  // for this agent; any other call runs in this one.
  const asUser = new WeakMap<SharedSession, GovernedSession>();
  const governedWrap = (
    toolName: string,
    originalRun: (...args: unknown[]) => unknown,
  ): ((...args: unknown[]) => unknown) => {
    const own = wrap(toolName, originalRun);
    const perSession = new WeakMap<
      GovernedSession,
      (...args: unknown[]) => unknown
    >();
    const delegating = (...args: unknown[]): unknown => {
      const actor = actingForStore.getStore();
      if (!actor) return own(...args);
      const shared = actingForShared(config, actor);
      let session = asUser.get(shared);
      if (!session) {
        session = openSession(
          { ...config, userId: actor.userId },
          { sessionId: shared.sessionId, toolCalls: shared.toolCalls },
        );
        asUser.set(shared, session);
      }
      let governed = perSession.get(session);
      if (!governed) {
        governed = session.wrap(toolName, originalRun);
        perSession.set(session, governed);
      }
      return governed(...args);
    };
    Object.defineProperty(delegating, "name", {
      value: originalRun.name,
      configurable: true,
    });
    return delegating;
  };
  return { sessionId, wrap: governedWrap, report };
}
