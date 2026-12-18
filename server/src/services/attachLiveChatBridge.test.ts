import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { attachLiveChatBridge } from './attachLiveChatBridge.js';
import type { LiveSessions } from './liveChatBridge.js';

function fakeLiveSessions(): LiveSessions & { forward: ReturnType<typeof vi.fn> } {
  return { find: vi.fn(async () => null), forward: vi.fn(async () => true) };
}

function setup(opts: { triggerKind: 'chat-message' | 'widget-message' | null }) {
  const eventBus = new EventEmitter() as any;
  const fireChatMessage = vi.fn(async () => 'run_1');
  const nodes = opts.triggerKind ? [{ type: 'trigger', data: { kind: opts.triggerKind } }] : [{ type: 'terminal', data: {} }];
  const workflowSvc = { forkForJob: () => ({ definition: { nodes } }) };
  const jobService = {
    listByChannel: () => [{ id: 'job1', agentId: 'ae1', channelId: 'ch1', todoId: 'task_9' }],
  };
  const liveSessions = fakeLiveSessions();
  const cleanup = attachLiveChatBridge({
    eventBus, triggerRouter: { fireChatMessage }, workflowSvc, jobService, liveSessions,
  });
  return { eventBus, fireChatMessage, forward: liveSessions.forward, cleanup };
}

const emitHuman = (eventBus: any) =>
  eventBus.emit('chat:human-message', { channelId: 'ch1', text: 'add dark mode', userId: 'u1', userName: 'Dev', messageId: 'msg_42' });

describe('attachLiveChatBridge', () => {
  it('fires the chat-message trigger and mirrors a team_message for a coding agent', async () => {
    const { eventBus, fireChatMessage, forward } = setup({ triggerKind: 'chat-message' });
    emitHuman(eventBus);
    await new Promise((r) => setImmediate(r));
    expect(fireChatMessage).toHaveBeenCalledWith(expect.objectContaining({
      jobId: 'job1', agentId: 'ae1', message: 'add dark mode', actor: { externalUserId: 'u1', name: 'Dev' },
    }));
    // The member's display name rides along so a live session with multiple
    // staff attributes each reply to the person who sent it (not just "Team");
    // the chat message id is the forward's stable dedup key.
    expect(forward).toHaveBeenCalledWith({
      channelId: 'ch1', canonicalTaskId: null, kind: 'team_message', text: 'add dark mode', authorName: 'Dev', originId: 'msg_42',
    });
  });

  it('does nothing for a legacy widget-message agent (no chat-message trigger)', async () => {
    const { eventBus, fireChatMessage, forward } = setup({ triggerKind: 'widget-message' });
    emitHuman(eventBus);
    await new Promise((r) => setImmediate(r));
    expect(fireChatMessage).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it('does nothing for a non-coding channel', async () => {
    const { eventBus, fireChatMessage, forward } = setup({ triggerKind: null });
    emitHuman(eventBus);
    await new Promise((r) => setImmediate(r));
    expect(fireChatMessage).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it('forwards with the CANONICAL task id (not the local todo id), so a session not yet known for the channel is found', async () => {
    const eventBus = new EventEmitter() as any;
    const fireChatMessage = vi.fn(async () => 'run_1');
    const workflowSvc = { forkForJob: () => ({ definition: { nodes: [{ type: 'trigger', data: { kind: 'chat-message' } }] } }) };
    const jobService = { listByChannel: () => [{ id: 'job1', agentId: 'ae1', channelId: 'ch1', todoId: 'todo_local_1' }] };
    const liveSessions = fakeLiveSessions();
    const resolveCanonicalTaskId = vi.fn((todoId: string) => (todoId === 'todo_local_1' ? 'canon_BE_1' : null));
    attachLiveChatBridge({ eventBus, triggerRouter: { fireChatMessage }, workflowSvc, jobService, liveSessions, resolveCanonicalTaskId });
    eventBus.emit('chat:human-message', { channelId: 'ch1', text: 'hey bro', userId: 'u1', userName: 'Dev', messageId: 'msg_7' });
    await new Promise((r) => setImmediate(r));
    expect(resolveCanonicalTaskId).toHaveBeenCalledWith('todo_local_1');
    expect(liveSessions.forward).toHaveBeenCalledWith(expect.objectContaining({ canonicalTaskId: 'canon_BE_1', kind: 'team_message', originId: 'msg_7' }));
  });

  it('still drives the coder when the edition has no live sessions', async () => {
    const eventBus = new EventEmitter() as any;
    const fireChatMessage = vi.fn(async () => 'run_1');
    const workflowSvc = { forkForJob: () => ({ definition: { nodes: [{ type: 'trigger', data: { kind: 'chat-message' } }] } }) };
    const jobService = { listByChannel: () => [{ id: 'job1', agentId: 'ae1', channelId: 'ch1', todoId: null }] };
    attachLiveChatBridge({ eventBus, triggerRouter: { fireChatMessage }, workflowSvc, jobService });
    emitHuman(eventBus);
    await new Promise((r) => setImmediate(r));
    expect(fireChatMessage).toHaveBeenCalledTimes(1);
  });

  it('cleanup removes the listener', async () => {
    const { eventBus, fireChatMessage, cleanup } = setup({ triggerKind: 'chat-message' });
    cleanup();
    emitHuman(eventBus);
    await new Promise((r) => setImmediate(r));
    expect(fireChatMessage).not.toHaveBeenCalled();
  });
});
