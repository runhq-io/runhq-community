/**
 * @runhq/server-runtime
 *
 * Runtime package for agent tool execution in RunHQ server.
 * Contains tool definitions, executor interface, and agent loop.
 */

// Tool definitions
export { AGENT_TOOLS, SUPPORT_TOOLS, PROPOSE_TICKET_CARD, PROPOSE_TICKET_RESULT, getTool, TOOL_CATEGORIES, getToolCategory, filterToolsByCategories } from './tools.js';
export type { Tool } from './tools.js';

// Tool executor interface and types
export type {
  ToolExecutor,
  ToolExecutorDeps,
  ToolResult,
} from './ToolExecutor.js';

// Agent loop
export { ToolAgentLoop, CreditLimitError } from './ToolAgentLoop.js';
export type {
  Message,
  ContentBlock,
  ToolCall,
  ClaudeResponse,
  ClaudeService,
  ClaudeCallContext,
  AgentConfig,
  AgentLoopEvents,
  CreditLimitCode,
  CreditLimitDetails,
} from './ToolAgentLoop.js';

// Prompt system
export {
  loadPrompt,
  getDefaultSystemPrompt,
  composeWithCustomBase,
  composeSystemPrompt,
  getCriticalRules,
  getPlatformInstructions,
  getTerminalEfficiencyInstructions,
  getFinishProtocolInstructions,
  getWorkflowAuthoringInstructions,
} from './PromptLoader.js';

// Runnable Tools
export {
  createRunnableTool,
  createRunnableTools,
  formatToolResult,
} from './RunnableTools.js';
export type {
  RunnableTool,
  ToolResultContentBlock,
  ToolRunContext,
} from './RunnableTools.js';

// Tool Runner
export { ToolRunner } from './ToolRunner.js';
export type {
  ClaudeApiClient,
  ToolRunnerConfig,
  ToolRunnerEvents,
  ToolRunnerResult,
  PauseReason,
} from './ToolRunner.js';
