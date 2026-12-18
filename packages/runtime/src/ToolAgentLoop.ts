/**
 * Tool-Based Agent Loop
 *
 * This is the core agent runtime for RunHQ server.
 * It uses Claude's tool calling to decide what actions to take.
 *
 * Loop:
 *   1. Send conversation to Claude with available tools
 *   2. If Claude calls a tool -> execute it -> add result to conversation -> repeat
 *   3. If Claude responds with text -> show to user -> wait for input
 *   4. If Claude calls task_complete -> done
 *   5. If Claude calls ask_user -> pause and wait for user input
 */

import { EventEmitter } from 'events';
import type { ToolExecutor, ToolResult } from './ToolExecutor.js';
import type { AGENT_TOOLS } from './tools.js';
import { composeWithCustomBase } from './PromptLoader.js';
import { buildToolFailureReflection } from './reflectionMessage.js';

// ============================================================================
// Parallel Tool Execution - Resource Groups
// ============================================================================

/**
 * Resource groups for parallel tool execution.
 * Tools in different groups can run in parallel.
 * Tools in the same group run sequentially to avoid conflicts.
 */
type ResourceGroup = 'terminal' | 'ssh' | 'file' | 'worker' | 'skill' | 'memory' | 'pure';

const TOOL_RESOURCE_MAP: Record<string, ResourceGroup> = {
  // Terminal tools
  terminal_run: 'terminal',
  terminal_open: 'terminal',
  terminal_write: 'terminal',
  terminal_read: 'terminal',
  terminal_key: 'terminal',
  terminal_close: 'terminal',
  terminal_list: 'terminal',

  // SSH tools - sequential for same session
  ssh_connect: 'ssh',
  ssh_run: 'ssh',
  ssh_disconnect: 'ssh',

  // File tools - can conflict on same file
  write_file: 'file',
  read_file: 'file',
  list_files: 'file',
  delete_file: 'file',
  find_files: 'file',
  search_files: 'file',
  read_project_file: 'file',
  list_project_files: 'file',
  write_project_file: 'file',
  append_to_project_file: 'file',
  find_project_files: 'file',
  search_project: 'file',

  // Worker/agent tools
  spawn_worker: 'worker',
  list_workers: 'worker',
  get_worker_status: 'worker',
  message_worker: 'worker',
  standup: 'worker',
  read_worker_files: 'worker',
  propose_workers: 'worker',

  // Skill tools
  skill_list: 'skill',
  skill_read: 'skill',
  skill_write: 'skill',
  skill_search: 'skill',

  // Memory tools
  remember: 'memory',
  forget: 'memory',

  // Project task tools (database-backed)
  task_get: 'memory',
  task_status: 'memory',
  task_comment: 'memory',
  task_list: 'memory',

  // Pure tools - no side effects, always parallelizable
  ask_user: 'pure',
  task_complete: 'pure',
  ask_choice: 'pure',
  update_config: 'pure',

  // Support (widget-chat) tools — search/assign serialize with the task
  // store; propose is a pure pause.
  search_tickets: 'memory',
  assign_ticket: 'memory',
  propose_ticket: 'pure',
};

function getToolResource(toolName: string): ResourceGroup {
  return TOOL_RESOURCE_MAP[toolName] || 'pure';
}

// ============================================================================
// Types
// ============================================================================

export interface Message {
  role: 'user' | 'assistant';
  content: string | ContentBlock[];
}

export interface ContentBlock {
  type: 'text' | 'image' | 'document' | 'tool_use' | 'tool_result' | 'server_tool_use' | 'web_search_tool_result';
  text?: string;
  /**
   * `image` / PDF `document`: base64 bytes. Plain-text `document`: the text
   * itself (`{ type: 'text', media_type: 'text/plain', data }`).
   */
  source?: { type: 'base64'; media_type: string; data: string } | { type: 'text'; media_type: 'text/plain'; data: string };
  /** `document` only: the file's name, shown to the model as the document title. */
  title?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | WebSearchResult[];
  is_error?: boolean;
  /**
   * Anthropic prompt-cache breakpoint. Placement is owned by the
   * `/api/claude/tools` proxy (applyToolPromptCaching), which also enforces
   * Anthropic's hard limit of 4 breakpoints per request. Message assemblers
   * (e.g. the widget-chat transcript rebuild) leave content blocks
   * breakpoint-free and let the proxy decide.
   */
  cache_control?: { type: 'ephemeral' };
}

export interface WebSearchResult {
  type: 'web_search_result';
  url: string;
  title: string;
  encrypted_content?: string;
  page_age?: string;
}

export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ClaudeResponse {
  content: ContentBlock[];
  stop_reason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence';
  usage?: { input_tokens: number; output_tokens: number };
  costCents?: number;
  balanceCents?: number;
}

export type CreditLimitCode =
  // The workspace OWNER's RunHQ billing state.
  | 'INSUFFICIENT_CREDITS'
  | 'PAYMENT_PAST_DUE'
  | 'NO_SUBSCRIPTION'
  // The PLATFORM's upstream AI account is out of prepaid credits — nothing
  // the owner can fix from their side; billing fields are zeroed placeholders.
  | 'PLATFORM_CREDITS_EXHAUSTED';

export interface CreditLimitDetails {
  code: CreditLimitCode;
  message: string;
  balanceCents: number;
  plan: string;
  hasPaymentMethod: boolean;
  /** ISO-8601 timestamp of when the current billing period ends */
  periodEnd: string;
  /**
   * ISO-8601: when the credit grace period ends — after it the workspace is
   * suspended, not just the agent. Null when no grace
   * clock is running.
   */
  graceEndsAt?: string | null;
  /**
   * What fixes it — the card's button: add
   * credit, update or add a card, raise the auto-refill limit, or wait for a
   * refill already being charged. Absent from APIs that predate it.
   */
  fix?: CreditFix | null;
}

/** What fixes an out-of-credit refusal. */
export type CreditFix = 'add_credit' | 'update_card' | 'add_card' | 'raise_limit' | 'wait_for_refill';

/**
 * Thrown by ClaudeService implementations when the upstream API rejects a
 * request because the user's credit balance is insufficient, their payment
 * is past due, or they have no subscription. Carries structured metadata
 * so the UI can surface balance / plan / reset date to the user.
 */
export class CreditLimitError extends Error {
  readonly code: CreditLimitCode;
  readonly balanceCents: number;
  readonly plan: string;
  readonly hasPaymentMethod: boolean;
  readonly periodEnd: string;
  readonly graceEndsAt: string | null;
  readonly fix: CreditFix | null;

  constructor(details: CreditLimitDetails) {
    super(details.message);
    this.name = 'CreditLimitError';
    this.code = details.code;
    this.balanceCents = details.balanceCents;
    this.plan = details.plan;
    this.hasPaymentMethod = details.hasPaymentMethod;
    this.periodEnd = details.periodEnd;
    this.graceEndsAt = details.graceEndsAt ?? null;
    this.fix = details.fix ?? null;
  }

  toDetails(): CreditLimitDetails {
    return {
      code: this.code,
      message: this.message,
      balanceCents: this.balanceCents,
      plan: this.plan,
      hasPaymentMethod: this.hasPaymentMethod,
      periodEnd: this.periodEnd,
      graceEndsAt: this.graceEndsAt,
      fix: this.fix,
    };
  }
}

/**
 * Optional context forwarded alongside a Claude tool call so the backend proxy
 * can attribute the resulting usage event to the task / channel / agent /
 * conversation that originated the call.
 *
 * Every field is optional — any field that is set will be emitted as a
 * corresponding HTTP header (X-Task-Id, X-Agent-Id, …) by the server's
 * ClaudeApiService implementation. The runtime itself does not interpret
 * these fields; it merely threads them from the call site to the Claude
 * service boundary.
 */
export interface ClaudeCallContext {
  taskId?: string;        taskLabel?: string;
  channelId?: string;     channelLabel?: string;
  agentId?: string;       agentLabel?: string;
  conversationId?: string;
  jobId?: string;         // job execution ID (one execution of a task — may differ from taskId)
}

export interface ClaudeService {
  callWithTools(
    params: {
      system: string;
      messages: Message[];
      tools: typeof AGENT_TOOLS;
      maxTokens?: number;
      toolChoice?: 'auto' | 'any' | { type: 'tool'; name: string };
    },
    context?: ClaudeCallContext,
  ): Promise<ClaudeResponse>;
}

export interface AgentConfig {
  agentId: string;
  /** Human-readable label for the agent (used for usage attribution headers). */
  agentLabel?: string;
  systemPrompt: string;
  maxActions?: number;
  getEnvironmentState?: () => Promise<string | null>;
  /** When true, use the system prompt as-is without injecting platform/behavioral rules */
  rawSystemPrompt?: boolean;
  /** Optional task ID this loop is running under — forwarded as context for usage attribution. */
  taskId?: string;
  /** Human-readable label for the task (e.g. title). */
  taskLabel?: string;
  /** Optional conversation ID (group chat / channel conversation). */
  conversationId?: string;
  /** Optional channel ID (group chat channel). */
  channelId?: string;
  /** Human-readable label for the channel. */
  channelLabel?: string;
  /** Optional job execution ID — one execution of a task. Distinct from taskId (stable workspace task). */
  jobId?: string;
}

export interface AgentLoopEvents {
  // Lifecycle
  'loop:start': () => void;
  'loop:stop': (reason: 'complete' | 'error' | 'user_stop' | 'max_actions') => void;

  // Claude communication
  'claude:thinking': (thinking: string, costInfo?: { costCents: number; balanceCents: number; inputTokens?: number; outputTokens?: number }) => void;
  'claude:response': (text: string, costInfo?: { costCents: number; balanceCents: number; inputTokens?: number; outputTokens?: number }) => void;
  'claude:cost': (costInfo: { costCents: number; balanceCents: number }) => void;
  'claude:tool_call': (toolCall: ToolCall) => void;
  'claude:tool_result': (toolCall: ToolCall, result: ToolResult) => void;

  // State changes
  'state:waiting_for_user': (question: string, reason?: string) => void;
  'state:waiting_for_choice': (choiceInfo: { question: string; options: string[]; context?: string; allowCustom: boolean }) => void;
  'state:waiting_for_worker_proposal': (proposalInfo: { workers: Array<{ name: string; jobTitle: string; description: string; instructions: string }>; context?: string }) => void;
  'state:waiting_for_proposal': (proposal: { toolUseId: string; title: string; description: string }) => void;
  'state:running': () => void;
  'state:complete': (summary: string) => void;
  'state:error': (error: string) => void;
  'state:usage_limit': (details: CreditLimitDetails) => void;

  // Token usage
  'tokens:updated': (stats: { estimatedTokens: number; threshold: number; percentUsed: number; percentRemaining: number; needsCompression: boolean }) => void;

  // Context management
  'context:needs_compression': (info: { errorMessage: string }) => void;
  'context:compress_proactive': (info: { percentUsed: number }) => void;
  'context:observation_masked': (info: { maskedCount: number; messageCount: number }) => void;

  // Tool execution events (for parallel execution UI)
  'tool:start': (toolCall: ToolCall) => void;
  'tool:end': (toolCall: ToolCall, result: ToolResult) => void;

  // Server-side tool events (Claude's built-in tools like web_search)
  'server_tool:used': (toolName: string, input: Record<string, unknown>, result: unknown) => void;
}

// ============================================================================
// Token Estimation Constants
// ============================================================================

const COMPRESSION_THRESHOLD_TOKENS = 80000;
const COMPRESSION_WARNING_PERCENT = 80;
const OBSERVATION_MASKING_KEEP_VERBATIM = 10;
const MESSAGE_COUNT_MASKING_INTERVAL = 15;
const OBSERVATION_MASKING_TOKEN_PERCENT = 60;

// ============================================================================
// Agent Loop
// ============================================================================

export class ToolAgentLoop extends EventEmitter {
  private messages: Message[] = [];
  private running = false;
  private paused = false;
  private actionCount = 0;
  private queuedMessages: (string | ContentBlock[])[] = [];
  private emittedThinkingTexts = new Set<string>();

  private config: AgentConfig;
  private claude: ClaudeService;
  private toolExecutor: ToolExecutor;
  private tools: typeof AGENT_TOOLS;

  private compressionThreshold: number = COMPRESSION_THRESHOLD_TOKENS;
  private composedSystemPromptLength: number = 0;
  private messageCountAtLastMasking: number = 0;
  private tokenMaskingApplied: boolean = false;
  private lastKnownInputTokens: number = 0;
  private proactiveCompressionEmitted: boolean = false;

  // Progress tracking — detects when agent is stuck in repetitive loops
  private recentToolOutputHashes: string[] = [];
  private progressCheckpointInjected = false;

  // Consecutive same-tool failure tracking — when one tool fails 3× in a row
  // we inject a [REFLECTION:TOOL_FAILURE] message so the agent reflects on
  // whether the tool config / pipeline shape is wrong instead of blindly
  // retrying. Counter is keyed by tool name; resets on any success of that
  // tool and after a reflection is injected (so we don't spam every call).
  private consecutiveToolFailures = new Map<string, number>();
  private readonly REPETITION_WINDOW = 4; // consecutive identical outputs to trigger
  private readonly PROGRESS_HASH_MAX = 10; // max history to keep

  constructor(
    config: AgentConfig,
    claude: ClaudeService,
    toolExecutor: ToolExecutor,
    tools: typeof AGENT_TOOLS
  ) {
    super();
    this.config = config;
    this.claude = claude;
    this.toolExecutor = toolExecutor;
    this.tools = tools;
  }

  /**
   * Build the context object threaded to `ClaudeService.callWithTools` for
   * server-side usage attribution. Only fields set on the AgentConfig are
   * included — undefined fields are omitted so the downstream header logic
   * can cleanly skip them.
   */
  private buildCallContext(): ClaudeCallContext | undefined {
    const ctx: ClaudeCallContext = {};
    if (this.config.agentId)        ctx.agentId        = this.config.agentId;
    if (this.config.agentLabel)     ctx.agentLabel     = this.config.agentLabel;
    if (this.config.taskId)         ctx.taskId         = this.config.taskId;
    if (this.config.taskLabel)      ctx.taskLabel      = this.config.taskLabel;
    if (this.config.channelId)      ctx.channelId      = this.config.channelId;
    if (this.config.channelLabel)   ctx.channelLabel   = this.config.channelLabel;
    if (this.config.conversationId) ctx.conversationId = this.config.conversationId;
    if (this.config.jobId)          ctx.jobId          = this.config.jobId;
    return Object.keys(ctx).length > 0 ? ctx : undefined;
  }

  // ==========================================================================
  // Public API
  // ==========================================================================

  async start(task: string | ContentBlock[], existingMessages?: Message[]): Promise<void> {
    console.log(`[ToolAgentLoop] Starting with task: ${typeof task === 'string' ? task : `[${task.length} content blocks]`}, existingMessages: ${existingMessages?.length || 0}`);

    this.running = true;
    this.paused = false;
    this.actionCount = 0;

    if (existingMessages && existingMessages.length > 0) {
      this.messages = this.sanitizeMessages(existingMessages);
      console.log(`[ToolAgentLoop] Restored ${this.messages.length} messages from conversation history`);
      this.addUserMessage(task);
    } else {
      this.messages = [];
      this.addUserMessage(task);
    }

    this.emit('loop:start');
    this.emit('state:running');

    await this.runLoop();
  }

  async resume(userInput: string | ContentBlock[]): Promise<void> {
    console.log(`[ToolAgentLoop] Resuming with user input: ${typeof userInput === 'string' ? userInput : `[${userInput.length} content blocks]`}`);
    this.addUserMessage(userInput);
    this.running = true;
    this.paused = false;
    this.emit('state:running');

    await this.runLoop();
  }

  stop(): void {
    console.log(`[ToolAgentLoop] Stopping`);
    this.running = false;
    this.paused = false;
    this.emit('loop:stop', 'user_stop');
  }

  isStopped(): boolean {
    return !this.running;
  }

  getState(): {
    running: boolean;
    paused: boolean;
    actionCount: number;
    messageCount: number;
    queuedMessageCount: number;
  } {
    return {
      running: this.running,
      paused: this.paused,
      actionCount: this.actionCount,
      messageCount: this.messages.length,
      queuedMessageCount: this.queuedMessages.length,
    };
  }

  getTokenStats(): {
    estimatedTokens: number;
    threshold: number;
    percentUsed: number;
    percentRemaining: number;
    needsCompression: boolean;
  } {
    const estimatedTokens = this.estimateTokens();
    const percentUsed = Math.min(100, (estimatedTokens / this.compressionThreshold) * 100);
    return {
      estimatedTokens,
      threshold: this.compressionThreshold,
      percentUsed: Math.round(percentUsed),
      percentRemaining: Math.round(100 - percentUsed),
      needsCompression: percentUsed >= COMPRESSION_WARNING_PERCENT,
    };
  }

  setCompressionThreshold(tokens: number): void {
    this.compressionThreshold = tokens;
  }

  queueUserMessage(message: string | ContentBlock[]): void {
    this.queuedMessages.push(message);
    const preview = typeof message === 'string' ? message.substring(0, 50) : `[${message.length} content blocks]`;
    console.log(`[ToolAgentLoop] Queued user message (${this.queuedMessages.length} queued): ${preview}...`);
  }

  getQueuedMessageCount(): number {
    return this.queuedMessages.length;
  }

  getMessages(): Message[] {
    return [...this.messages];
  }

  replaceMessages(newMessages: Message[]): void {
    this.messages = this.ensureAlternation(newMessages);
    // Reset token tracking and masking state after replacement
    this.lastKnownInputTokens = 0;
    this.tokenMaskingApplied = false;
    this.proactiveCompressionEmitted = false;
    this.messageCountAtLastMasking = 0;
    console.log(`[ToolAgentLoop] Messages replaced (${this.messages.length} messages)`);
  }

  updateSystemPrompt(newSystemPrompt: string): void {
    this.config = { ...this.config, systemPrompt: newSystemPrompt };
    console.log(`[ToolAgentLoop] System prompt updated (${newSystemPrompt.length} chars)`);
  }

  // ==========================================================================
  // Observation Masking
  // ==========================================================================

  /**
   * Mask old tool results to reduce context size without LLM cost.
   * Keeps the last `keepVerbatim` tool results intact; replaces older ones
   * (>200 chars) with a short status line like "[toolName: OK]".
   * Also strips base64 images from messages older than the last 3 user messages.
   * Returns the count of masked tool results.
   */
  applyObservationMasking(keepVerbatim: number = OBSERVATION_MASKING_KEEP_VERBATIM): number {
    let maskedCount = 0;

    // Collect indices of all tool_result blocks in reverse order (newest first)
    const toolResultPositions: Array<{ msgIdx: number; blockIdx: number }> = [];
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i];
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        for (let j = (msg.content as ContentBlock[]).length - 1; j >= 0; j--) {
          const block = (msg.content as ContentBlock[])[j];
          if (block.type === 'tool_result') {
            toolResultPositions.push({ msgIdx: i, blockIdx: j });
          }
        }
      }
    }

    // Keep the last `keepVerbatim` tool results, mask the rest
    for (let k = keepVerbatim; k < toolResultPositions.length; k++) {
      const { msgIdx, blockIdx } = toolResultPositions[k];
      const blocks = this.messages[msgIdx].content as ContentBlock[];
      const block = blocks[blockIdx];

      const contentStr = typeof block.content === 'string' ? block.content : '';
      if (contentStr.length > 200) {
        // Determine tool name from matching tool_use in the preceding assistant message
        let toolName = 'tool';
        if (block.tool_use_id) {
          // Look backwards for matching tool_use
          for (let m = msgIdx - 1; m >= 0; m--) {
            const assistMsg = this.messages[m];
            if (assistMsg.role === 'assistant' && Array.isArray(assistMsg.content)) {
              for (const aBlock of assistMsg.content as ContentBlock[]) {
                if (aBlock.type === 'tool_use' && aBlock.id === block.tool_use_id && aBlock.name) {
                  toolName = aBlock.name;
                  break;
                }
              }
              if (toolName !== 'tool') break;
            }
          }
        }

        const status = block.is_error ? 'FAILED' : 'OK';
        const isTerminalTool = ['terminal_run', 'terminal_read', 'terminal_write'].includes(toolName);

        if (isTerminalTool) {
          // Progressive truncation: each masking pass shortens terminal output
          // by keeping fewer lines. Repeated passes naturally summarize:
          //   500 lines → 100 lines → 20 lines → stable
          // Strip any existing masking header before counting
          const body = contentStr.replace(/^\[terminal_\w+: (?:OK|FAILED)[^\]]*\]\n/, '');
          const lines = body.split('\n');
          if (lines.length > 100) {
            block.content = `[${toolName}: ${status}]\n${lines.slice(-100).join('\n')}`;
            maskedCount++;
          } else if (lines.length > 20) {
            block.content = `[${toolName}: ${status}]\n${lines.slice(-20).join('\n')}`;
            maskedCount++;
          }
          // ≤20 lines: leave as-is, small enough to keep
        } else {
          block.content = `[${toolName}: ${status}]`;
          maskedCount++;
        }
      }
    }

    // Strip base64 images from older messages (keep only last 3 user messages with images)
    let userMsgCount = 0;
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const msg = this.messages[i];
      if (msg.role === 'user') {
        userMsgCount++;
        if (userMsgCount > 3 && Array.isArray(msg.content)) {
          const blocks = msg.content as ContentBlock[];
          for (let j = blocks.length - 1; j >= 0; j--) {
            if (blocks[j].type === 'image') {
              blocks.splice(j, 1);
              maskedCount++;
            }
          }
          // If we removed all blocks, convert to empty text
          if (blocks.length === 0) {
            this.messages[i] = { role: 'user', content: '[images removed to save context]' };
          }
        }
      }
    }

    if (maskedCount > 0) {
      console.log(`[ToolAgentLoop] Observation masking: masked ${maskedCount} items (kept ${keepVerbatim} verbatim)`);
      this.emit('context:observation_masked', { maskedCount, messageCount: this.messages.length });
    }

    return maskedCount;
  }

  // ==========================================================================
  // Private Methods
  // ==========================================================================

  private estimateTokens(): number {
    // Prefer real token count from the API if available
    if (this.lastKnownInputTokens > 0) {
      return this.lastKnownInputTokens;
    }

    // Fallback: estimate from character count
    let totalChars = 0;

    for (const msg of this.messages) {
      if (typeof msg.content === 'string') {
        totalChars += msg.content.length;
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'text' && block.text) {
            totalChars += block.text.length;
          } else if (block.type === 'tool_use') {
            totalChars += (block.name?.length || 0) + JSON.stringify(block.input || {}).length;
          } else if (block.type === 'tool_result' && block.content) {
            totalChars += block.content.length;
          } else if (block.type === 'image') {
            totalChars += 4000; // ~1000 tokens
          }
        }
      }
    }

    // Add system prompt size (use actual measured length, fallback to estimate)
    totalChars += this.composedSystemPromptLength || 8000;

    // Convert chars to tokens (roughly 4 chars = 1 token)
    return Math.ceil(totalChars / 4);
  }

  private injectQueuedMessages(): number {
    if (this.queuedMessages.length === 0) return 0;

    const count = this.queuedMessages.length;
    console.log(`[ToolAgentLoop] Injecting ${count} queued message(s)`);

    // Each queued message becomes its OWN user turn. Concatenating them into a
    // single turn collapsed message identity (e.g. "wait" + "actually do X"
    // became one blob). The original content shape is preserved per message:
    // strings stay string turns, content-block arrays stay block turns.
    while (this.queuedMessages.length > 0) {
      const msg = this.queuedMessages.shift()!;
      this.addUserMessage(msg);
    }

    return count;
  }

  private async runLoop(): Promise<void> {
    this.emittedThinkingTexts.clear();

    while (this.running && !this.paused) {
      const injectedCount = this.injectQueuedMessages();
      if (injectedCount > 0) {
        this.emit('messages:injected' as any, injectedCount);
      }

      if (this.config.maxActions && this.actionCount >= this.config.maxActions) {
        console.log(`[ToolAgentLoop] Max actions reached: ${this.actionCount}`);
        this.emit('state:error', `Maximum actions (${this.config.maxActions}) reached`);
        this.emit('loop:stop', 'max_actions');
        this.running = false;
        return;
      }

      try {
        this.messages = this.sanitizeMessages(this.messages);

        // Build dynamic system prompt: base + environment state (terminals)
        let basePrompt = this.config.systemPrompt;
        if (this.config.getEnvironmentState) {
          const envState = await this.config.getEnvironmentState();
          if (envState) {
            basePrompt += '\n\n' + envState;
          }
        }

        // Compose system prompt with platform-specific and behavioral instructions
        // The PromptLoader adds platform info, terminal efficiency, etc.
        // When rawSystemPrompt is set, skip all injected rules — use the prompt as-is
        const systemPrompt = this.config.rawSystemPrompt
          ? basePrompt
          : composeWithCustomBase(basePrompt);
        this.composedSystemPromptLength = systemPrompt.length;

        // Filter out empty messages
        const validMessages = this.messages.filter((msg) => {
          if (msg.content === null || msg.content === undefined) return false;
          if (typeof msg.content === 'string') return msg.content.trim().length > 0;
          if (Array.isArray(msg.content)) return msg.content.length > 0;
          return false;
        });

        // Always use 'auto' for tool_choice to let Claude decide whether to use tools or respond with text
        // The system prompt instructs Claude to use tools for actions, but allows text responses for:
        // - Conversational messages (greetings, clarifications)
        // - Questions that don't require tool use
        // - Explanations and summaries
        // Using 'any' forced tool use even for simple conversations, causing ask_user abuse
        const toolChoice = 'auto';

        console.log(`[ToolAgentLoop] Calling Claude (${validMessages.length} messages, tool_choice=${toolChoice})`);
        const response = await this.claude.callWithTools(
          {
            system: systemPrompt,
            messages: validMessages,
            tools: this.tools,
            maxTokens: 4096,
            toolChoice,
          },
          this.buildCallContext(),
        );

        await this.processResponse(response);
      } catch (error) {
        if (error instanceof CreditLimitError) {
          console.log(`[ToolAgentLoop] Credit limit hit: ${error.code} (balance=${error.balanceCents}¢, plan=${error.plan})`);
          this.emit('state:usage_limit', error.toDetails());
          this.emit('loop:stop', 'error');
          this.running = false;
          return;
        }

        const errorMessage = error instanceof Error ? error.message : String(error);

        // Intentional abort of the in-flight model call: surfaces here as an
        // AbortError or an Error whose message is "This operation was
        // aborted". The host fires this on purpose — workflow-node `route()`
        // tears down the per-node AgentRun, an external stop signal cancels
        // the loop, etc. Treating it as a terminal failure made
        // EventTranslator emit `terminal.failure`, and AgentRun then posted a
        // misleading "_⛔ Run terminated: This operation was aborted_" chat
        // bubble after every successful workflow node that routed onward
        // (a job completed cleanly yet the chat showed "Run aborted" between every node).
        //
        // Stop quietly with reason='aborted' so EventTranslator's `loop:stop`
        // handler finalizes state as `complete` (its branch only changes to
        // `complete` if state !== 'error', which is what we want). NO
        // `state:error` emit. Real fetch failures still flow through the
        // generic error path below.
        if (
          error instanceof Error &&
          (error.name === 'AbortError' || /\bthis operation was aborted\b/i.test(errorMessage))
        ) {
          console.log(`[ToolAgentLoop] Intentional abort (not a failure): ${errorMessage}`);
          this.emit('loop:stop', 'aborted');
          this.running = false;
          return;
        }

        if (errorMessage.includes('prompt is too long') || errorMessage.includes('too many tokens')) {
          console.log(`[ToolAgentLoop] Context limit reached, requesting compression`);
          this.emit('context:needs_compression', { errorMessage });
          this.paused = true;
          return;
        }

        console.error(`[ToolAgentLoop] Error:`, errorMessage);
        this.emit('state:error', errorMessage);
        this.emit('loop:stop', 'error');
        this.running = false;
        return;
      }
    }
  }

  private async processResponse(response: ClaudeResponse): Promise<void> {
    const costInfo = response.costCents !== undefined
      ? { costCents: response.costCents, balanceCents: response.balanceCents ?? 0, inputTokens: response.usage?.input_tokens, outputTokens: response.usage?.output_tokens }
      : undefined;

    if (costInfo) {
      this.emit('claude:cost', costInfo);
    }

    // Capture actual token count from API response
    if (response.usage?.input_tokens) {
      this.lastKnownInputTokens = response.usage.input_tokens;
    }

    const toolCalls: ToolCall[] = [];
    const serverToolUses: Map<string, { name: string; input: Record<string, unknown> }> = new Map();

    // Debug: log what blocks we received
    console.log(`[ToolAgentLoop] Response content blocks (updated):`, response.content.map((b, i) => ({
      index: i,
      type: b.type,
      ...(b.type === 'text' ? { text: (b as any).text?.substring(0, 80) } : {}),
      ...(b.type === 'tool_use' ? { name: (b as any).name } : {}),
      ...(b.type === 'server_tool_use' ? { name: (b as any).name } : {}),
      ...(b.type === 'web_search_tool_result' ? { tool_use_id: (b as any).tool_use_id } : {}),
    })));

    // Process content blocks sequentially, emitting text segments and server tool events
    // in order. This prevents text duplication when server tools (like web_search) cause
    // the API to return multiple text blocks with similar/identical content.
    let currentTextSegment: string[] = [];
    const allTextBlocks: string[] = []; // for end_turn case

    for (const block of response.content) {
      if (block.type === 'text' && block.text) {
        currentTextSegment.push(block.text);
        allTextBlocks.push(block.text);
      } else if (block.type === 'tool_use' && block.id && block.name) {
        toolCalls.push({
          id: block.id,
          name: block.name,
          input: block.input || {},
        });
      } else if (block.type === 'server_tool_use' && block.id && block.name) {
        // Emit accumulated text segment before the server tool
        if (currentTextSegment.length > 0) {
          const text = currentTextSegment.join('\n');
          if (text.trim() && !this.emittedThinkingTexts.has(text)) {
            this.emittedThinkingTexts.add(text);
            console.log(`[ToolAgentLoop] Emitting claude:thinking (pre-server-tool) with ${text.length} chars`);
            this.emit('claude:thinking', text, costInfo);
          }
          currentTextSegment = [];
        }
        serverToolUses.set(block.id, {
          name: block.name,
          input: (block.input || {}) as Record<string, unknown>,
        });
      } else if (block.type === 'web_search_tool_result' && block.tool_use_id) {
        const serverTool = serverToolUses.get(block.tool_use_id);
        if (serverTool) {
          this.emit('server_tool:used', serverTool.name, serverTool.input, block.content);
        }
      }
    }

    // Debug: log what we collected
    console.log(`[ToolAgentLoop] Collected: ${allTextBlocks.length} text blocks, ${toolCalls.length} tool calls, ${serverToolUses.size} server tools`);

    if (toolCalls.length > 0) {
      // Emit any remaining text segment as thinking (text after last server tool, before tool_use)
      if (currentTextSegment.length > 0) {
        const text = currentTextSegment.join('\n');
        if (text.trim() && !this.emittedThinkingTexts.has(text)) {
          this.emittedThinkingTexts.add(text);
          console.log(`[ToolAgentLoop] Emitting claude:thinking with ${text.length} chars`);
          this.emit('claude:thinking', text, costInfo);
        }
      }

      this.messages.push({
        role: 'assistant',
        content: response.content,
      });

      const toolResults: Array<{
        type: 'tool_result';
        tool_use_id: string;
        content: string;
        is_error: boolean;
      }> = [];

      let pauseReason:
        | null
        | { type: 'ask_user'; question: string; reason: string }
        | { type: 'ask_choice'; question: string; options: string[]; context?: string; allowCustom: boolean }
        | { type: 'worker_proposal'; workers: Array<{ name: string; jobTitle: string; description: string; instructions: string }>; context?: string }
        | { type: 'task_complete'; summary: string }
        | { type: 'stop_chat'; reason: string; delegatedTerminalId: string | null }
        | { type: 'propose_ticket'; toolUseId: string; title: string; description: string } = null;

      // Group tools by resource type for parallel execution
      const resourceGroups = new Map<ResourceGroup, ToolCall[]>();

      for (const toolCall of toolCalls) {
        this.emit('claude:tool_call', toolCall);

        if (toolCall.name !== 'observe') {
          this.actionCount++;
        }

        const resource = getToolResource(toolCall.name);
        if (!resourceGroups.has(resource)) {
          resourceGroups.set(resource, []);
        }
        resourceGroups.get(resource)!.push(toolCall);
      }

      // Execute tools in parallel across resource groups
      const executionResults = new Map<string, { toolCall: ToolCall; result: ToolResult }>();

      const groupPromises = Array.from(resourceGroups.entries()).map(async ([_resource, tools]) => {
        const groupResults: Array<{ toolCall: ToolCall; result: ToolResult }> = [];

        for (const toolCall of tools) {
          if (this.isStopped()) {
            console.log(`[ToolAgentLoop] Skipping tool ${toolCall.name} - loop stopped`);
            groupResults.push({
              toolCall,
              result: { success: false, error: 'Execution stopped by user' },
            });
            continue;
          }

          this.emit('tool:start', toolCall);

          const result = await this.toolExecutor.execute(toolCall.name, toolCall.input);

          this.emit('tool:end', toolCall, result);
          this.emit('claude:tool_result', toolCall, result);

          groupResults.push({ toolCall, result });
        }

        return groupResults;
      });

      const allGroupResults = await Promise.all(groupPromises);

      for (const groupResult of allGroupResults) {
        for (const item of groupResult) {
          executionResults.set(item.toolCall.id, item);
        }
      }

      // Process results in original order
      for (const toolCall of toolCalls) {
        const execResult = executionResults.get(toolCall.id);
        if (!execResult) continue;

        const { result } = execResult;

        toolResults.push({
          type: 'tool_result',
          tool_use_id: toolCall.id,
          content: this.formatToolResult(result),
          is_error: !result.success,
        });

        // Consecutive same-tool failure detection. On the 3rd straight
        // failure of the same tool, inject a [REFLECTION:TOOL_FAILURE]
        // message and reset the counter so we don't re-inject on every
        // subsequent failing call. Any success of that tool resets it.
        if (!result.success) {
          const failCount = (this.consecutiveToolFailures.get(toolCall.name) ?? 0) + 1;
          this.consecutiveToolFailures.set(toolCall.name, failCount);
          if (failCount >= 3) {
            this.queueUserMessage(
              buildToolFailureReflection({
                failingTool: toolCall.name,
                error: result.error || 'Tool failed with no error message.',
                currentNodeId: '(unknown)',
                consecutiveFailures: failCount,
              }),
            );
            this.consecutiveToolFailures.set(toolCall.name, 0);
          }
        } else {
          this.consecutiveToolFailures.set(toolCall.name, 0);
        }

        // Handle special tools
        //
        // ask_user has two executor paths:
        //   - Legacy CLI-agent path: executor returns { waitingForUser: true }
        //     and the loop pauses for an external chat-resume.
        //   - Workflow-context path (ServerToolExecutor): executor blocks on
        //     activeLoop.awaitNextUserMessage internally and returns the
        //     user's reply in the same tool turn — NO `waitingForUser` flag.
        //     In that case we must NOT pause, otherwise the reply is thrown
        //     away and the loop waits forever for an external resume.
        // Mirrors the gate in ToolRunner.ts:385.
        if (toolCall.name === 'ask_user' && result.waitingForUser === true && !pauseReason) {
          const question = toolCall.input.question as string;
          const reason = toolCall.input.reason as string;
          pauseReason = { type: 'ask_user', question, reason };
        }

        // propose_ticket pauses ask_user-style (widget-chat design §5): the
        // executor returns { waitingForUser: true }, the turn ends, and the
        // REAL resolution arrives as this tool_use's tool_result on a future
        // rehydrated turn ({created}/{dismissed}/no_action_yet). The
        // toolUseId is surfaced so the host can pair that resolution with
        // this exact tool_use block.
        if (toolCall.name === 'propose_ticket' && result.waitingForUser === true && !pauseReason) {
          pauseReason = {
            type: 'propose_ticket',
            toolUseId: toolCall.id,
            title: typeof toolCall.input.title === 'string' ? toolCall.input.title : '',
            description: typeof toolCall.input.description === 'string' ? toolCall.input.description : '',
          };
        }

        if (toolCall.name === 'ask_choice' && !pauseReason) {
          const question = toolCall.input.question as string;
          const options = toolCall.input.options as string[];
          const context = toolCall.input.context as string | undefined;
          const allowCustom = toolCall.input.allowCustom !== false;
          pauseReason = { type: 'ask_choice', question, options, context, allowCustom };
        }

        if (toolCall.name === 'propose_workers' && !pauseReason && result.workerProposalRequest) {
          pauseReason = {
            type: 'worker_proposal',
            workers: result.workerProposalRequest.workers,
            context: result.workerProposalRequest.context,
          };
        }

        if (toolCall.name === 'task_complete' && !pauseReason) {
          const summary = toolCall.input.summary as string;
          pauseReason = { type: 'task_complete', summary };
        }

        if (toolCall.name === 'stop_chat' && !pauseReason) {
          const reason = toolCall.input.reason as string;
          const delegatedTerminalId = result.delegatedTerminalId as string | null | undefined;
          pauseReason = { type: 'stop_chat', reason, delegatedTerminalId: delegatedTerminalId ?? null };
        }

      }

      if (toolResults.length > 0) {
        this.messages.push({
          role: 'user',
          content: toolResults,
        });
      }

      // Handle pause conditions
      if (pauseReason) {
        if (pauseReason.type === 'ask_user') {
          this.paused = true;
          this.emit('state:waiting_for_user', pauseReason.question, pauseReason.reason);
          return;
        }
        if (pauseReason.type === 'ask_choice') {
          this.paused = true;
          this.emit('state:waiting_for_choice', {
            question: pauseReason.question,
            options: pauseReason.options,
            context: pauseReason.context,
            allowCustom: pauseReason.allowCustom,
          });
          return;
        }
        if (pauseReason.type === 'propose_ticket') {
          this.paused = true;
          this.emit('state:waiting_for_proposal', {
            toolUseId: pauseReason.toolUseId,
            title: pauseReason.title,
            description: pauseReason.description,
          });
          return;
        }
        if (pauseReason.type === 'worker_proposal') {
          this.paused = true;
          this.emit('state:waiting_for_worker_proposal', {
            workers: pauseReason.workers,
            context: pauseReason.context,
          });
          return;
        }
        if (pauseReason.type === 'task_complete') {
          this.running = false;
          this.emit('state:complete', pauseReason.summary);
          this.emit('loop:stop', 'complete');
          return;
        }
        if (pauseReason.type === 'stop_chat') {
          this.paused = true;
          console.log(`[ToolAgentLoop] Agent stopped turn: ${pauseReason.reason}, delegatedTerminal: ${pauseReason.delegatedTerminalId}`);
          this.emit('state:waiting_for_user', '', pauseReason.reason, pauseReason.delegatedTerminalId);
          return;
        }
      }

      // Progress tracking — detect repetitive tool outputs (stuck loops)
      // Pass raw ToolResults so we can check for AI CLI terminals
      const rawResults = toolCalls.map(tc => executionResults.get(tc.id)?.result);
      this.trackProgressAndCheckpoint(toolCalls, toolResults, rawResults);
    } else if (response.stop_reason === 'end_turn') {
      // For end_turn, emit any remaining text segments that weren't emitted during server tool processing
      // If there were server tools, earlier segments were already emitted; only the last segment remains
      const text = currentTextSegment.join('\n');

      if (text) {
        this.emit('claude:response', text, costInfo);
        this.messages.push({
          role: 'assistant',
          content: text,
        });
      }

      this.paused = true;
      this.emit('state:waiting_for_user', '', undefined);
      return;
    }

    // Message-count triggered observation masking
    if (this.messages.length - this.messageCountAtLastMasking >= MESSAGE_COUNT_MASKING_INTERVAL) {
      console.log(`[ToolAgentLoop] Message-count triggered masking (${this.messages.length} messages, last masking at ${this.messageCountAtLastMasking})`);
      this.applyObservationMasking();
      this.messageCountAtLastMasking = this.messages.length;
    }

    this.emitTokenStats();
  }

  /**
   * Track tool output patterns to detect when the agent is stuck in a loop.
   * If the same tool outputs appear repeatedly (e.g., calling terminal_read and
   * getting identical output), inject a checkpoint message prompting the agent
   * to evaluate whether it's making progress.
   *
   * Special case: when reading a terminal running an AI CLI (Claude Code, etc.),
   * repeated identical output is expected (the CLI is thinking). In that case we
   * suppress the aggressive "you are stuck" checkpoint and instead gently remind
   * the agent to wait.
   */
  private trackProgressAndCheckpoint(
    toolCalls: ToolCall[],
    toolResults: Array<{ type: 'tool_result'; tool_use_id: string; content: string; is_error: boolean }>,
    rawResults?: Array<ToolResult | undefined>
  ): void {
    // Check if any tool result is from a terminal with an active AI CLI
    const hasActiveAiCli = rawResults?.some(r => r?.hasActiveAiCli) ?? false;

    // Build a hash of this iteration's tool calls + outputs
    const iterationSignature = toolCalls
      .map((tc, i) => {
        const result = toolResults[i];
        // Use tool name + truncated output as signature
        const outputSnippet = result?.content?.slice(0, 200) || '';
        return `${tc.name}:${outputSnippet}`;
      })
      .join('|');

    // Simple hash (not cryptographic, just for comparison)
    let hash = 0;
    for (let i = 0; i < iterationSignature.length; i++) {
      hash = ((hash << 5) - hash + iterationSignature.charCodeAt(i)) | 0;
    }
    const hashStr = hash.toString(36);

    this.recentToolOutputHashes.push(hashStr);
    if (this.recentToolOutputHashes.length > this.PROGRESS_HASH_MAX) {
      this.recentToolOutputHashes.shift();
    }

    // Check for repetition: last N hashes are all the same
    if (this.recentToolOutputHashes.length >= this.REPETITION_WINDOW) {
      const recent = this.recentToolOutputHashes.slice(-this.REPETITION_WINDOW);
      const allSame = recent.every(h => h === recent[0]);

      if (allSame && !this.progressCheckpointInjected) {
        // When an AI CLI is actively running, don't tell the agent it's stuck —
        // the CLI is just thinking. Use a gentler message with a higher threshold.
        if (hasActiveAiCli) {
          // Only fire after double the normal window (8 iterations instead of 4)
          const extendedRecent = this.recentToolOutputHashes.slice(-this.REPETITION_WINDOW * 2);
          const allSameExtended = extendedRecent.length >= this.REPETITION_WINDOW * 2
            && extendedRecent.every(h => h === extendedRecent[0]);

          if (allSameExtended) {
            console.log(`[ToolAgentLoop] AI CLI terminal idle for extended period (${this.REPETITION_WINDOW * 2} identical reads). Injecting gentle checkpoint.`);
            this.progressCheckpointInjected = true;
            this.queueUserMessage(
              `[AI CLI STATUS] An AI CLI (e.g. Claude Code) is running in the terminal. ` +
              `It may still be processing (thinking, waiting for API response, etc.). ` +
              `This is normal — do NOT interrupt or close the terminal.\n` +
              `Instead: wait and check again with terminal_read. If it has been idle for a very long time (several minutes), ` +
              `you can check if it's still responsive by reading the terminal output for any error messages or prompts.`
            );
          }
          // Otherwise: AI CLI is active, skip the checkpoint entirely
        } else {
          console.log(`[ToolAgentLoop] Repetitive tool pattern detected (${this.REPETITION_WINDOW} identical iterations). Injecting progress checkpoint.`);
          this.progressCheckpointInjected = true;

          // Queue a reflection message for the next iteration
          const toolNames = toolCalls.map(tc => tc.name).join(', ');
          this.queueUserMessage(
            `[PROGRESS CHECK] You have called ${toolNames} ${this.REPETITION_WINDOW} times in a row with the same result. ` +
            `You appear to be stuck. STOP and evaluate:\n` +
            `1. What were you trying to achieve?\n` +
            `2. Why isn't it working? (Check Active Resources for terminal state)\n` +
            `3. What's a DIFFERENT approach you can try?\n` +
            `Do NOT repeat the same action. Either try a different approach or ask the user for help.`
          );
        }
      }
    } else {
      // Reset checkpoint flag when pattern changes
      this.progressCheckpointInjected = false;
    }

    // Also reset when pattern changes (non-consecutive)
    if (this.recentToolOutputHashes.length >= 2) {
      const last = this.recentToolOutputHashes[this.recentToolOutputHashes.length - 1];
      const prev = this.recentToolOutputHashes[this.recentToolOutputHashes.length - 2];
      if (last !== prev) {
        this.progressCheckpointInjected = false;
      }
    }
  }

  private emitTokenStats(): void {
    const stats = this.getTokenStats();
    this.emit('tokens:updated', stats);

    // One-time token-percentage triggered masking at 60%
    if (!this.tokenMaskingApplied && stats.percentUsed >= OBSERVATION_MASKING_TOKEN_PERCENT) {
      console.log(`[ToolAgentLoop] Token-percentage triggered masking at ${stats.percentUsed}%`);
      this.applyObservationMasking();
      this.tokenMaskingApplied = true;
      // Re-compute stats after masking
      const updatedStats = this.getTokenStats();
      this.emit('tokens:updated', updatedStats);
      if (updatedStats.needsCompression) {
        console.log(`[ToolAgentLoop] Token usage at ${updatedStats.percentUsed}% after masking - compression recommended`);
      }
      return;
    }

    // Proactive compression at 80% - emit once to trigger incremental summarization
    // that actually reduces in-memory messages (not just writes to disk)
    if (!this.proactiveCompressionEmitted && stats.percentUsed >= COMPRESSION_WARNING_PERCENT) {
      console.log(`[ToolAgentLoop] Token usage at ${stats.percentUsed}% - emitting proactive compression`);
      this.proactiveCompressionEmitted = true;
      this.emit('context:compress_proactive', { percentUsed: stats.percentUsed });
      return;
    }

    if (stats.needsCompression) {
      console.log(`[ToolAgentLoop] Token usage at ${stats.percentUsed}% - compression recommended`);
    }
  }

  private addUserMessage(content: string | ContentBlock[]): void {
    this.messages.push({
      role: 'user',
      content,
    });
  }

  private sanitizeMessages(messages: Message[]): Message[] {
    const toolUseIds = new Set<string>();
    for (const msg of messages) {
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'tool_use' && block.id) {
            toolUseIds.add(block.id);
          }
        }
      }
    }

    const toolResultIds = new Set<string>();
    for (const msg of messages) {
      if (msg.role === 'user' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'tool_result' && block.tool_use_id) {
            toolResultIds.add(block.tool_use_id);
          }
        }
      }
    }

    const orphanedIds: string[] = [];
    for (const id of toolUseIds) {
      if (!toolResultIds.has(id)) {
        orphanedIds.push(id);
      }
    }

    if (orphanedIds.length === 0) {
      return messages;
    }

    console.log(`[ToolAgentLoop] Found ${orphanedIds.length} orphaned tool_use blocks, adding synthetic results`);

    const orphanedIdSet = new Set(orphanedIds);
    const toolUseToMsgIndex = new Map<string, number>();
    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i];
      if (msg.role === 'assistant' && Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'tool_use' && block.id && orphanedIdSet.has(block.id)) {
            toolUseToMsgIndex.set(block.id, i);
          }
        }
      }
    }

    const msgIndexToOrphanedIds = new Map<number, string[]>();
    for (const id of orphanedIds) {
      const msgIndex = toolUseToMsgIndex.get(id);
      if (msgIndex !== undefined) {
        const existing = msgIndexToOrphanedIds.get(msgIndex) || [];
        existing.push(id);
        msgIndexToOrphanedIds.set(msgIndex, existing);
      }
    }

    const sortedMsgIndices = Array.from(msgIndexToOrphanedIds.keys()).sort((a, b) => b - a);

    const sanitized = [...messages];

    for (const msgIndex of sortedMsgIndices) {
      const idsForThisMsg = msgIndexToOrphanedIds.get(msgIndex)!;
      const syntheticResults: ContentBlock[] = idsForThisMsg.map(id => ({
        type: 'tool_result' as const,
        tool_use_id: id,
        content: 'Error: Tool execution was interrupted. The previous action may not have completed.',
        is_error: true,
      }));

      sanitized.splice(msgIndex + 1, 0, {
        role: 'user',
        content: syntheticResults,
      });
    }

    return sanitized;
  }

  /**
   * Ensure messages strictly alternate user/assistant roles.
   * Merges consecutive same-role messages and ensures the first message is from user.
   */
  private ensureAlternation(messages: Message[]): Message[] {
    if (messages.length === 0) return messages;

    const result: Message[] = [];

    // Ensure first message is user role
    if (messages[0].role !== 'user') {
      result.push({ role: 'user', content: '[Context compressed — resuming conversation]' });
    }

    for (const msg of messages) {
      const last = result[result.length - 1];
      if (last && last.role === msg.role) {
        // Merge consecutive same-role messages
        if (typeof last.content === 'string' && typeof msg.content === 'string') {
          last.content = last.content + '\n\n' + msg.content;
        } else {
          // Convert to content block arrays and concatenate
          const lastBlocks: ContentBlock[] = typeof last.content === 'string'
            ? [{ type: 'text', text: last.content }]
            : (last.content as ContentBlock[]);
          const msgBlocks: ContentBlock[] = typeof msg.content === 'string'
            ? [{ type: 'text', text: msg.content }]
            : (msg.content as ContentBlock[]);
          last.content = [...lastBlocks, ...msgBlocks];
        }
      } else {
        result.push({ ...msg });
      }
    }

    return result;
  }

  private formatToolResult(result: ToolResult): string {
    const parts: string[] = [];

    // Add clear success/failure header to prevent hallucination
    if (result.success) {
      parts.push(`[SUCCESS] Action completed successfully.`);
    } else {
      parts.push(`[FAILED] Action did not complete successfully.`);
      if (result.error) {
        parts.push(`Error: ${result.error}`);
      }
    }

    if (result.output !== undefined && result.output !== '') {
      parts.push(`Output:\n${result.output}`);
    }

    if (!result.success) {
      return parts.join('\n\n') || `[FAILED] Command failed with no additional details.`;
    }

    if (result.exitCode !== undefined) {
      parts.push(`Exit code: ${result.exitCode}`);
    }

    if (result.sessionId) {
      parts.push(`Session ID: ${result.sessionId}`);
    }

    if (result.terminals && result.terminals.length > 0) {
      parts.push(`Open terminals (${result.terminals.length}):`);
      result.terminals.forEach((t) => {
        parts.push(`  ${t.id} (cwd: ${t.cwd}, created: ${t.createdAt})`);
      });
    }

    if (result.completed) {
      parts.push(`Task marked complete: ${result.summary}`);
    }

    if (result.waitingForUser) {
      parts.push('Waiting for user response.');
    }

    if (result.remembered) {
      parts.push('Information saved to memory.');
    }

    if (result.forgotten) {
      parts.push('Information removed from memory.');
    }

    if (result.files) {
      parts.push(`Files:\n${result.files.map(f => `  ${f.isDirectory ? '[dir] ' : ''}${f.name}`).join('\n')}`);
    }

    if (result.content !== undefined) {
      parts.push(`Content:\n${result.content}`);
    }

    if (result.matches) {
      parts.push(`Matches:\n${result.matches.map(m => `  ${m.file}:${m.line}: ${m.content}`).join('\n')}`);
    }

    if (result.workers) {
      parts.push(`Workers:\n${result.workers.map(w => `  ${w.id}: ${w.name} (${w.status})`).join('\n')}`);
    }

    if (result.standupSummary) {
      parts.push(result.standupSummary.summary);
    }

    if (result.skills) {
      parts.push(`Skills:\n${result.skills.map(s => `  ${s.name}: ${s.description}`).join('\n')}`);
    }

    if (result.skill) {
      parts.push(`Skill "${result.skill.name}":\n${result.skill.content}`);
    }

    return parts.length > 0 ? parts.join('\n') : '[SUCCESS] Action completed with no additional output.';
  }
}

// Re-export types
export type { ToolResult } from './ToolExecutor.js';
