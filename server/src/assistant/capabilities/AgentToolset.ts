/**
 * Every tool the agent may call, as capabilities, behind the interface
 * AssistantService already uses (definitions / definition / isServerTool /
 * isClientTool / runServerTool). Order is the order capabilities are given,
 * which is what the model sees.
 */
import type { AssistantToolDefinition } from '@runhq/server-protocol';
import type { AssistantCaller, AssistantWorkspaceReads, ServerToolResult } from '../AssistantToolRegistry.js';
import type { ToolContext } from '../modules/types.js';
import { invokeCapability } from './pipeline.js';
import type { Capability } from './types.js';

export interface ToolsetBase {
  reads: AssistantWorkspaceReads;
  serverId: string;
}

export class AgentToolset {
  private readonly byName = new Map<string, Capability>();

  constructor(capabilities: readonly Capability[], private readonly base: ToolsetBase) {
    for (const cap of capabilities) {
      if (this.byName.has(cap.name)) throw new Error(`Assistant tool "${cap.name}" is registered twice`);
      this.byName.set(cap.name, cap);
    }
  }

  capabilities(): readonly Capability[] {
    return [...this.byName.values()];
  }

  /** What the model is offered. Unattended: no `never` capability, which also removes every browser-only tool. */
  definitions(opts?: { unattended?: boolean }): AssistantToolDefinition[] {
    const unattended = opts?.unattended === true;
    return [...this.byName.values()]
      .filter((c) => !c.hidden && !(unattended && c.unattended === 'never'))
      .map((c) => c.definition);
  }

  definition(name: string): AssistantToolDefinition | undefined {
    return this.byName.get(name)?.definition;
  }

  isServerTool(name: string): boolean {
    return this.byName.get(name)?.execution.where === 'host';
  }

  isClientTool(name: string): boolean {
    return this.byName.get(name)?.execution.where === 'browser';
  }

  async runServerTool(
    name: string,
    input: Record<string, unknown>,
    caller: AssistantCaller,
    authToken: string | null,
    channelId: string | null = null,
    unattended = false,
  ): Promise<ServerToolResult> {
    const cap = this.byName.get(name);
    if (!cap || cap.execution.where !== 'host') return { ok: false, result: { error: `Unknown tool ${name}` }, summary: `Unknown tool ${name}` };
    const ctx: ToolContext = { caller, authToken, channelId, unattended, reads: this.base.reads, serverId: this.base.serverId };
    return invokeCapability(cap, input, ctx);
  }
}
