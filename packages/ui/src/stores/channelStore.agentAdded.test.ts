/**
 * `channel:agent_added` used to arrive once per LINK, carrying the whole agent
 * channel object each time. Creating a job on the dogfood workspace auto-links
 * its agent into every chat channel: 1,001 frames (~1.4 MB) per connected
 * client, each one a Map copy + store update. The server now sends the link SET
 * as one frame of ids; this pins the store's handling of both shapes.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { Channel } from '@runhq/server-protocol';
import { useChannelStore } from './channelStore';

function ch(partial: Partial<Channel> & { id: string }): Channel {
  return {
    serverId: 's1', name: partial.id, description: null, type: 'chat',
    enabledFeatures: [], previewUrl: null, isPrivate: false, projectId: 'p1',
    categoryId: null, sortOrder: 0, createdBy: null, createdByName: null,
    createdAt: '', updatedAt: '', agentConfig: null, agentRuntime: null,
    todoConfig: null, ...partial,
  } as Channel;
}

/** A `window.server` whose every `on*` records its handler; everything else is a no-op. */
function installEventCapture() {
  const handlers = new Map<string, (data: any) => void>();
  const namespace = (ns: string) => new Proxy({}, {
    get: (_t, method: string) => (arg: any) => {
      if (method.startsWith('on')) { handlers.set(`${ns}.${method}`, arg); return () => {}; }
      return undefined;
    },
  });
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = new Proxy({}, { get: (_t, ns: string) => namespace(ns) });
  return handlers;
}

describe('channelStore ← channel:agent_added', () => {
  const chats = Array.from({ length: 5 }, (_, i) => ch({ id: `chat_${i}`, enabledFeatures: ['chat', 'agents'] }));
  const agents = Array.from({ length: 3 }, (_, i) => ch({ id: `agent_${i}`, enabledFeatures: ['agent'] }));
  let emit: (data: any) => void;

  beforeEach(() => {
    const handlers = installEventCapture();
    // setupListeners runs once per module; re-arm it for each test.
    useChannelStore.getState().setupListeners();
    emit = handlers.get('channels.onAgentAdded') ?? emit;
    expect(emit).toBeTypeOf('function');
    useChannelStore.setState({
      channels: new Map([...chats, ...agents].map((c) => [c.id, c])),
      // Members are only tracked for channels the user has opened: two here.
      channelAgents: new Map([['chat_0', [agents[0]]], ['chat_1', []]]),
    });
  });

  it('applies a whole link set — new agent into every chat — from one id-only frame', () => {
    const sets = vi.fn();
    const unsub = useChannelStore.subscribe(sets);
    emit({ channelIds: chats.map((c) => c.id), agentChannelIds: ['agent_2'] });
    unsub();
    const members = useChannelStore.getState().channelAgents;
    expect(members.get('chat_0')!.map((a) => a.id)).toEqual(['agent_0', 'agent_2']);
    expect(members.get('chat_1')!.map((a) => a.id)).toEqual(['agent_2']);
    // Unopened channels stay unloaded (they fetch the full list when opened)…
    expect(members.has('chat_2')).toBe(false);
    // …and the whole set cost ONE store update, not one per link.
    expect(sets).toHaveBeenCalledTimes(1);
  });

  it('applies a new chat channel linked to every agent, in one frame', () => {
    useChannelStore.setState({ channelAgents: new Map([['chat_4', []]]) });
    emit({ channelIds: ['chat_4'], agentChannelIds: agents.map((a) => a.id) });
    expect(useChannelStore.getState().channelAgents.get('chat_4')!.map((a) => a.id)).toEqual(['agent_0', 'agent_1', 'agent_2']);
  });

  it('is idempotent and does not write the store when nothing changes', () => {
    const sets = vi.fn();
    const unsub = useChannelStore.subscribe(sets);
    emit({ channelIds: ['chat_0'], agentChannelIds: ['agent_0'] }); // already a member
    emit({ channelIds: ['chat_3'], agentChannelIds: ['agent_1'] }); // not loaded
    unsub();
    expect(sets).not.toHaveBeenCalled();
  });

  it('still accepts the per-link shape older servers send, object included', () => {
    const fresh = ch({ id: 'agent_new', enabledFeatures: ['agent'] });
    emit({ channelId: 'chat_0', agentChannel: fresh });
    expect(useChannelStore.getState().channelAgents.get('chat_0')!.map((a) => a.id)).toEqual(['agent_0', 'agent_new']);
  });
});
