import { describe, it, expect, vi } from 'vitest';
import type { Channel } from '@runhq/server-protocol';
import {
  findOrCreateScheduledTasksChat,
  SCHEDULED_TASKS_CHAT_NAME,
  SCHEDULED_TASKS_CHAT_SLUG,
  type ScheduledTasksChatDeps,
} from './scheduledTasksChat.js';

function channel(over: Partial<Channel>): Channel {
  return {
    id: 'ch_x',
    serverId: 'ws_1',
    name: SCHEDULED_TASKS_CHAT_SLUG,
    description: null,
    type: 'chat',
    enabledFeatures: ['chat', 'assistant'],
    previewUrl: null,
    isPrivate: false,
    projectId: null,
    categoryId: null,
    sortOrder: 0,
    createdBy: null,
    createdByName: null,
    createdAt: '',
    updatedAt: '',
    agentConfig: null,
    agentRuntime: null,
    todoConfig: null,
    assistantAgentId: null,
    assistantSessionId: null,
    ...over,
  };
}

function deps(channels: Channel[], over: Partial<ScheduledTasksChatDeps> = {}) {
  const created: Array<Record<string, unknown>> = [];
  const base: ScheduledTasksChatDeps = {
    serverId: 'ws_1',
    listChannels: () => channels,
    createChannel: (input) => {
      created.push(input);
      const made = channel({ id: `ch_new_${created.length}`, projectId: input.projectId ?? null });
      channels.push(made);
      return made;
    },
    ...over,
  };
  return { deps: base, created, channels };
}

describe('findOrCreateScheduledTasksChat', () => {
  it('creates the chat as an agent chat in the project', () => {
    const { deps: d, created } = deps([]);

    const id = findOrCreateScheduledTasksChat(d, 'tank_1');

    expect(id).toBe('ch_new_1');
    expect(created[0]).toMatchObject({
      name: SCHEDULED_TASKS_CHAT_NAME,
      type: 'chat',
      isPrivate: false,
      projectId: 'tank_1',
      enabledFeatures: ['chat', 'assistant'],
    });
  });

  it('leaves a server-wide chat without a project', () => {
    const { deps: d, created } = deps([]);

    findOrCreateScheduledTasksChat(d, null);

    expect(created[0].projectId).toBeUndefined();
  });

  it('reuses the chat it made — the migration runs on every boot', () => {
    const { deps: d, created } = deps([]);

    const first = findOrCreateScheduledTasksChat(d, 'tank_1');
    const second = findOrCreateScheduledTasksChat(d, 'tank_1');

    expect(second).toBe(first);
    expect(created).toHaveLength(1);
  });

  it('keeps one chat per project', () => {
    const { deps: d, created } = deps([]);

    const a = findOrCreateScheduledTasksChat(d, 'tank_1');
    const b = findOrCreateScheduledTasksChat(d, 'tank_2');

    expect(a).not.toBe(b);
    expect(created).toHaveLength(2);
  });

  it('does not reuse a same-named room that is not an agent chat', () => {
    const plain = channel({ id: 'ch_plain', projectId: 'tank_1', enabledFeatures: ['chat'] });
    const { deps: d, created } = deps([plain]);

    const id = findOrCreateScheduledTasksChat(d, 'tank_1');

    expect(id).not.toBe('ch_plain');
    expect(created).toHaveLength(1);
  });

  it('announces a chat it created', () => {
    const onCreated = vi.fn();
    const { deps: d } = deps([], { onCreated });

    findOrCreateScheduledTasksChat(d, null);
    findOrCreateScheduledTasksChat(d, null);

    expect(onCreated).toHaveBeenCalledTimes(1);
  });
});
