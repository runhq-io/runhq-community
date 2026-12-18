import type {
  OperatorTool,
  OperatorToolContext,
  OperatorServices,
  ToolDefinition,
  ToolResult,
} from './tools/ToolDefinition.js';

/**
 * MCP-shaped Operator tool catalog (D18). Holds an in-memory registry of
 * tool implementations keyed by `definition.name` and exposes:
 *
 *   - {@link list}: the Anthropic-shaped tool definitions to attach to a
 *     `messages.create` request,
 *   - {@link dispatchAnthropicToolUse}: a single chokepoint that authorizes
 *     and executes one `tool_use` content block from a streaming response,
 *     returning the matching `tool_result` payload.
 *
 * Authorization runs synchronously **before** any I/O so a denied call costs
 * nothing beyond a Map lookup. Implementation errors are caught here so the
 * model never observes a thrown exception — every dispatch yields a typed
 * `ToolResult`, success or failure.
 */
export class OperatorToolRegistry {
  private readonly byName = new Map<string, OperatorTool>();

  constructor(private readonly services: OperatorServices) {}

  /**
   * Register a tool. Duplicate names throw — the registry is the single
   * source of truth and silent overrides would mask bugs in wiring.
   */
  register(tool: OperatorTool): void {
    const name = tool.definition.name;
    if (this.byName.has(name)) {
      throw new Error(`OperatorToolRegistry: tool already registered: ${name}`);
    }
    this.byName.set(name, tool);
  }

  /**
   * Returns the MCP-shaped tool definitions exposed to the model on this
   * turn. The `ctx` argument is reserved for future scoping (e.g. hide
   * mutation tools when the caller lacks `manage_workflow`); M5 returns
   * every registered tool because the read-only set is uniformly gated by
   * `interact_agent`.
   */
  list(_ctx: OperatorToolContext): ToolDefinition[] {
    return Array.from(this.byName.values()).map((t) => t.definition);
  }

  /**
   * Dispatch a single Anthropic `tool_use` content block. The block carries
   * the tool name, the model-supplied input, and a UUID `id` we echo back
   * on the matching `tool_result`.
   *
   * Failure paths surface as `{ ok: false, error: ... }`:
   *   - `unknown_tool`: the model called a name not in the registry,
   *   - `forbidden`:    the tool's `authorize` predicate returned a denial
   *                     reason,
   *   - `internal`:     `execute` threw — the message is included in
   *                     `details.message` so the model can recover.
   *
   * Successful executions return the tool's own `ToolResult` verbatim.
   */
  async dispatchAnthropicToolUse(
    block: { id: string; name: string; input: unknown },
    ctx: OperatorToolContext,
  ): Promise<{ toolUseId: string; result: ToolResult }> {
    const tool = this.byName.get(block.name);
    if (!tool) {
      return {
        toolUseId: block.id,
        result: { ok: false, error: 'unknown_tool', details: { name: block.name } },
      };
    }
    let denial: string | null;
    try {
      denial = tool.authorize(block.input, ctx, this.services);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        toolUseId: block.id,
        result: { ok: false, error: 'internal', details: { message } },
      };
    }
    if (denial !== null) {
      return {
        toolUseId: block.id,
        result: { ok: false, error: 'forbidden', details: { reason: denial } },
      };
    }
    try {
      const result = await tool.execute(block.input, ctx, this.services);
      return { toolUseId: block.id, result };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        toolUseId: block.id,
        result: { ok: false, error: 'internal', details: { message } },
      };
    }
  }
}
