import { describe, it, expect } from 'vitest';
import { z } from 'zod/v4';
import { ASSISTANT_CLIENT_TOOLS, ASSISTANT_UNATTENDED_TOOL_NAMES, READ_TOOL, UNATTENDED_TOOL_REFUSAL } from '@runhq/server-protocol';
import type { ServerTool } from '../modules/types.js';
import { fromClientTool, fromServerTool } from './adapters.js';
import { AgentToolset } from './AgentToolset.js';
import { defineCapability } from './defineCapability.js';
import { AssistantToolRegistry, transcriptLine } from '../AssistantToolRegistry.js';

const base = { reads: {} as never, serverId: 's1' };
const caller = { userId: 'u1', userName: 'Ada', isOwner: false };

const approval: ServerTool = {
  definition: { name: 'approve_it', label: 'Approving', annotations: READ_TOOL, description: 'Approves a thing; needs a person.', input_schema: { type: 'object', properties: {} } },
  attendedOnly: true,
  run: async (_i, c) => ({ ok: true, result: { channel: c.channelId, unattended: c.unattended }, summary: 'Approved' }),
};
const native = defineCapability({
  name: 'list_widgets', group: 'tasks', kind: 'read', label: 'Listing widgets', description: 'Widgets of the project, for toolset tests.',
  input: z.object({}), output: z.object({ n: z.number() }), guards: { none: 'test' },
  run: async () => ({ ok: true as const, result: { n: 1 }, summary: 'Listed' }),
});

function toolset(extra: ReturnType<typeof fromServerTool>[] = []) {
  return new AgentToolset([fromServerTool(approval, 'automations'), native, ...extra, ...ASSISTANT_CLIENT_TOOLS.map(fromClientTool)], base);
}

describe('AgentToolset', () => {
  it('lists server tools, then native capabilities, then browser tools', () => {
    const names = toolset().definitions().map((d) => d.name);
    expect(names.slice(0, 2)).toEqual(['approve_it', 'list_widgets']);
    expect(names.slice(2)).toEqual(ASSISTANT_CLIENT_TOOLS.map((t) => t.name));
  });

  it('unattended: drops attended-only tools and every browser tool outside the unattended set', () => {
    const names = toolset().definitions({ unattended: true }).map((d) => d.name);
    expect(names).not.toContain('approve_it');
    expect(names).toContain('list_widgets');
    expect(names.filter((n) => ASSISTANT_CLIENT_TOOLS.some((t) => t.name === n))).toEqual(
      ASSISTANT_CLIENT_TOOLS.filter((t) => ASSISTANT_UNATTENDED_TOOL_NAMES.has(t.name)).map((t) => t.name));
  });

  it('routes by where a capability runs', () => {
    const t = toolset();
    expect(t.isServerTool('approve_it')).toBe(true);
    expect(t.isServerTool('navigate')).toBe(false);
    expect(t.isClientTool('navigate')).toBe(true);
    expect(t.isClientTool('approve_it')).toBe(false);
  });

  it('runs an adapted tool with today’s context and today’s unattended refusal', async () => {
    const t = toolset();
    expect(await t.runServerTool('approve_it', {}, caller, 'tok', 'room1', false)).toEqual({ ok: true, result: { channel: 'room1', unattended: false }, summary: 'Approved' });
    expect(await t.runServerTool('approve_it', {}, caller, null, null, true)).toEqual({ ok: false, result: { error: UNATTENDED_TOOL_REFUSAL }, summary: 'Approving needs a person' });
  });

  it('keeps a hidden capability callable but unlisted', async () => {
    const hidden = fromServerTool({ ...approval, attendedOnly: undefined, definition: { ...approval.definition, name: 'old_name' } }, 'chats', { hidden: true });
    const t = toolset([hidden]);
    expect(t.definitions().map((d) => d.name)).not.toContain('old_name');
    expect(t.isServerTool('old_name')).toBe(true);
    expect((await t.runServerTool('old_name', {}, caller, null)).ok).toBe(true);
  });

  it('refuses two capabilities with one name, at construction', () => {
    expect(() => new AgentToolset([native, native], base)).toThrow('Assistant tool "list_widgets" is registered twice');
  });

  it('answers an unknown name as today', async () => {
    expect(await toolset().runServerTool('nope', {}, caller, null)).toEqual({ ok: false, result: { error: 'Unknown tool nope' }, summary: 'Unknown tool nope' });
  });

  it('answers a browser tool\'s name as unknown — it never runs here', async () => {
    expect(await toolset().runServerTool('navigate', {}, caller, null)).toEqual({ ok: false, result: { error: 'Unknown tool navigate' }, summary: 'Unknown tool navigate' });
  });

  it('a replayed read_room_messages still runs and returns today’s shape (Review Focus 1)', async () => {
    const m = { id: 'm1', channelId: 'room1', userId: 'u1', userName: 'Ada', content: 'hi', createdAt: '2026-09-25T10:00:00Z' } as never;
    const reads = {
      serverName: () => 's', listProjects: () => [], getProject: () => null, listTasks: async () => [], listJobs: () => [],
      getChannel: (id: string) => (id === 'room1' ? ({ id, name: 'agent-chat' } as never) : null),
      roomMessages: () => [m], memberName: () => 'Ada', hasServerPermission: () => true, hasChannelPermission: () => true,
    };
    const registry = new AssistantToolRegistry(reads, { serverId: 's', modules: [] });
    expect(registry.definitions().map((d) => d.name)).not.toContain('read_room_messages');
    const r = await registry.runServerTool('read_room_messages', { channelId: 'room1' }, caller, null);
    expect(r).toEqual({ ok: true, result: { room: 'agent-chat', messages: [transcriptLine(m, () => 'Ada')] }, summary: 'Read 1 message from #agent-chat' });
  });
});
