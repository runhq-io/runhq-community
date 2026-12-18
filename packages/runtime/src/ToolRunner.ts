/**
 * Tool Runner - Agentic Loop Implementation
 *
 * This module implements an agentic loop pattern similar to Anthropic's
 * BetaToolRunner, but designed to work with our cloud API proxy.
 *
 * Key features:
 * - Automatic tool execution loop until completion
 * - Proper tool_choice handling to prevent hallucination
 * - Event emissions for UI updates
 * - Support for pause/resume via control tools (ask_user, task_complete)
 */

import { EventEmitter } from 'events';
import type { RunnableTool, ToolResultContentBlock } from './RunnableTools.js';
import type { ToolResult } from './ToolExecutor.js';

// ============================================================================
// Types
// ============================================================================

export interface Message {
  role: 'user' | 'assistant';
  content: string | ContentBlock[];
}

export interface ContentBlock {
  type: 'text' | 'image' | 'tool_use' | 'tool_result' | 'server_tool_use' | 'web_search_tool_result' | 'thinking';
  text?: string;
  /** Content of a `thinking` block (Anthropic extended-thinking). */
  thinking?: string;
  source?: { type: 'base64'; media_type: string; data: string };
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | ContentBlock[];
  is_error?: boolean;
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

/**
 * API client interface for making Claude API calls.
 * This abstracts the actual HTTP calls to allow for different backends.
 */
export interface ClaudeApiClient {
  createMessage(params: {
    system: string;
    messages: Message[];
    tools: Array<{
      name: string;
      description: string;
      input_schema: {
        type: 'object';
        properties: Record<string, unknown>;
        required?: string[];
      };
    }>;
    maxTokens: number;
    toolChoice?: 'auto' | 'any' | { type: 'tool'; name: string };
  }): Promise<ClaudeResponse>;
}

/**
 * Configuration for the ToolRunner.
 */
export interface ToolRunnerConfig {
  /** System prompt to send with each request */
  systemPrompt: string;
  /** Maximum iterations (API calls) before stopping */
  maxIterations?: number;
  /** Maximum tokens per response */
  maxTokens?: number;
}

/**
 * Events emitted by the ToolRunner.
 */
export interface ToolRunnerEvents {
  /** Emitted when Claude sends a text response (thinking/reasoning before tools) */
  'thinking': (text: string, costInfo?: { costCents: number; balanceCents: number }) => void;
  /** Emitted when Claude sends a final text response (no tool calls) */
  'response': (text: string, costInfo?: { costCents: number; balanceCents: number }) => void;
  /** Emitted with cost info after each API call */
  'cost': (costInfo: { costCents: number; balanceCents: number }) => void;
  /** Emitted when a tool is about to be executed */
  'tool:start': (toolCall: ToolCall) => void;
  /** Emitted when a tool finishes execution */
  'tool:end': (toolCall: ToolCall, result: ToolResult) => void;
  /** Emitted when Claude's built-in server tools are used */
  'server_tool': (toolName: string, input: Record<string, unknown>, result: unknown) => void;
  /** Emitted when the loop pauses (ask_user, ask_choice, credentials) */
  'pause': (reason: PauseReason) => void;
  /** Emitted when the task is complete */
  'complete': (summary: string) => void;
  /** Emitted on error */
  'error': (error: string) => void;
}

export type PauseReason =
  | { type: 'ask_user'; question: string; reason?: string }
  | { type: 'ask_choice'; question: string; options: string[]; context?: string; allowCustom: boolean }
  | { type: 'worker_proposal'; workers: Array<{ name: string; jobTitle: string; description: string; instructions: string }>; context?: string }
  | { type: 'task_complete'; summary: string }
  | { type: 'stop_chat'; reason: string };

/**
 * Result of running the tool loop.
 */
export type ToolRunnerResult =
  | { status: 'complete'; summary: string }
  | { status: 'paused'; reason: PauseReason }
  | { status: 'max_iterations'; lastMessage: Message | null }
  | { status: 'error'; error: string };

// ============================================================================
// Tool Runner Implementation
// ============================================================================

/**
 * ToolRunner manages the agentic loop between Claude and tools.
 *
 * Unlike Anthropic's BetaToolRunner which requires direct SDK access,
 * this implementation works with any ClaudeApiClient, including our
 * cloud API proxy.
 *
 * Usage:
 * ```typescript
 * const runner = new ToolRunner(client, tools, config);
 *
 * runner.on('thinking', (text) => console.log('Claude:', text));
 * runner.on('tool:start', (tool) => console.log('Running:', tool.name));
 *
 * const result = await runner.run(messages);
 * if (result.status === 'complete') {
 *   console.log('Done:', result.summary);
 * }
 * ```
 */
export class ToolRunner extends EventEmitter {
  private client: ClaudeApiClient;
  private tools: RunnableTool[];
  private toolMap: Map<string, RunnableTool>;
  private config: Required<ToolRunnerConfig>;

  private messages: Message[] = [];
  private iterationCount = 0;
  private stopped = false;
  private emittedTexts: Set<string> = new Set();

  constructor(
    client: ClaudeApiClient,
    tools: RunnableTool[],
    config: ToolRunnerConfig
  ) {
    super();
    this.client = client;
    this.tools = tools;
    this.toolMap = new Map(tools.map((t) => [t.name, t]));
    this.config = {
      systemPrompt: config.systemPrompt,
      maxIterations: config.maxIterations ?? 100,
      maxTokens: config.maxTokens ?? 4096,
    };
  }

  /**
   * Run the tool loop until completion, pause, or max iterations.
   *
   * @param initialMessages - Starting conversation messages
   * @returns Result indicating how the loop ended
   */
  async run(initialMessages: Message[]): Promise<ToolRunnerResult> {
    this.messages = [...initialMessages];
    this.iterationCount = 0;
    this.stopped = false;
    this.emittedTexts.clear();

    try {
      while (!this.stopped && this.iterationCount < this.config.maxIterations) {
        this.iterationCount++;

        // Make API call
        const response = await this.client.createMessage({
          system: this.config.systemPrompt,
          messages: this.messages,
          tools: this.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.input_schema,
          })),
          maxTokens: this.config.maxTokens,
          // Use 'auto' to let Claude decide when to use tools vs respond
          // The key to preventing hallucination is proper tool result formatting
          toolChoice: 'auto',
        });

        // Process the response
        const result = await this.processResponse(response);

        if (result) {
          return result;
        }
      }

      // Reached max iterations
      return {
        status: 'max_iterations',
        lastMessage: this.messages[this.messages.length - 1] || null,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.emit('error', errorMessage);
      return { status: 'error', error: errorMessage };
    }
  }

  /**
   * Resume the loop after a pause with user input.
   *
   * @param userInput - The user's response to the pause
   * @returns Result of continuing the loop
   */
  async resume(userInput: string): Promise<ToolRunnerResult> {
    this.emittedTexts.clear();
    this.messages.push({ role: 'user', content: userInput });
    this.stopped = false;

    return this.continueLoop();
  }

  /**
   * Stop the loop gracefully.
   */
  stop(): void {
    this.stopped = true;
  }

  /**
   * Get the current messages in the conversation.
   */
  getMessages(): Message[] {
    return [...this.messages];
  }

  // ==========================================================================
  // Private Methods
  // ==========================================================================

  private async continueLoop(): Promise<ToolRunnerResult> {
    try {
      while (!this.stopped && this.iterationCount < this.config.maxIterations) {
        this.iterationCount++;

        const response = await this.client.createMessage({
          system: this.config.systemPrompt,
          messages: this.messages,
          tools: this.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.input_schema,
          })),
          maxTokens: this.config.maxTokens,
          toolChoice: 'auto',
        });

        const result = await this.processResponse(response);
        if (result) {
          return result;
        }
      }

      return {
        status: 'max_iterations',
        lastMessage: this.messages[this.messages.length - 1] || null,
      };
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.emit('error', errorMessage);
      return { status: 'error', error: errorMessage };
    }
  }

  private async processResponse(response: ClaudeResponse): Promise<ToolRunnerResult | null> {
    const costInfo = response.costCents !== undefined
      ? { costCents: response.costCents, balanceCents: response.balanceCents ?? 0 }
      : undefined;

    if (costInfo) {
      this.emit('cost', costInfo);
    }

    // Extract text and tool calls from response
    const textBlocks: string[] = [];
    const toolCalls: ToolCall[] = [];
    const serverToolUses = new Map<string, { name: string; input: Record<string, unknown> }>();

    for (const block of response.content) {
      if (block.type === 'text' && block.text) {
        textBlocks.push(block.text);
      } else if (block.type === 'tool_use' && block.id && block.name) {
        toolCalls.push({
          id: block.id,
          name: block.name,
          input: (block.input || {}) as Record<string, unknown>,
        });
      } else if (block.type === 'server_tool_use' && block.id && block.name) {
        serverToolUses.set(block.id, {
          name: block.name,
          input: (block.input || {}) as Record<string, unknown>,
        });
      } else if (block.type === 'web_search_tool_result' && block.tool_use_id) {
        const serverTool = serverToolUses.get(block.tool_use_id);
        if (serverTool) {
          this.emit('server_tool', serverTool.name, serverTool.input, block.content);
        }
      }
    }

    // Deduplicate tool calls and text blocks
    const seenToolCalls = new Set<string>();
    const deduplicatedToolCalls = toolCalls.filter((tc) => {
      const key = `${tc.name}:${JSON.stringify(tc.input)}`;
      if (seenToolCalls.has(key)) return false;
      seenToolCalls.add(key);
      return true;
    });

    const deduplicatedTextBlocks = textBlocks.filter(
      (text, index, arr) => index === 0 || text !== arr[index - 1]
    );

    // Process based on response type
    if (deduplicatedToolCalls.length > 0) {
      // Emit thinking text if present
      if (deduplicatedTextBlocks.length > 0) {
        const text = deduplicatedTextBlocks.join('\n');
        const normalized = text.trim().replace(/\s+/g, ' ');
        if (!this.emittedTexts.has(normalized)) {
          this.emittedTexts.add(normalized);
          this.emit('thinking', text, costInfo);
        }
      }

      // Add assistant message to conversation
      this.messages.push({
        role: 'assistant',
        content: response.content,
      });

      // Execute tools and collect results
      const toolResults = await this.executeTools(deduplicatedToolCalls);

      // Check for pause/complete conditions
      for (const { toolCall, result } of toolResults) {
        if (toolCall.name === 'task_complete' && result.completed) {
          const summary = result.summary || 'Task completed';
          this.emit('complete', summary);
          return { status: 'complete', summary };
        }

        if (toolCall.name === 'ask_user' && result.waitingForUser) {
          const pauseReason: PauseReason = {
            type: 'ask_user',
            question: toolCall.input.question as string,
            reason: toolCall.input.reason as string | undefined,
          };
          this.emit('pause', pauseReason);
          return { status: 'paused', reason: pauseReason };
        }

        if (toolCall.name === 'ask_choice' && result.choiceRequest) {
          const pauseReason: PauseReason = {
            type: 'ask_choice',
            question: result.choiceRequest.question,
            options: result.choiceRequest.options,
            context: result.choiceRequest.context,
            allowCustom: result.choiceRequest.allowCustom,
          };
          this.emit('pause', pauseReason);
          return { status: 'paused', reason: pauseReason };
        }

        if (toolCall.name === 'propose_workers' && result.workerProposalRequest) {
          const pauseReason: PauseReason = {
            type: 'worker_proposal',
            workers: result.workerProposalRequest.workers,
            context: result.workerProposalRequest.context,
          };
          this.emit('pause', pauseReason);
          return { status: 'paused', reason: pauseReason };
        }

      }

      // Add tool results to conversation
      const toolResultBlocks: ContentBlock[] = toolResults.map(({ toolCall, formatted }) => ({
        type: 'tool_result' as const,
        tool_use_id: toolCall.id,
        content: formatted,
        is_error: false,
      }));

      this.messages.push({
        role: 'user',
        content: toolResultBlocks,
      });

      // Continue the loop
      return null;
    } else if (response.stop_reason === 'end_turn') {
      // No tool calls, Claude is responding directly
      const text = deduplicatedTextBlocks.join('\n');

      if (text) {
        const normalized = text.trim().replace(/\s+/g, ' ');
        if (!this.emittedTexts.has(normalized)) {
          this.emittedTexts.add(normalized);
          this.emit('response', text, costInfo);
        }
        this.messages.push({
          role: 'assistant',
          content: text,
        });
      }

      // Pause to wait for user input
      const pauseReason: PauseReason = {
        type: 'ask_user',
        question: '',
        reason: undefined,
      };
      this.emit('pause', pauseReason);
      return { status: 'paused', reason: pauseReason };
    }

    return null;
  }

  private async executeTools(
    toolCalls: ToolCall[]
  ): Promise<Array<{ toolCall: ToolCall; result: ToolResult; formatted: string }>> {
    const results: Array<{ toolCall: ToolCall; result: ToolResult; formatted: string }> = [];

    for (const toolCall of toolCalls) {
      if (this.stopped) {
        results.push({
          toolCall,
          result: { success: false, error: 'Execution stopped by user' },
          formatted: '[FAILED] Execution stopped by user',
        });
        continue;
      }

      const tool = this.toolMap.get(toolCall.name);
      if (!tool) {
        results.push({
          toolCall,
          result: { success: false, error: `Unknown tool: ${toolCall.name}` },
          formatted: `[FAILED] Unknown tool: ${toolCall.name}`,
        });
        continue;
      }

      this.emit('tool:start', toolCall);

      try {
        const parsedInput = tool.parse(toolCall.input);
        const runResult = await tool.run(parsedInput);

        // Extract ToolResult from the run function
        // The run function returns formatted string/content, but we need the raw result
        // for pause detection. We'll reconstruct a partial result from the formatted output.
        const result: ToolResult = { success: true };
        let formatted: string;

        if (typeof runResult === 'string') {
          formatted = runResult;
          // Parse success/failure from formatted output
          if (runResult.startsWith('[FAILED]')) {
            result.success = false;
            result.error = runResult.replace('[FAILED] ', '');
          }
          // Check for special markers
          if (runResult.includes('Task marked complete:')) {
            result.completed = true;
            result.summary = toolCall.input.summary as string;
          }
          if (runResult.includes('Waiting for user response.')) {
            result.waitingForUser = true;
          }
        } else {
          // Content blocks - extract text
          formatted = runResult
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map((b) => b.text)
            .join('\n');
        }

        // Also check tool-specific result properties
        if (toolCall.name === 'task_complete') {
          result.completed = true;
          result.summary = toolCall.input.summary as string;
        }
        if (toolCall.name === 'ask_user') {
          result.waitingForUser = true;
        }
        if (toolCall.name === 'ask_choice') {
          result.choiceRequest = {
            question: toolCall.input.question as string,
            options: toolCall.input.options as string[],
            context: toolCall.input.context as string | undefined,
            allowCustom: toolCall.input.allowCustom !== false,
          };
        }
        if (toolCall.name === 'propose_workers') {
          result.workerProposalRequest = {
            workers: toolCall.input.workers as Array<{ name: string; jobTitle: string; description: string; instructions: string }>,
            context: toolCall.input.context as string | undefined,
          };
        }

        this.emit('tool:end', toolCall, result);
        results.push({ toolCall, result, formatted });
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const result: ToolResult = { success: false, error: errorMessage };
        const formatted = `[FAILED] ${errorMessage}`;
        this.emit('tool:end', toolCall, result);
        results.push({ toolCall, result, formatted });
      }
    }

    return results;
  }

}

// ============================================================================
// Exports
// ============================================================================

export type {
  RunnableTool,
  ToolResultContentBlock,
} from './RunnableTools.js';
