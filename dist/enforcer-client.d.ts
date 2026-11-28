import { type DataHandlingOptions } from "./data-handling.js";
import { EnforcementDecision, HumanExplanation, ThothConfig } from "./models.js";
export declare const MAX_REQUEST_BYTES: number;
type EnforceConfig = Required<Pick<ThothConfig, "agentId" | "approvedScope" | "tenantId" | "userId" | "enforcement" | "apiKey" | "apiUrl" | "stepUpTimeoutMinutes" | "stepUpPollIntervalMs" | "environment" | "failOpen">> & Pick<ThothConfig, "sessionIntent" | "policyContext" | "enforcementTraceId" | "actionAttestationId" | "purpose" | "dataClassification" | "taskContext"> & Pick<ThothConfig, "identityBinding"> & DataHandlingOptions;
/**
 * True when NaN, Infinity or -Infinity appears anywhere in the tree, or when the tree is
 * too large to check (a limit that stops looking must block, never skip). Iterative and
 * cycle-safe, so depth does not matter.
 */
export declare function hasNonFiniteNumber(root: unknown, limit?: number): boolean;
/**
 * Why a request could not be built. A closed set: the enforcer answers 422 to anything else,
 * so a class is never made up from an error message (which can quote a value).
 */
export type ClientRequestError = "non_finite_number" | "unserialisable_value" | "too_deep" | "invalid_date" | "too_large";
/** Forgets the cached capability answer and the once-only logs (for tests). */
export declare function resetClientRequestErrorCapability(): void;
export declare const FLAGGED_IDENTIFIER_FIELDS: ReadonlySet<string>;
/**
 * In observe mode, tells the enforcer that a call's request could not be built, so the observe
 * summary counts it as a would-have-blocked. The request carries the class only: no arguments,
 * no scan findings, no error text. The reply is ignored and every failure is swallowed, so the
 * tool always runs. Enforce mode sends nothing: the SDK blocks the call itself.
 */
export declare function reportClientRequestError(config: EnforceConfig, toolName: string, sessionId: string, sessionToolCalls: string[], error: ClientRequestError, enforcementTraceId?: string, actionAttestationId?: string): Promise<void>;
export declare function checkEnforce(config: EnforceConfig, toolName: string, sessionId: string, sessionToolCalls: string[], toolArgs?: Record<string, unknown>, enforcementTraceId?: string, actionAttestationId?: string): Promise<EnforcementDecision>;
export declare function requestHumanExplanation(config: EnforceConfig, decision: EnforcementDecision, toolName: string, sessionId: string, sessionToolCalls: string[], toolArgs?: Record<string, unknown>, actionAttestationId?: string): Promise<HumanExplanation | undefined>;
export declare function awaitStepUpDecision(config: EnforceConfig, holdToken: string): Promise<EnforcementDecision>;
export {};
//# sourceMappingURL=enforcer-client.d.ts.map