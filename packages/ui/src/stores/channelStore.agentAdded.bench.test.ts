/**
 * Not a regression test — an A/B measurement of what one job creation costs a
 * connected client at the dogfood workspace's scale (1,001 chat channels, all
 * opened at some point so their member lists are loaded). Old: 1,001 frames,
 * each carrying the agent object. New: one frame of ids.
 */
import { describe, it } from 'vitest';
import type { Channel } from '@runhq/server-protocol';
import { useChannelStore } from './channelStore';

function ch(partial: Partial<Channel> & { id: string }): Channel {
  return {
    serverId: 's1', name: partial.id, description: 'x'.repeat(200), type: 'chat',
    enabledFeatures: [], previewUrl: null, isPrivate: false, projectId: 'p1',
    categoryId: null, sortOrder: 0, createdBy: null, createdByName: null,
    createdAt: '2026-09-16T00:00:00Z', updatedAt: '2026-09-16T00:00:00Z',
    agentConfig: { runtime: 'claude-code', objective: 'y'.repeat(600), model: 'opus' } as any, agentRuntime: 'claude-code' as any,
    todoConfig: null, ...partial,
  } as Channel;
}

describe('channel:agent_added at workspace scale (measurement)', () => {
  it('old per-link frames vs one batched frame', () => {
    const handlers = new Map<string, (d: any) => void>();
    const ns = (n: string) => new Proxy({}, { get: (_t, m: string) => (arg: any) => { if (m.startsWith('on')) { handlers.set(`${n}.${m}`, arg); return () => {}; } } });
    (globalThis as any).window = (globalThis as any).window ?? {};
    (globalThis as any).window.server = new Proxy({}, { get: (_t, n: string) => ns(n) });
    useChannelStore.getState().setupListeners();
    const emit = handlers.get('channels.onAgentAdded')!;

    const CHATS = 1001;
    const chats = Array.from({ length: CHATS }, (_, i) => ch({ id: `chat_${i}`, enabledFeatures: ['chat', 'agents'] }));
    const agent = ch({ id: 'agent_new', enabledFeatures: ['agent'] });
    const seed = () => useChannelStore.setState({
      channels: new Map([...chats, agent].map((c) => [c.id, c])),
      channelAgents: new Map(chats.map((c) => [c.id, [] as Channel[]])),
    });
    let renders = 0;
    const unsub = useChannelStore.subscribe(() => { renders++; });

    // OLD wire format: one frame per link, agent object embedded.
    seed(); renders = 0;
    const oldFrames = chats.map((c) => JSON.stringify({ type: 'channel:agent_added', channelId: c.id, agentChannel: agent }));
    const oldBytes = oldFrames.reduce((n, f) => n + f.length, 0);
    let t0 = performance.now();
    for (const f of oldFrames) emit(JSON.parse(f));
    const oldMs = performance.now() - t0;
    const oldRenders = renders;

    // NEW wire format: one frame of ids.
    seed(); renders = 0;
    const newFrame = JSON.stringify({ type: 'channel:agent_added', channelIds: chats.map((c) => c.id), agentChannelIds: [agent.id] });
    t0 = performance.now();
    emit(JSON.parse(newFrame));
    const newMs = performance.now() - t0;
    unsub();
    const linked = [...useChannelStore.getState().channelAgents.values()].filter((l) => l.some((a) => a.id === agent.id)).length;
    console.log(`[agent_added @ ${CHATS} chats] OLD ${oldFrames.length} frames / ${(oldBytes / 1024).toFixed(0)} KB / ${oldRenders} store updates / ${oldMs.toFixed(1)} ms  →  NEW 1 frame / ${(newFrame.length / 1024).toFixed(1)} KB / ${renders} store update / ${newMs.toFixed(1)} ms (linked into ${linked})`);
  });
});
