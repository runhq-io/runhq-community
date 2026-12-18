/**
 * Runnable Tools Module
 *
 * Converts our tool definitions into runnable tools compatible with
 * the Anthropic SDK's BetaRunnableTool pattern.
 *
 * Each tool has:
 * - name, description, input_schema (from AGENT_TOOLS)
 * - parse: validates and returns input
 * - run: executes the tool via the ToolExecutor
 */

import type { Tool } from './tools.js';
import type { ToolExecutor, ToolResult } from './ToolExecutor.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Result content that can be returned from a tool run.
 * Matches Anthropic's BetaToolResultContentBlockParam.
 */
export interface ToolResultContentBlock {
  type: 'text' | 'image';
  text?: string;
  source?: {
    type: 'base64';
    media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
    data: string;
  };
}

/**
 * A runnable tool that can be executed by a ToolRunner.
 * Compatible with Anthropic's BetaRunnableTool type.
 */
export interface RunnableTool<Input = Record<string, unknown>> {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  /**
   * Parse and validate the input from Claude's tool_use block.
   * @param content - Raw input from Claude
   * @returns Parsed and validated input
   */
  parse: (content: unknown) => Input;
  /**
   * Execute the tool with the given input.
   * @param args - Validated input from parse()
   * @returns String result or array of content blocks
   */
  run: (args: Input) => Promise<string | ToolResultContentBlock[]>;
}

/**
 * Context passed to tool execution, containing the executor and callbacks.
 */
export interface ToolRunContext {
  executor: ToolExecutor;
  onToolStart?: (toolName: string, input: Record<string, unknown>) => void;
  onToolEnd?: (toolName: string, result: ToolResult) => void;
}

// ============================================================================
// Tool Result Formatting
// ============================================================================

/**
 * Format a ToolResult into a string or content blocks for the API.
 * This matches the formatting in ToolAgentLoop.formatToolResult().
 */
function formatToolResult(result: ToolResult): string {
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

// ============================================================================
// Runnable Tool Factory
// ============================================================================

/**
 * Create a runnable tool from a tool definition and execution context.
 */
export function createRunnableTool(
  tool: Tool,
  context: ToolRunContext
): RunnableTool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.input_schema,

    parse(content: unknown): Record<string, unknown> {
      // Basic validation - ensure content is an object
      if (content === null || content === undefined) {
        return {};
      }
      if (typeof content !== 'object' || Array.isArray(content)) {
        throw new Error(`Invalid tool input: expected object, got ${typeof content}`);
      }
      return content as Record<string, unknown>;
    },

    async run(args: Record<string, unknown>): Promise<string | ToolResultContentBlock[]> {
      // Notify tool start
      context.onToolStart?.(tool.name, args);

      // Execute the tool
      const result = await context.executor.execute(tool.name, args);

      // Notify tool end
      context.onToolEnd?.(tool.name, result);

      // Return formatted text result
      return formatToolResult(result);
    },
  };
}

/**
 * Create runnable tools from an array of tool definitions.
 */
export function createRunnableTools(
  tools: Tool[],
  context: ToolRunContext
): RunnableTool[] {
  return tools.map((tool) => createRunnableTool(tool, context));
}

// ============================================================================
// Exports
// ============================================================================

export { formatToolResult };
