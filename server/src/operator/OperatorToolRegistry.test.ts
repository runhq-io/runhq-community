import { describe, it, expect, vi } from 'vitest';
import { OperatorToolRegistry } from './OperatorToolRegistry.js';
import type {
  OperatorTool,
  OperatorToolContext,
  OperatorServices,
  ToolDefinition,
  ToolResult,
} from './tools/ToolDefinition.js';

function makeTool(
  name: string,
  overrides: Partial<{
    authorize: (args: unknown) => string | null;
    execute: (args: unknown) => Promise<ToolResult>;
    description: string;
  }> = {},
): OperatorTool {
  const definition: ToolDefinition = {
    name,
    description: overrides.description ?? `tool ${name}`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  };
  return {
    definition,
    authorize: (args, _ctx, _services) =>
      overrides.authorize ? overrides.authorize(args) : null,
    execute: async (args, _ctx, _services) =>
      overrides.execute ? overrides.execute(args) : { ok: true, result: { name, args } },
  };
}

const services = {} as OperatorServices;
const ctx: OperatorToolContext = {
  channelId: 'ch_1',
  workflowId: 'wf_1',
  turnId: 'turn_1',
  callerId: 'user_1',
};

describe('OperatorToolRegistry', () => {
  describe('register', () => {
    it('rejects duplicate tool names', () => {
      const reg = new OperatorToolRegistry(services);
      reg.register(makeTool('graph_inspect'));
      expect(() => reg.register(makeTool('graph_inspect'))).toThrow(
        /already registered: graph_inspect/,
      );
    });

    it('accepts distinct tool names', () => {
      const reg = new OperatorToolRegistry(services);
      reg.register(makeTool('a'));
      reg.register(makeTool('b'));
      expect(reg.list(ctx).map((d) => d.name)).toEqual(['a', 'b']);
    });
  });

  describe('list', () => {
    it('returns MCP-shaped definitions for every registered tool', () => {
      const reg = new OperatorToolRegistry(services);
      reg.register(makeTool('alpha', { description: 'alpha tool' }));
      reg.register(makeTool('beta', { description: 'beta tool' }));
      const defs = reg.list(ctx);
      expect(defs).toHaveLength(2);
      for (const d of defs) {
        expect(d).toHaveProperty('name');
        expect(d).toHaveProperty('description');
        expect(d.input_schema).toMatchObject({ type: 'object', properties: {} });
      }
    });
  });

  describe('dispatchAnthropicToolUse', () => {
    it('returns unknown_tool for an unregistered name', async () => {
      const reg = new OperatorToolRegistry(services);
      const out = await reg.dispatchAnthropicToolUse(
        { id: 'tu_1', name: 'nope', input: {} },
        ctx,
      );
      expect(out.toolUseId).toBe('tu_1');
      expect(out.result).toEqual({
        ok: false,
        error: 'unknown_tool',
        details: { name: 'nope' },
      });
    });

    it('returns forbidden when authorize returns a denial reason', async () => {
      const reg = new OperatorToolRegistry(services);
      reg.register(
        makeTool('locked', {
          authorize: () => 'no_permission',
        }),
      );
      const out = await reg.dispatchAnthropicToolUse(
        { id: 'tu_2', name: 'locked', input: {} },
        ctx,
      );
      expect(out.result).toEqual({
        ok: false,
        error: 'forbidden',
        details: { reason: 'no_permission' },
      });
    });

    it('catches an execute throw and surfaces it as { ok:false, error:internal }', async () => {
      const reg = new OperatorToolRegistry(services);
      reg.register(
        makeTool('boom', {
          execute: async () => {
            throw new Error('kaboom');
          },
        }),
      );
      const out = await reg.dispatchAnthropicToolUse(
        { id: 'tu_3', name: 'boom', input: {} },
        ctx,
      );
      expect(out.result).toEqual({
        ok: false,
        error: 'internal',
        details: { message: 'kaboom' },
      });
    });

    it('catches an authorize throw and surfaces it as { ok:false, error:internal }', async () => {
      const reg = new OperatorToolRegistry(services);
      reg.register(
        makeTool('explode_authz', {
          authorize: () => {
            throw new Error('authz failure');
          },
        }),
      );
      const out = await reg.dispatchAnthropicToolUse(
        { id: 'tu_4', name: 'explode_authz', input: {} },
        ctx,
      );
      expect(out.result.ok).toBe(false);
      if (!out.result.ok) {
        expect(out.result.error).toBe('internal');
        expect(out.result.details).toMatchObject({ message: 'authz failure' });
      }
    });

    it('returns the tool ToolResult on the success path', async () => {
      const reg = new OperatorToolRegistry(services);
      const execute = vi.fn(async (args: unknown) => ({
        ok: true as const,
        result: { echoed: args },
      }));
      reg.register(makeTool('echo', { execute }));
      const out = await reg.dispatchAnthropicToolUse(
        { id: 'tu_5', name: 'echo', input: { hello: 'world' } },
        ctx,
      );
      expect(execute).toHaveBeenCalledOnce();
      expect(out.toolUseId).toBe('tu_5');
      expect(out.result).toEqual({
        ok: true,
        result: { echoed: { hello: 'world' } },
      });
    });

    it('passes ctx and services through to execute', async () => {
      const myServices: OperatorServices = { tag: 'svc' } as unknown as OperatorServices;
      const reg = new OperatorToolRegistry(myServices);
      const execute = vi.fn(async () => ({ ok: true as const, result: 'ok' }));
      const authorize = vi.fn(() => null);
      reg.register({
        definition: {
          name: 'introspect',
          description: 'check ctx/services pass-through',
          input_schema: { type: 'object', properties: {} },
        },
        authorize,
        execute,
      } satisfies OperatorTool);
      await reg.dispatchAnthropicToolUse(
        { id: 'tu_6', name: 'introspect', input: { x: 1 } },
        ctx,
      );
      expect(authorize).toHaveBeenCalledWith({ x: 1 }, ctx, myServices);
      expect(execute).toHaveBeenCalledWith({ x: 1 }, ctx, myServices);
    });
  });
});
