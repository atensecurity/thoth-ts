import {
  dataHandlingFor,
  localScanEnabled,
  type DataHandlingOptions,
} from "./data-handling.js";
import { loadScanner } from "./local-scan.js";
import { currentPromptRef } from "./prompt-ref.js";
import {
  EnforcementDecision,
  DecisionType,
  EnforcementMode,
  HumanExplanation,
  ThothConfig,
} from "./models.js";

const FALLBACK: EnforcementDecision = {
  decision: DecisionType.BLOCK,
  reason: "enforcer unavailable",
};
// The enforcer's default request limit. A larger body is refused locally and never sent: the
// server answers 413 but may reset the connection while the client is still uploading, which
// would look like a transport failure, and fail-open treats that as allow.
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const REQUEST_TOO_LARGE: EnforcementDecision = {
  decision: DecisionType.BLOCK,
  reason:
    "enforcer_request_too_large: the request is larger than the enforcer accepts, so the action is not allowed; use smaller tool arguments or ask a reviewer for a held action",
};
// A 2xx whose body cannot be read as a decision. This is not an outage: fail-open covers
// enforcer infrastructure failures only, so it blocks in both modes.
const NOT_UNDERSTOOD: EnforcementDecision = {
  decision: DecisionType.BLOCK,
  reason: "enforcer response not understood",
};
// JSON.stringify writes NaN and Infinity as null, which the enforcer reads as a missing
// argument, so a rule can be evaded. Such a request is never built or sent.
const REQUEST_NOT_BUILT: EnforcementDecision = {
  decision: DecisionType.BLOCK,
  reason: "request could not be built",
};
// A 429 blocks with fail-open on or off.
const RATE_LIMITED: EnforcementDecision = {
  decision: DecisionType.BLOCK,
  reason: "enforcer rate limited (status=429)",
};
const FAIL_OPEN_FALLBACK: EnforcementDecision = {
  decision: DecisionType.ALLOW,
  reason: "enforcer unavailable (fail-open)",
};
const STEP_UP_TIMEOUT: EnforcementDecision = {
  decision: DecisionType.BLOCK,
  reason: "step-up auth timeout — no approver response",
};

type EnforceConfig = Required<
  Pick<
    ThothConfig,
    | "agentId"
    | "approvedScope"
    | "tenantId"
    | "userId"
    | "enforcement"
    | "apiKey"
    | "apiUrl"
    | "stepUpTimeoutMinutes"
    | "stepUpPollIntervalMs"
    | "environment"
    | "failOpen"
  >
> &
  Pick<
    ThothConfig,
    | "sessionIntent"
    | "policyContext"
    | "enforcementTraceId"
    | "actionAttestationId"
    | "purpose"
    | "dataClassification"
    | "taskContext"
  > &
  Pick<ThothConfig, "identityBinding"> &
  DataHandlingOptions;

/**
 * Scans the raw arguments (before they are withheld) and applies the client's
 * data handling to a request, last, so nothing added earlier reaches the wire
 * untransformed. A no-op when data handling is not configured.
 */
function withDataHandling(
  config: EnforceConfig,
  payload: Record<string, unknown>,
  toolName: string,
  rawToolArgs: Record<string, unknown> | undefined,
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const handling = dataHandlingFor(config);
  if (handling === undefined) return payload;
  if (handling.toolArguments !== undefined && localScanEnabled(config)) {
    // Only counts, categories, hostnames and recipient domains are reported; a
    // check that cannot finish is left out so Thoth sees it as missing.
    const findings = loadScanner()?.clientFindings(
      toolName,
      rawToolArgs ?? {},
      metadata,
    );
    if (findings !== undefined) payload["client_findings"] = findings;
  }
  return handling.apply(payload);
}

function defaultIdentityBinding(
  config: Pick<
    ThothConfig,
    "agentId" | "tenantId" | "userId" | "identityBinding"
  >,
): Record<string, unknown> {
  if (
    config.identityBinding &&
    Object.keys(config.identityBinding).length > 0
  ) {
    return { ...config.identityBinding };
  }
  const binding: Record<string, unknown> = {
    agent_id: config.agentId,
    tenant_id: config.tenantId,
  };
  if (config.userId) {
    binding.user_id = config.userId;
  }
  return binding;
}

// The identity binding of a flagged request when data handling is configured: the ids the SDK sets
// by default and nothing from the caller's own binding, which can carry free text and does not go
// through the data handling transform on this request.
function identifiersOnlyBinding(
  config: Pick<ThothConfig, "agentId" | "tenantId" | "userId">,
): Record<string, unknown> {
  const binding: Record<string, unknown> = {
    agent_id: config.agentId,
    tenant_id: config.tenantId,
  };
  if (config.userId) {
    binding.user_id = config.userId;
  }
  return binding;
}

const MAX_WALK_NODES = 5_000_000;

/**
 * True when NaN, Infinity or -Infinity appears anywhere in the tree, or when the tree is
 * too large to check (a limit that stops looking must block, never skip). Iterative and
 * cycle-safe, so depth does not matter.
 */
export function hasNonFiniteNumber(
  root: unknown,
  limit: number = MAX_WALK_NODES,
): boolean {
  const seen = new Set<object>();
  const stack: unknown[] = [root];
  let visited = 0;
  while (stack.length > 0) {
    const item = stack.pop();
    visited += 1;
    if (visited > limit) return true;
    if (typeof item === "number") {
      if (!Number.isFinite(item)) return true;
    } else if (item !== null && typeof item === "object") {
      if (seen.has(item)) continue;
      seen.add(item);
      if (item instanceof Map) {
        for (const [k, v] of item) stack.push(k, v);
      } else if (item instanceof Set) {
        for (const v of item) stack.push(v);
      } else {
        for (const child of Object.values(item as object)) stack.push(child);
      }
    }
  }
  return false;
}

// What fail-open covers among HTTP statuses. A 429 is a refusal to decide, not an
// outage: it blocks whatever the fail-open setting.
function isOutageStatus(status: number): boolean {
  return status >= 500;
}

const BILLING_DEFAULT_MESSAGE =
  "Thoth billing requires attention before governed actions can continue.";
const BILLING_DEFAULT_CODE = "billing_error";
// Reasons already logged, so a workspace that is out of actions logs once per reason, not once
// per tool call. The Python and Go SDKs do the same.
const billingLogged = new Set<string>();
// A billing answer is a few hundred bytes; a body past this is not read.
const MAX_BILLING_BODY_BYTES = 8 * 1024;

/**
 * A 402 whose body is a billing_error blocks with Thoth's own message, whatever the fail-open
 * setting: fail-open covers outages, not an unpaid or exhausted workspace. Any other 402, or a
 * billing_error on another status, is an ordinary rejection (undefined here). The wording and
 * the reason code match the Python and Go SDKs; testdata/sdk/refusal_golden.json pins all three.
 */
async function billingDecision(
  resp: Response,
): Promise<EnforcementDecision | undefined> {
  if (resp.status !== 402) return undefined;
  let error: unknown;
  try {
    const text = await resp.text();
    if (text.length > MAX_BILLING_BODY_BYTES) return undefined;
    const parsed: unknown = JSON.parse(text);
    error =
      parsed !== null && typeof parsed === "object"
        ? (parsed as Record<string, unknown>).error
        : undefined;
  } catch {
    return undefined;
  }
  if (error === null || typeof error !== "object") return undefined;
  const fields = error as Record<string, unknown>;
  if (fields.type !== "billing_error") return undefined;
  const message =
    typeof fields.message === "string" && fields.message !== ""
      ? fields.message
      : BILLING_DEFAULT_MESSAGE;
  const code =
    typeof fields.code === "string" && fields.code !== ""
      ? fields.code
      : BILLING_DEFAULT_CODE;
  if (!billingLogged.has(code)) {
    billingLogged.add(code);
    console.error("thoth: %s", message);
  }
  return {
    decision: DecisionType.BLOCK,
    reason: message,
    decisionReasonCode: `billing_${code}`,
  };
}

/**
 * Why a request could not be built. A closed set: the enforcer answers 422 to anything else,
 * so a class is never made up from an error message (which can quote a value).
 */
export type ClientRequestError =
  | "non_finite_number"
  | "unserialisable_value"
  | "too_deep"
  | "invalid_date"
  | "too_large";

const CAPABILITY_TTL_MS = 10 * 60 * 1000;
// An error is not an answer about the enforcer, so it is asked again sooner.
const CAPABILITY_ERROR_TTL_MS = 60 * 1000;
const FLAGGED_TIMEOUT_MS = 2000;
const capabilityCache = new Map<
  string,
  { supported: boolean; until: number }
>();
const unsupportedLogged = new Set<string>();
let flaggedFailureLogged = false;

/** Forgets the cached capability answer and the once-only logs (for tests). */
export function resetClientRequestErrorCapability(): void {
  capabilityCache.clear();
  capabilityInFlight.clear();
  unsupportedLogged.clear();
  flaggedFailureLogged = false;
}

function authHeaders(config: { apiKey?: string }): Record<string, string> {
  const headers: Record<string, string> = {};
  if (config.apiKey) {
    headers["Authorization"] = `Bearer ${config.apiKey}`;
    headers["X-Api-Key"] = config.apiKey;
  }
  return headers;
}

// Asks the enforcer once whether it records client_request_error, and caches the answer. A
// missing key, any error or a non-2xx means unsupported; the flag is then not sent, because an
// enforcer that ignores it would log an ALLOW for a call that enforcing would have blocked.
// What a flagged request keeps when the client has any data handling configured.
export const FLAGGED_IDENTIFIER_FIELDS: ReadonlySet<string> = new Set([
  "agent_id",
  "prompt_ref",
  "tenant_id",
  "user_id",
  "tool_name",
  "session_id",
  "session_tool_calls",
  "approved_scope",
  "enforcement_mode",
  "environment",
  "identity_binding",
  "client_request_error",
  "enforcement_trace_id",
  "action_attestation_id",
  "data_classification",
  "prompt_ref",
]);

const HEALTH_BODY_LIMIT = 64 * 1024;
const capabilityInFlight = new Map<string, Promise<boolean>>();

// Reads at most `limit` bytes of a response body; undefined when it is larger.
async function readBounded(
  resp: Response,
  limit: number,
): Promise<string | undefined> {
  if (resp.body && typeof resp.body.getReader === "function") {
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        void reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
    return new TextDecoder().decode(
      Buffer.concat(chunks.map((c) => Buffer.from(c))),
    );
  }
  const text = await resp.text();
  return text.length > limit ? undefined : text;
}

// Asks the enforcer once whether it records client_request_error, and caches the answer. A
// missing key, any error or a non-2xx means unsupported; the flag is then not sent, because an
// enforcer that ignores it would log an ALLOW for a call that enforcing would have blocked.
// The capability requests are unauthenticated, so no credential is sent, a redirect is an error, the body
// read is capped, and concurrent callers share one probe.
function enforcerRecordsClientRequestError(config: {
  apiUrl: string;
  apiKey?: string;
}): Promise<boolean> {
  const base = config.apiUrl.replace(/\/$/, "");
  const cached = capabilityCache.get(base);
  if (cached !== undefined && Date.now() < cached.until) {
    return Promise.resolve(cached.supported);
  }
  const running = capabilityInFlight.get(base);
  if (running !== undefined) return running;
  const probe = probeCapability(base).finally(() => {
    capabilityInFlight.delete(base);
  });
  capabilityInFlight.set(base, probe);
  return probe;
}

// One GET of a capability document. supported is true only for a clean 2xx answer that says
// capabilities.client_request_error === true; errored marks an error, a non-2xx, an oversized
// body or a body that is not JSON, which is not an answer about the enforcer.
async function readCapability(
  url: string,
): Promise<{ supported: boolean; errored: boolean }> {
  try {
    const resp = await fetch(url, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(FLAGGED_TIMEOUT_MS),
    });
    if (!resp.ok) return { supported: false, errored: true };
    const text = await readBounded(resp, HEALTH_BODY_LIMIT);
    if (text === undefined) return { supported: false, errored: true };
    const body = JSON.parse(text) as {
      capabilities?: { client_request_error?: unknown };
    } | null;
    return {
      supported: body?.capabilities?.client_request_error === true,
      errored: false,
    };
  } catch {
    return { supported: false, errored: true };
  }
}

// /v1/capabilities is read first: on the hosted API only /v1/* reaches the enforcer. Anything
// but a supported answer falls back to /health, which an older or customer-hosted enforcer
// still answers; the result cached is the final outcome (the /health one after a fallback).
async function probeCapability(base: string): Promise<boolean> {
  let { supported, errored } = await readCapability(`${base}/v1/capabilities`);
  if (!supported) {
    ({ supported, errored } = await readCapability(`${base}/health`));
  }
  capabilityCache.set(base, {
    supported,
    until: Date.now() + (errored ? CAPABILITY_ERROR_TTL_MS : CAPABILITY_TTL_MS),
  });
  if (!supported && !unsupportedLogged.has(base)) {
    unsupportedLogged.add(base);
    console.warn(
      "thoth: the enforcer does not report client_request_error support; observe mode will not record calls whose request cannot be built",
    );
  }
  return supported;
}

/**
 * In observe mode, tells the enforcer that a call's request could not be built, so the observe
 * summary counts it as a would-have-blocked. The request carries the class only: no arguments,
 * no scan findings, no error text. The reply is ignored and every failure is swallowed; the SDK
 * blocks the call either way. Other mode labels send nothing.
 */
export async function reportClientRequestError(
  config: EnforceConfig,
  toolName: string,
  sessionId: string,
  sessionToolCalls: string[],
  error: ClientRequestError,
  enforcementTraceId?: string,
  actionAttestationId?: string,
): Promise<void> {
  if (config.enforcement !== EnforcementMode.OBSERVE) return;
  try {
    const metadata =
      config.policyContext !== undefined
        ? { policy_context: config.policyContext }
        : undefined;
    const traceId = enforcementTraceId ?? config.enforcementTraceId;
    const attestationId =
      actionAttestationId ?? config.actionAttestationId ?? crypto.randomUUID();
    const handling = dataHandlingFor(config);
    const promptRef = currentPromptRef();
    const full: Record<string, unknown> = {
      agent_id: config.agentId,
      tenant_id: config.tenantId,
      user_id: config.userId,
      tool_name: toolName,
      session_id: sessionId,
      session_tool_calls: sessionToolCalls,
      approved_scope: config.approvedScope,
      enforcement_mode: config.enforcement,
      environment: config.environment,
      identity_binding:
        handling === undefined
          ? defaultIdentityBinding(config)
          : identifiersOnlyBinding(config),
      client_request_error: error,
      ...(promptRef !== undefined && { prompt_ref: promptRef }),
      ...(traceId !== undefined && { enforcement_trace_id: traceId }),
      action_attestation_id: attestationId,
      ...(config.dataClassification !== undefined && {
        data_classification: config.dataClassification,
      }),
      ...(metadata !== undefined && { metadata }),
      ...(config.sessionIntent !== undefined && {
        session_intent: config.sessionIntent,
      }),
      ...(config.purpose !== undefined && { purpose: config.purpose }),
      ...(config.taskContext !== undefined && {
        task_context: config.taskContext,
      }),
    };
    // Free-text context can carry what the workspace's data handling is set to withhold, and
    // this request does not go through that transform. When data handling is configured, only
    // the allowlisted identifier fields are sent, so a field added later is not sent by default.
    const body =
      handling === undefined
        ? full
        : Object.fromEntries(
            Object.entries(full).filter(([key]) =>
              FLAGGED_IDENTIFIER_FIELDS.has(key),
            ),
          );
    const requestBody = JSON.stringify(body);
    // The culprit may be outside the arguments (a huge task context, say): a request that is
    // still too large without them is not sent, as before.
    if (new TextEncoder().encode(requestBody).length > MAX_REQUEST_BYTES) {
      return;
    }
    if (!(await enforcerRecordsClientRequestError(config))) return;
    await fetch(`${config.apiUrl.replace(/\/$/, "")}/v1/enforce`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders(config) },
      body: requestBody,
      signal: AbortSignal.timeout(FLAGGED_TIMEOUT_MS),
    });
  } catch {
    if (!flaggedFailureLogged) {
      flaggedFailureLogged = true;
      console.warn(
        "thoth: observe mode could not record a call whose request cannot be built (tool=%s)",
        toolName,
      );
    }
  }
}

export async function checkEnforce(
  config: EnforceConfig,
  toolName: string,
  sessionId: string,
  sessionToolCalls: string[],
  toolArgs?: Record<string, unknown>,
  enforcementTraceId?: string,
  actionAttestationId?: string,
): Promise<EnforcementDecision> {
  if (hasNonFiniteNumber(toolArgs)) {
    console.error(
      "thoth: tool arguments hold a non-finite number, blocked locally (tool=%s)",
      toolName,
    );
    await reportClientRequestError(
      config,
      toolName,
      sessionId,
      sessionToolCalls,
      "non_finite_number",
      enforcementTraceId,
      actionAttestationId,
    );
    return REQUEST_NOT_BUILT;
  }
  const managedApiUrl = config.apiUrl.replace(/\/$/, "");
  const resolvedActionAttestationId =
    actionAttestationId ?? config.actionAttestationId;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers["Authorization"] = `Bearer ${config.apiKey}`;
    headers["X-Api-Key"] = config.apiKey;
  }
  const metadata =
    config.policyContext !== undefined
      ? { policy_context: config.policyContext }
      : undefined;
  const promptRef = currentPromptRef();
  // Built outside the try below: an invalid data-handling setting must throw,
  // never fall back to sending values unprotected.
  const enforcePayload = withDataHandling(
    config,
    {
      agent_id: config.agentId,
      tenant_id: config.tenantId,
      user_id: config.userId,
      tool_name: toolName,
      session_id: sessionId,
      session_tool_calls: sessionToolCalls,
      approved_scope: config.approvedScope,
      enforcement_mode: config.enforcement,
      environment: config.environment,
      identity_binding: defaultIdentityBinding(config),
      ...(promptRef !== undefined && { prompt_ref: promptRef }),
      ...(toolArgs !== undefined && { tool_args: toolArgs }),
      ...(metadata !== undefined && { metadata }),
      ...(enforcementTraceId !== undefined && {
        enforcement_trace_id: enforcementTraceId,
      }),
      ...(resolvedActionAttestationId !== undefined && {
        action_attestation_id: resolvedActionAttestationId,
      }),
      ...(config.sessionIntent !== undefined && {
        session_intent: config.sessionIntent,
      }),
      ...(config.purpose !== undefined && { purpose: config.purpose }),
      ...(config.dataClassification !== undefined && {
        data_classification: config.dataClassification,
      }),
      ...(config.taskContext !== undefined && {
        task_context: config.taskContext,
      }),
    },
    toolName,
    toolArgs,
    metadata,
  );
  const requestBody = JSON.stringify(enforcePayload);
  if (new TextEncoder().encode(requestBody).length > MAX_REQUEST_BYTES) {
    console.error(
      "thoth: request larger than the enforcer limit, blocked locally (tool=%s)",
      toolName,
    );
    await reportClientRequestError(
      config,
      toolName,
      sessionId,
      sessionToolCalls,
      "too_large",
      enforcementTraceId,
      actionAttestationId,
    );
    return REQUEST_TOO_LARGE;
  }
  try {
    const resp = await fetch(`${managedApiUrl}/v1/enforce`, {
      method: "POST",
      headers,
      body: requestBody,
      signal: AbortSignal.timeout(5000),
    });
    if (!resp.ok) {
      const billing = await billingDecision(resp);
      if (billing !== undefined) return billing;
      if (resp.status === 429) {
        console.error(
          "thoth: enforcer rate limited the request, BLOCK (status=%s tool=%s)",
          resp.status,
          toolName,
        );
        return RATE_LIMITED;
      }
      if (config.failOpen && isOutageStatus(resp.status)) {
        console.warn(
          "thoth: enforcer returned status=%s, fail-open fallback to ALLOW (tool=%s)",
          resp.status,
          toolName,
        );
        return {
          decision: DecisionType.ALLOW,
          reason: `enforcer unavailable (status=${resp.status}, fail-open)`,
        };
      }
      console.error(
        "thoth: enforcer returned non-2xx, fail-closed fallback to BLOCK (status=%s tool=%s)",
        resp.status,
        toolName,
      );
      return {
        decision: DecisionType.BLOCK,
        reason: isOutageStatus(resp.status)
          ? `enforcer unavailable (status=${resp.status})`
          : `enforcer rejected request (status=${resp.status})`,
      };
    }
    let payload: unknown;
    try {
      payload = await resp.json();
    } catch (err) {
      // Only a body that is not JSON is a bad reply. A body read that fails or
      // times out is a transport failure and takes the fail-open path below.
      if (!(err instanceof SyntaxError)) throw err;
      console.error(
        "thoth: enforcer response not understood, BLOCK (status=%s tool=%s error=%s)",
        resp.status,
        toolName,
        err.name,
      );
      return NOT_UNDERSTOOD;
    }
    const decision = toEnforcementDecision(payload);
    if (decision === NOT_UNDERSTOOD) {
      console.error(
        "thoth: enforcer response not understood, BLOCK (status=%s tool=%s)",
        resp.status,
        toolName,
      );
    }
    return decision;
  } catch {
    if (config.failOpen) {
      console.warn(
        "thoth: enforcer unreachable, fail-open fallback to ALLOW (tool=%s)",
        toolName,
      );
      return FAIL_OPEN_FALLBACK;
    }
    console.error(
      "thoth: enforcer unreachable, fail-closed fallback to BLOCK (tool=%s)",
      toolName,
    );
    return FALLBACK; // non-fatal
  }
}

export async function requestHumanExplanation(
  config: EnforceConfig,
  decision: EnforcementDecision,
  toolName: string,
  sessionId: string,
  sessionToolCalls: string[],
  toolArgs?: Record<string, unknown>,
  actionAttestationId?: string,
): Promise<HumanExplanation | undefined> {
  if (
    decision.decision !== DecisionType.BLOCK &&
    decision.decision !== DecisionType.STEP_UP
  ) {
    return undefined;
  }

  const managedApiUrl = config.apiUrl.replace(/\/$/, "");
  const resolvedActionAttestationId =
    actionAttestationId ?? config.actionAttestationId;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config.apiKey) {
    headers["Authorization"] = `Bearer ${config.apiKey}`;
    headers["X-Api-Key"] = config.apiKey;
  }

  const explainPayload = withDataHandling(
    config,
    {
      agent_id: config.agentId,
      tenant_id: config.tenantId,
      user_id: config.userId,
      tool_name: toolName,
      session_id: sessionId,
      session_tool_calls: sessionToolCalls,
      approved_scope: config.approvedScope,
      ...(toolArgs !== undefined && { tool_args: toolArgs }),
      ...(resolvedActionAttestationId !== undefined && {
        action_attestation_id: resolvedActionAttestationId,
      }),
      decision: decision.decision,
      decision_reason_code: decision.decisionReasonCode,
      action_classification: decision.actionClassification,
      violation_id: decision.violationId,
      risk_score: decision.riskScore,
      regulatory_regimes: decision.regulatoryRegimes ?? [],
      matched_rule_ids: decision.matchedRuleIds ?? [],
      matched_control_ids: decision.matchedControlIds ?? [],
      policy_references: decision.policyReferences ?? [],
      step_up_timeout_seconds: decision.stepUpTimeoutSeconds,
    },
    toolName,
    toolArgs,
    undefined,
  );

  try {
    const resp = await fetch(`${managedApiUrl}/v1/explain`, {
      method: "POST",
      headers,
      body: JSON.stringify(explainPayload),
      signal: AbortSignal.timeout(3000),
    });
    if (!resp.ok) {
      return undefined;
    }
    return (await resp.json()) as HumanExplanation;
  } catch {
    return undefined;
  }
}

function parseDecision(value: unknown): DecisionType | null {
  if (typeof value !== "string") return null;
  const key = value.trim().toUpperCase();
  if (key === DecisionType.ALLOW) return DecisionType.ALLOW;
  if (key === DecisionType.BLOCK || key === "DENY") return DecisionType.BLOCK;
  if (
    key === DecisionType.STEP_UP ||
    key === "CHALLENGE" ||
    key === "ESCALATE" ||
    key === "REVIEW"
  ) {
    return DecisionType.STEP_UP;
  }
  if (
    key === DecisionType.MODIFY ||
    key === "MODIFIED" ||
    key === "TRANSFORM"
  ) {
    return DecisionType.MODIFY;
  }
  if (key === DecisionType.DEFER || key === "DEFERRED" || key === "HOLD") {
    return DecisionType.DEFER;
  }
  return null;
}

function readRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function readText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function readRecordOrUndefined(
  value: unknown,
): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const normalized = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return normalized.length > 0 ? normalized : [];
}

function toEnforcementDecision(payload: unknown): EnforcementDecision {
  if (
    payload === null ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    return NOT_UNDERSTOOD;
  }
  const record = readRecord(payload);
  // Known fields are read strictly: a present field of the wrong type is a contract
  // mismatch and the reply is not understood. null counts as absent. Unknown fields
  // are ignored, so a newer enforcer that adds fields is never blocked.
  let malformed = false;
  const bad = (): undefined => {
    malformed = true;
    return undefined;
  };
  const readText = (v: unknown): string | undefined =>
    v === undefined || v === null
      ? undefined
      : typeof v === "string"
        ? v
        : bad();
  const readNumber = (v: unknown): number | undefined =>
    v === undefined || v === null
      ? undefined
      : typeof v === "number" && Number.isFinite(v)
        ? v
        : bad();
  const readStringArray = (v: unknown): string[] | undefined => {
    if (v === undefined || v === null) return undefined;
    if (!Array.isArray(v) || v.some((item) => typeof item !== "string")) {
      return bad();
    }
    const out = (v as string[])
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
    return out;
  };
  const readObject = (v: unknown): Record<string, unknown> | undefined =>
    v === undefined || v === null
      ? undefined
      : typeof v === "object" && !Array.isArray(v)
        ? (v as Record<string, unknown>)
        : bad();
  const readObjectArray = (
    v: unknown,
  ): Record<string, unknown>[] | undefined => {
    if (v === undefined || v === null) return undefined;
    if (
      !Array.isArray(v) ||
      v.some((x) => x === null || typeof x !== "object" || Array.isArray(x))
    ) {
      return bad();
    }
    return v as Record<string, unknown>[];
  };
  let decision = parseDecision(
    record.authorization_decision ??
      record.authorizationDecision ??
      record.decision,
  );
  if (!decision) return NOT_UNDERSTOOD;
  // A deferred action is held for review: the enforcer sends decision STEP_UP
  // with a hold token while authorization_decision stays DEFER. Wait on the
  // hold, as the Python and Go SDKs do, instead of failing as an unanswered
  // deferral.
  if (
    decision === DecisionType.DEFER &&
    parseDecision(record.decision) === DecisionType.STEP_UP &&
    readText(record.hold_token ?? record.holdToken)
  ) {
    decision = DecisionType.STEP_UP;
  }
  const readFeatures = (v: unknown): Record<string, number> | undefined => {
    const obj = readObject(v);
    if (obj === undefined) return undefined;
    if (Object.values(obj).some((x) => typeof x !== "number")) return bad();
    return obj as Record<string, number>;
  };
  const result: EnforcementDecision = {
    decision,
    authorizationDecision: readText(
      record.authorization_decision ?? record.authorizationDecision,
    ),
    decisionReasonCode: readText(
      record.decision_reason_code ?? record.decisionReasonCode,
    ),
    actionClassification: readText(
      record.action_classification ?? record.actionClassification,
    ),
    reason:
      readText(record.reason) ??
      readText(record.defer_reason ?? record.deferReason) ??
      readText(record.modification_reason ?? record.modificationReason),
    violationId: readText(record.violation_id ?? record.violationId),
    holdToken: readText(record.hold_token ?? record.holdToken),
    riskScore: readNumber(record.risk_score ?? record.riskScore),
    latencyMs: readNumber(record.latency_ms ?? record.latencyMs),
    packId: readText(record.pack_id ?? record.packId),
    packVersion: readText(record.pack_version ?? record.packVersion),
    ruleVersion: readNumber(record.rule_version ?? record.ruleVersion),
    regulatoryRegimes: readStringArray(
      record.regulatory_regimes ?? record.regulatoryRegimes,
    ),
    matchedRuleIds: readStringArray(
      record.matched_rule_ids ?? record.matchedRuleIds,
    ),
    matchedControlIds: readStringArray(
      record.matched_control_ids ?? record.matchedControlIds,
    ),
    policyReferences: readStringArray(
      record.policy_references ?? record.policyReferences,
    ),
    modelSignals: readStringArray(record.model_signals ?? record.modelSignals),
    receipt: readObject(record.receipt),
    terminalReceipt: readObject(
      record.terminal_receipt ?? record.terminalReceipt,
    ),
    profileId: readText(record.profile_id ?? record.profileId),
    profileVersion: readText(record.profile_version ?? record.profileVersion),
    tenantDeclarationsStatus: readText(
      record.tenant_declarations_status ?? record.tenantDeclarationsStatus,
    ),
    riskClassification: readObject(
      record.risk_classification ?? record.riskClassification,
    ),
    modifiedToolArgs: readObject(
      record.modified_tool_args ?? record.modifiedToolArgs,
    ),
    modificationReason: readText(
      record.modification_reason ?? record.modificationReason,
    ),
    deferReason: readText(record.defer_reason ?? record.deferReason),
    deferTimeoutSeconds: readNumber(
      record.defer_timeout_seconds ?? record.deferTimeoutSeconds,
    ),
    stepUpTimeoutSeconds: readNumber(
      record.step_up_timeout_seconds ?? record.stepUpTimeoutSeconds,
    ),
    decisionEnvelopeVersion: readText(
      record.decision_envelope_version ?? record.decisionEnvelopeVersion,
    ),
    enforcementTraceId: readText(
      record.enforcement_trace_id ?? record.enforcementTraceId,
    ),
    actionAttestationId: readText(
      record.action_attestation_id ?? record.actionAttestationId,
    ),
    fastmlFeatures: readFeatures(
      record.fastml_features ?? record.fastmlFeatures,
    ),
    scoreComponents: readObject(
      record.score_components ?? record.scoreComponents,
    ),
    topContributors: readObjectArray(
      record.top_contributors ?? record.topContributors,
    ),
    decisionEvidence: readObject(
      record.decision_evidence ?? record.decisionEvidence,
    ),
  };
  return malformed ? NOT_UNDERSTOOD : result;
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function awaitStepUpDecision(
  config: EnforceConfig,
  holdToken: string,
): Promise<EnforcementDecision> {
  const managedApiUrl = config.apiUrl.replace(/\/$/, "");
  const headers: Record<string, string> = {};
  if (config.apiKey) {
    headers["Authorization"] = `Bearer ${config.apiKey}`;
    headers["X-Api-Key"] = config.apiKey;
  }
  const deadline = Date.now() + config.stepUpTimeoutMinutes * 60 * 1000;
  let approvalNoticeShown = false;

  while (Date.now() < deadline) {
    try {
      const resp = await fetch(
        `${managedApiUrl}/v1/enforce/hold/${encodeURIComponent(holdToken)}`,
        {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(6000),
        },
      );
      if (!resp.ok) {
        await sleep(config.stepUpPollIntervalMs);
        continue;
      }

      const payload = readRecord(await resp.json());
      const resolved = payload.resolved === true;
      const resolution = parseDecision(payload.resolution);
      if (resolved && resolution) {
        const terminalReceipt = readRecordOrUndefined(payload.terminal_receipt);
        const receipt =
          readRecordOrUndefined(payload.initial_receipt) &&
          Object.keys(payload.initial_receipt as object).length > 0
            ? (payload.initial_receipt as Record<string, unknown>)
            : undefined;
        return {
          decision: resolution,
          reason: readText(payload.reason),
          violationId: readText(payload.violation_id ?? payload.violationId),
          receipt,
          terminalReceipt:
            terminalReceipt && Object.keys(terminalReceipt).length > 0
              ? terminalReceipt
              : undefined,
        };
      }

      if (payload.resolved === false) {
        const approvalUrl = readText(payload.approval_url);
        if (approvalUrl && !approvalNoticeShown) {
          approvalNoticeShown = true;
          const tool = readText(payload.tool_name) ?? "this action";
          console.warn(
            `thoth: ${tool} is waiting for approval. Approve or deny it at ${approvalUrl}`,
          );
        }
        await sleep(config.stepUpPollIntervalMs);
        continue;
      }

      const directDecision = toEnforcementDecision(payload);
      if (directDecision.decision !== DecisionType.STEP_UP) {
        return directDecision;
      }
    } catch {
      console.error("thoth: step-up poll failure");
    }

    await sleep(config.stepUpPollIntervalMs);
  }

  return STEP_UP_TIMEOUT;
}
