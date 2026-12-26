export { instrument } from "./instrumentor.js";
export { init, actingFor, shutdown } from "./auto.js";
export type { InitOptions } from "./auto.js";
export { withPromptRef } from "./prompt-ref.js";
export { ThothClient } from "./client.js";
export { ThothPolicyViolation } from "./models.js";
export type {
  BehavioralEvent,
  ThothConfig,
  EnforcementDecision,
  HumanExplanation,
  ThothConfig as InstrumentOptions,
} from "./models.js";
export {
  EnforcementMode,
  DecisionType,
  SourceType,
  EventType,
} from "./models.js";

export { emitBehavioralEvent } from "./emitter.js";
export type { DeliveryOptions, DeliveryStatus } from "./emitter.js";

// Framework integrations — also available as sub-path imports:
//   import { wrapAnthropicTools } from "@atensec/thoth/anthropic"
//   import { wrapOpenAITools }    from "@atensec/thoth/openai"
export { wrapAnthropicTools } from "./integrations/anthropic.js";
export type { AnthropicToolFn } from "./integrations/anthropic.js";
export { wrapOpenAITools } from "./integrations/openai.js";
export type { OpenAIToolFn } from "./integrations/openai.js";
export { governAiSdkTools } from "./integrations/ai-sdk.js";
export type { AiSdkTool } from "./integrations/ai-sdk.js";
export { governMcpClient } from "./integrations/mcp.js";
export type { McpClientLike } from "./integrations/mcp.js";
export { governClaudeAgentOptions } from "./integrations/claude-agent-sdk.js";
export type { ClaudeAgentOptionsLike } from "./integrations/claude-agent-sdk.js";
export { governLangChainTools } from "./integrations/langchain.js";
export type { LangChainToolLike } from "./integrations/langchain.js";
export { governMastraTools } from "./integrations/mastra.js";
export type { MastraToolLike } from "./integrations/mastra.js";
export { governOpenAIAgentTools } from "./integrations/openai-agents.js";
export type { OpenAIAgentToolLike } from "./integrations/openai-agents.js";
export { governStrandsTools } from "./integrations/strands.js";
export type { StrandsToolLike } from "./integrations/strands.js";
export { governAdkTools } from "./integrations/google-adk.js";
export type { AdkToolLike } from "./integrations/google-adk.js";
export { thothGenkitMiddleware } from "./integrations/genkit.js";
export type {
  GenerateMiddlewareFactory,
  GenkitToolRequestPart,
} from "./integrations/genkit.js";
