export enum EnforcementMode {
  OBSERVE = "observe",
  STEP_UP = "step_up",
  BLOCK = "block",
  PROGRESSIVE = "progressive",
}

export enum SourceType {
  AGENT_TOOL_CALL = "agent_tool_call",
  AGENT_LLM_INVOCATION = "agent_llm_invocation",
}

export enum EventType {
  TOOL_CALL_PRE = "TOOL_CALL_PRE",
  TOOL_CALL_POST = "TOOL_CALL_POST",
  TOOL_CALL_BLOCK = "TOOL_CALL_BLOCK",
  LLM_INVOCATION = "LLM_INVOCATION",
}

export enum DecisionType {
  ALLOW = "ALLOW",
  BLOCK = "BLOCK",
  STEP_UP = "STEP_UP",
  MODIFY = "MODIFY",
  DEFER = "DEFER",
}

export interface BehavioralEvent {
  eventId: string;
  tenantId: string;
  agentId?: string;
  sessionId: string;
  purpose?: string;
  dataClassification?: string;
  taskContext?: Record<string, unknown>;
  initiatedBy?: string;
  taskId?: string;
  delegationChain?: string[];
  toolName?: string;
  violationId?: string;
  userId: string;
  sourceType: SourceType;
  eventType: EventType;
  content: string;
  metadata?: Record<string, unknown>;
  approvedScope: string[];
  enforcementMode: EnforcementMode;
  sessionToolCalls: string[];
  occurredAt: Date;
}

export interface ThothConfig {
  agentId: string;
  approvedScope: string[];
  tenantId: string;
  userId?: string;
  /**
   * Kept for compatibility; only labels the request. Whether the agent observes
   * or enforces is set in Thoth for the agent, and the SDK applies Thoth's
   * decision. A value other than BLOCK logs one warning.
   */
  enforcement?: EnforcementMode;
  apiKey?: string;
  /**
   * Tenant API base URL used for both behavioral event ingestion and policy checks.
   * Falls back to THOTH_API_URL, then to https://api.atensecurity.com, the API
   * for trial and self-serve workspaces. Enterprise workspaces set their own
   * host, for example https://enforce.<tenant>.<apex-domain>.
   */
  apiUrl?: string;
  stepUpTimeoutMinutes?: number;
  stepUpPollIntervalMs?: number;
  /**
   * Declares the purpose of this session for HIPAA minimum-necessary enforcement.
   * When the active compliance pack defines session_scopes, tools outside the
   * declared intent scope are step-up-challenged even if they appear in approvedScope.
   * Example: "phi_eligibility_check"
   */
  sessionIntent?: string;
  /**
   * Optional tenant-defined policy context sent to the enforcer as
   * metadata.policy_context for tenant/role-aware pre-filters.
   */
  policyContext?: Record<string, unknown>;
  /**
   * Optional identity binding context for execution-time actor verification.
   * When omitted, the SDK sends a default binding with agent_id, tenant_id,
   * and user_id (when available).
   */
  identityBinding?: Record<string, unknown>;
  /**
   * Optional correlation identifier propagated through enforcer -> fastml -> deepllm.
   * Defaults to the instrumented session UUID when omitted.
   */
  enforcementTraceId?: string;
  /**
   * Optional per-action attestation identifier for independent action
   * attestation workflows. Defaults to a generated UUID per tool call.
   */
  actionAttestationId?: string;
  /**
   * Optional purpose context for purpose/sensitivity governance.
   */
  purpose?: string;
  /**
   * Optional data sensitivity label for purpose/sensitivity governance.
   */
  dataClassification?: string;
  /**
   * Optional task/delegation context (initiatedBy, taskId, chain).
   */
  taskContext?: Record<string, unknown>;
  /**
   * Environment tag used for env-scoped policy resolution ("dev", "prod", ...).
   * Defaults to "prod".
   */
  environment?: string;
  /**
   * When true, transport/availability failures from the enforcer (network
   * errors, timeouts, 5xx) return ALLOW so workloads continue. Rate limiting
   * (429) and auth failures always block. Set in code only: the
   * THOTH_FAIL_OPEN variable is not read. Defaults to false.
   */
  failOpen?: boolean;
  /**
   * Opt-in: withhold tool-argument values from Thoth at the source. `hash`
   * replaces every leaf with a keyed hash, `redact` with "<redacted>" (keys
   * kept), `drop` sends no arguments. Falls back to
   * THOTH_DATA_HANDLING_TOOL_ARGUMENTS. An invalid value throws when the
   * client is built. Unset sends arguments as before.
   */
  dataHandlingToolArguments?: "hash" | "redact" | "drop";
  /**
   * Opt-in: `hash` or `drop` prompt-bearing text in the context objects you
   * pass. Falls back to THOTH_DATA_HANDLING_PROMPTS.
   */
  dataHandlingPrompts?: "hash" | "drop";
  /**
   * Client-held salt for `hash`; never sent to Thoth. Falls back to
   * THOTH_DATA_HANDLING_SALT, else a random per-process salt.
   */
  dataHandlingSalt?: string;
  /**
   * With tool arguments withheld, scan the raw arguments in this process and
   * send what was found (counts, categories, hostnames, recipient domains) as
   * `client_findings`. On by default whenever arguments are withheld; false or
   * THOTH_DATA_HANDLING_LOCAL_SCAN=off sends no findings.
   */
  dataHandlingLocalScan?: boolean;
}

export interface EnforcementDecision {
  decision: DecisionType;
  authorizationDecision?: string;
  decisionReasonCode?: string;
  actionClassification?: string;
  reason?: string;
  violationId?: string;
  holdToken?: string;
  riskScore?: number;
  latencyMs?: number;
  packId?: string;
  packVersion?: string;
  ruleVersion?: number;
  regulatoryRegimes?: string[];
  matchedRuleIds?: string[];
  matchedControlIds?: string[];
  policyReferences?: string[];
  modelSignals?: string[];
  receipt?: Record<string, unknown>;
  /** Signed receipt written when a held action is approved or denied. */
  terminalReceipt?: Record<string, unknown>;
  profileId?: string;
  profileVersion?: string;
  tenantDeclarationsStatus?: string;
  riskClassification?: Record<string, unknown>;
  modifiedToolArgs?: Record<string, unknown>;
  modificationReason?: string;
  deferReason?: string;
  deferTimeoutSeconds?: number;
  stepUpTimeoutSeconds?: number;
  decisionEnvelopeVersion?: string;
  enforcementTraceId?: string;
  actionAttestationId?: string;
  fastmlFeatures?: Record<string, number>;
  scoreComponents?: Record<string, unknown>;
  topContributors?: Record<string, unknown>[];
  decisionEvidence?: Record<string, unknown>;
  explanation?: HumanExplanation;
}

export interface HumanExplanation {
  violation_id: string;
  tenant_id?: string;
  session_id?: string;
  agent_id?: string;
  user_id?: string;
  tool_name?: string;
  what_happened: string;
  why_it_was_blocked: string;
  what_to_do_next: string;
  business_impact: string;
  request_url?: string;
  timestamp?: string;
  severity: string;
  regulatory_context?: string;
  decision_reason_code?: string;
  action_classification?: string;
  risk_score?: number;
}

export class ThothPolicyViolation extends Error {
  public readonly decisionReasonCode?: string;
  public readonly actionClassification?: string;
  public readonly authorizationDecision?: string;
  public readonly deferTimeoutSeconds?: number;
  public readonly stepUpTimeoutSeconds?: number;
  public readonly riskScore?: number;
  public readonly latencyMs?: number;
  public readonly packId?: string;
  public readonly packVersion?: string;
  public readonly ruleVersion?: number;
  public readonly regulatoryRegimes?: string[];
  public readonly matchedRuleIds?: string[];
  public readonly matchedControlIds?: string[];
  public readonly policyReferences?: string[];
  public readonly modelSignals?: string[];
  public readonly receipt?: Record<string, unknown>;

  public readonly decisionEnvelopeVersion?: string;
  public readonly enforcementTraceId?: string;
  public readonly actionAttestationId?: string;
  public readonly fastmlFeatures?: Record<string, number>;
  public readonly scoreComponents?: Record<string, unknown>;
  public readonly topContributors?: Record<string, unknown>[];
  public readonly decisionEvidence?: Record<string, unknown>;
  public readonly explanation?: HumanExplanation;

  constructor(
    public readonly toolName: string,
    public readonly reason: string,
    public readonly violationId?: string,
    options: {
      decisionReasonCode?: string;
      actionClassification?: string;
      authorizationDecision?: string;
      deferTimeoutSeconds?: number;
      stepUpTimeoutSeconds?: number;
      riskScore?: number;
      latencyMs?: number;
      packId?: string;
      packVersion?: string;
      ruleVersion?: number;
      regulatoryRegimes?: string[];
      matchedRuleIds?: string[];
      matchedControlIds?: string[];
      policyReferences?: string[];
      modelSignals?: string[];
      receipt?: Record<string, unknown>;
      decisionEnvelopeVersion?: string;
      enforcementTraceId?: string;
      actionAttestationId?: string;
      fastmlFeatures?: Record<string, number>;
      scoreComponents?: Record<string, unknown>;
      topContributors?: Record<string, unknown>[];
      decisionEvidence?: Record<string, unknown>;
      explanation?: HumanExplanation;
    } = {},
  ) {
    super(`Thoth blocked tool '${toolName}': ${reason}`);
    this.name = "ThothPolicyViolation";
    this.decisionReasonCode = options.decisionReasonCode;
    this.actionClassification = options.actionClassification;
    this.authorizationDecision = options.authorizationDecision;
    this.deferTimeoutSeconds = options.deferTimeoutSeconds;
    this.stepUpTimeoutSeconds = options.stepUpTimeoutSeconds;
    this.riskScore = options.riskScore;
    this.latencyMs = options.latencyMs;
    this.packId = options.packId;
    this.packVersion = options.packVersion;
    this.ruleVersion = options.ruleVersion;
    this.regulatoryRegimes = options.regulatoryRegimes;
    this.matchedRuleIds = options.matchedRuleIds;
    this.matchedControlIds = options.matchedControlIds;
    this.policyReferences = options.policyReferences;
    this.modelSignals = options.modelSignals;
    this.receipt = options.receipt;
    this.decisionEnvelopeVersion = options.decisionEnvelopeVersion;
    this.enforcementTraceId = options.enforcementTraceId;
    this.actionAttestationId = options.actionAttestationId;
    this.fastmlFeatures = options.fastmlFeatures;
    this.scoreComponents = options.scoreComponents;
    this.topContributors = options.topContributors;
    this.decisionEvidence = options.decisionEvidence;
    this.explanation = options.explanation;
  }
}
