// @vitest-environment jsdom
/**
 * `useChatChannelsForProjects` (@runhq/ui) — the pane's "every project's chat
 * rows at once". Tested from the client because @runhq/ui has no DOM test
 * runner, and the client is its consumer.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import type { Channel } from '@runhq/server-protocol';
import { useChannelStore, useJobStore, useChatChannelsForProjects, selectChatChannelsForProject } from '@runhq/ui';

function ch(partial: Partial<Channel> & { id: string }): Channel {
  return {
    serverId: 's1', name: partial.id, description: null, type: 'chat',
    enabledFeatures: [], previewUrl: null, isPrivate: false, projectId: 'p1',
    categoryId: null, sortOrder: 0, createdBy: null, createdByName: null,
    createdAt: '', updatedAt: '', agentConfig: null, agentRuntime: null,
    todoConfig: null, ...partial,
  } as Channel;
}

const CHANNELS = [
  ch({ id: 'a-general', projectId: 'a', sortOrder: 2 }),
  ch({ id: 'a-design', projectId: 'a', sortOrder: 1 }),
  ch({ id: 'a-todo', projectId: 'a', type: 'todo' }),          // backs the Todo tab: not a chat row
  ch({ id: 'b-legacy', projectId: null as never, categoryId: 'b' }), // legacy categoryId ownership
  ch({ id: 'c-other', projectId: 'c' }),                         // not one of the asked-for projects
];

beforeEach(() => {
  useJobStore.setState({ jobs: new Map() } as never);
  useChannelStore.setState({ channels: new Map(CHANNELS.map((c) => [c.id, c])) } as never);
});

describe('useChatChannelsForProjects', () => {
  it('groups each asked-for project’s chat rows, in sortOrder, with an entry for every project', () => {
    const ids = ['a', 'b', 'empty'];
    const { result } = renderHook(() => useChatChannelsForProjects(ids));
    expect([...result.current.keys()]).toEqual(['a', 'b', 'empty']);
    expect(result.current.get('a')!.map((c) => c.id)).toEqual(['a-design', 'a-general']);
    expect(result.current.get('b')!.map((c) => c.id)).toEqual(['b-legacy']);
    expect(result.current.get('empty')).toEqual([]);
    // Never a project that was not asked for.
    expect(result.current.has('c')).toBe(false);
  });

  it('agrees exactly with the single-project selector for each project', () => {
    const ids = ['a', 'b'];
    const { result } = renderHook(() => useChatChannelsForProjects(ids));
    for (const id of ids) {
      const single = selectChatChannelsForProject(CHANNELS, id, new Set());
      expect(result.current.get(id)!.map((c) => c.id)).toEqual(single.map((c) => c.id));
    }
  });

  it('is referentially stable across a store write that changes no chat row', () => {
    const ids = ['a'];
    const { result } = renderHook(() => useChatChannelsForProjects(ids));
    const first = result.current;
    // A write that touches nothing this hook selects — e.g. a message arriving
    // is a channelStore write in the real app; here, the same channels again.
    act(() => useChannelStore.setState({ channels: new Map(CHANNELS.map((c) => [c.id, c])) } as never));
    expect(result.current).toBe(first);
  });

  it('re-renders when a chat row is added', () => {
    const ids = ['a'];
    const { result } = renderHook(() => useChatChannelsForProjects(ids));
    act(() => {
      const next = new Map(useChannelStore.getState().channels);
      next.set('a-new', ch({ id: 'a-new', projectId: 'a', sortOrder: 9 }));
      useChannelStore.setState({ channels: next } as never);
    });
    expect(result.current.get('a')!.map((c) => c.id)).toEqual(['a-design', 'a-general', 'a-new']);
  });
});
