import { describe, it, expect } from 'vitest';
import type { Channel } from '@runhq/server-protocol';
import { backsWorkspaceTab, channelMatchesTab, selectChatChannelsForProject } from './channelStore';

function ch(partial: Partial<Channel> & { id: string }): Channel {
  return {
    serverId: 's1', name: partial.id, description: null, type: 'chat',
    enabledFeatures: [], previewUrl: null, isPrivate: false, projectId: 'p1',
    categoryId: null, sortOrder: 0, createdBy: null, createdByName: null,
    createdAt: '', updatedAt: '', agentConfig: null, agentRuntime: null,
    todoConfig: null, ...partial,
  } as Channel;
}

describe('channelMatchesTab', () => {
  it('matches a todo channel by type AND by the legacy chat+name shape', () => {
    expect(channelMatchesTab(ch({ id: 'a', type: 'todo' }), 'todo')).toBe(true);
    expect(channelMatchesTab(ch({ id: 'b', type: 'chat', name: 'todo' }), 'todo')).toBe(true);
    expect(channelMatchesTab(ch({ id: 'c', type: 'chat', name: 'general' }), 'todo')).toBe(false);
  });

  it('matches files by type and by the legacy chat+name shape', () => {
    expect(channelMatchesTab(ch({ id: 'a', type: 'files' }), 'files')).toBe(true);
    expect(channelMatchesTab(ch({ id: 'b', type: 'chat', name: 'files' }), 'files')).toBe(true);
  });

  it('matches preview by browser type, by name, by the preview feature, or by a previewUrl', () => {
    expect(channelMatchesTab(ch({ id: 'a', type: 'browser' }), 'preview')).toBe(true);
    expect(channelMatchesTab(ch({ id: 'b', name: 'browser' }), 'preview')).toBe(true);
    expect(channelMatchesTab(ch({ id: 'c', enabledFeatures: ['preview'] }), 'preview')).toBe(true);
    expect(channelMatchesTab(ch({ id: 'd', previewUrl: 'http://x' }), 'preview')).toBe(true);
    expect(channelMatchesTab(ch({ id: 'e', name: 'general' }), 'preview')).toBe(false);
  });
});

describe('selectChatChannelsForProject', () => {
  const none = new Set<string>();

  it('EXCLUDES the default project channels so they are not listed twice', () => {
    // DEFAULT_PROJECT_CHANNELS seeds these three tab-backing channels next to
    // #general in every project; only #general is a chat row.
    const channels = [
      ch({ id: 'todo1', type: 'todo', name: 'Todo' }),
      ch({ id: 'app1', type: 'browser', name: 'App' }),
      ch({ id: 'files1', type: 'files', name: 'files' }),
      ch({ id: 'general', type: 'chat', name: 'general' }),
    ];
    expect(selectChatChannelsForProject(channels, 'p1', none).map((c) => c.id)).toEqual(['general']);
  });

  it('excludes agents, internal machinery and job-backing threads', () => {
    const channels = [
      ch({ id: 'agent1', type: 'chat', enabledFeatures: ['agent'] }),
      ch({ id: 'wf1', type: 'workflow' as Channel['type'] }),
      ch({ id: 'session1', type: 'chat' }),
      ch({ id: 'general', type: 'chat', name: 'general' }),
    ];
    const sessions = new Set(['session1']);
    expect(selectChatChannelsForProject(channels, 'p1', sessions).map((c) => c.id)).toEqual(['general']);
  });

  it('scopes to the project (projectId or legacy categoryId) and sorts by sortOrder', () => {
    const channels = [
      ch({ id: 'b', name: 'b', sortOrder: 2 }),
      ch({ id: 'a', name: 'a', sortOrder: 1 }),
      ch({ id: 'legacy', name: 'legacy', sortOrder: 3, projectId: null, categoryId: 'p1' }),
      ch({ id: 'other', name: 'other', projectId: 'p2' }),
    ];
    expect(selectChatChannelsForProject(channels, 'p1', none).map((c) => c.id)).toEqual(['a', 'b', 'legacy']);
  });

  it('returns nothing for a null project', () => {
    expect(selectChatChannelsForProject([ch({ id: 'a' })], null, none)).toEqual([]);
  });
});

describe('backsWorkspaceTab', () => {
  it('is true for exactly the channels a workspace row already renders', () => {
    expect(backsWorkspaceTab(ch({ id: 'a', type: 'todo' }))).toBe(true);
    expect(backsWorkspaceTab(ch({ id: 'b', type: 'browser' }))).toBe(true);
    expect(backsWorkspaceTab(ch({ id: 'c', type: 'files' }))).toBe(true);
    expect(backsWorkspaceTab(ch({ id: 'd', type: 'chat', name: 'general' }))).toBe(false);
  });
});
