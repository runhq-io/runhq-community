/**
 * REAL-PATH test for the conversation-history regression.
 *
 * Regression (reproduced from a live job): the user holds a multi-turn
 * conversation with a chat-driven agent; when the agent's prior turn ended
 * with plain text (`end_turn`, NOT `ask_user`), the next user message is
 * served by a FRESH `ToolAgentLoop` whose `this.messages` starts as `[]`.
 * The agent then answers introspective questions ("what did you ask
 * earlier?", "do you remember the old messages?") as if the conversation
 * started one message ago — because for the model, it did.
 *
 * Root cause: `AgentConversationService.runTurn` calls `startAgentRun` with
 * only `userMessage`. It never reads the channel's prior messages, so
 * `loop.start(task, existingMessages?)` falls through to the
 * "no history" branch.
 *
 * Fix contract: every `runTurn` invocation reads prior history from the
 * store the channel's UI persists into (the SAME read path the rest of the
 * platform uses), excludes the just-delivered user message, converts to the
 * loop's `Message[]` shape, and threads it as `existingMessages` on
 * `startAgentRun`. The loop already supports the parameter
 * (`ToolAgentLoop.ts:386` -> `this.messages = sanitize(existingMessages)`).
 *
 * This test mocks ONLY the external `startAgentRun` boundary (mirrors the
 * authToken test) and drives the REAL `sendMessage` / `sendJobDesignMessage`
 * code paths.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { startAgentRun } = vi.hoisted(() => ({ startAgentRun: vi.fn() }));
vi.mock('../agent/AgentRun.js', () => ({ startAgentRun }));

import { AgentConversationService } from './AgentConversationService.js';
import type { AgentConversationServiceDeps } from './AgentConversationService.js';
import { TEMPLATE_EDITOR_USER_ID } from './editorChatConversation.js';

interface FakeChatMsg {
  id: string;
  userId: string;
  userName: string;
  content: string;
  createdAt: string;
}

interface FakeConvMsg {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  seq?: number;
  createdAt: string;
}

function makeEditorService(opts: {
  chatHistory: FakeChatMsg[];
  /** Channel feature set — production editor channel is ['chat']. */
  channelFeatures?: string[];
}) {
  const emit = vi.fn();
  const deps = {
    apiUrl: 'https://proxy.example',
    config: { workflowsServiceAuthToken: null },
    agentEntityService: {
      get: (id: string) => ({ id, serverId: 'srv_1', name: 'tmpl' }),
    },
    workflowService: {
      getForAgent: () => ({ definition: { nodes: [], edges: [] } }),
      ensureDefaultForAgent: () => ({ version: 1, definition: { nodes: [], edges: [] } }),
    },
    chatChannelService: {
      getOrCreateAgentEditChannel: (id: string) => ({ id: `chan_${id}` }),
      addMessage: (channelId: string, userId: string, userName: string, content: string) => {
        const row = {
          id: `msg_${opts.chatHistory.length + 1}`,
          channelId,
          userId,
          userName,
          content,
          createdAt: new Date().toISOString(),
        };
        // Mirror real behavior: deliver() appends the new message to the store.
        // History reads in `runTurn` MUST happen BEFORE this append, otherwise
        // the new user message double-appears (loop.start re-adds it as task).
        opts.chatHistory.push(row);
        return row;
      },
      /**
       * Production returns DESC by createdAt; the conversion helper is
       * responsible for re-sorting ASC.
       */
      getMessages: (_channelId: string, _o?: { limit?: number }) =>
        [...opts.chatHistory].reverse(),
    },
    channelService: {
      get: (id: string) => ({ id, name: 'tmpl', enabledFeatures: opts.channelFeatures ?? ['chat'] }),
    },
    eventBus: { emit },
  } as unknown as AgentConversationServiceDeps;

  return new AgentConversationService(deps);
}

function makeJobDesignService(opts: {
  jobId: string;
  conversation: FakeConvMsg[];
  jobDef?: { nodes: unknown[]; edges: unknown[] };
}) {
  const emit = vi.fn();
  const deps = {
    apiUrl: 'https://proxy.example',
    config: { workflowsServiceAuthToken: null },
    agentEntityService: { get: () => null },
    workflowService: {
      getJobWorkflow: () => ({ definition: opts.jobDef ?? { nodes: [], edges: [] } }),
    },
    jobService: {
      get: (id: string) => ({ id, serverId: 'srv_1', channelId: `chan_${id}` }),
    },
    chatChannelService: {
      // Job-backing channels are NOT chat-featured; deliver() will route to
      // channelService.addConversationMessage instead. These stubs are unused
      // on this path but kept structurally complete.
      getOrCreateAgentEditChannel: () => ({ id: 'unused' }),
      addMessage: () => { throw new Error('addMessage should not be called for job-design path'); },
      getMessages: () => { throw new Error('chatChannelService.getMessages should not be called for job-design path'); },
    },
    channelService: {
      get: (id: string) => ({ id, name: 'job', enabledFeatures: ['agent'] }),
      addConversationMessage: (channelId: string, role: 'user' | 'assistant', content: string) => {
        const row = {
          id: `cmsg_${opts.conversation.length + 1}`,
          role,
          content,
          seq: opts.conversation.length + 1,
          createdAt: new Date().toISOString(),
        };
        opts.conversation.push(row);
        return row;
      },
      getConversationMessages: (_channelId: string) => [...opts.conversation],
    },
    eventBus: { emit },
  } as unknown as AgentConversationServiceDeps;

  return new AgentConversationService(deps);
}

beforeEach(() => {
  startAgentRun.mockReset();
  startAgentRun.mockResolvedValue({ result: Promise.resolve(), abort: () => {} });
});

describe('AgentConversationService.sendMessage — prior chat history is threaded into the next turn', () => {
  it('passes prior user+assistant messages from the chat-channel store as existingMessages', async () => {
    // Prior conversation already in the store. Turn 1 ended with assistant
    // plain text (the bug scenario); now the user sends turn 2.
    const chatHistory: FakeChatMsg[] = [
      {
        id: 'm1',
        userId: 'user_ada',
        userName: 'Ada',
        content: 'make me a daily blog post about RunHQ',
        createdAt: '2026-05-20T10:41:16.000Z',
      },
      {
        id: 'm2',
        userId: TEMPLATE_EDITOR_USER_ID,
        userName: 'Template Editor',
        content: 'Built a pipeline. My assumptions: 9 AM UTC, drafts, WordPress.',
        createdAt: '2026-05-20T10:41:39.000Z',
      },
    ];

    const svc = makeEditorService({ chatHistory });

    await svc.sendMessage({
      agentEntityId: 'ae_1',
      message: '9 am works. draft. local file.',
      userId: 'user_ada',
      userName: 'Ada',
      canvasDirty: false,
      authToken: 'tok',
    });

    expect(startAgentRun).toHaveBeenCalledTimes(1);
    const opts = startAgentRun.mock.calls[0][0];

    expect(opts.existingMessages).toBeDefined();
    expect(opts.existingMessages).toEqual([
      { role: 'user', content: 'make me a daily blog post about RunHQ' },
      {
        role: 'assistant',
        content: 'Built a pipeline. My assumptions: 9 AM UTC, drafts, WordPress.',
      },
    ]);
    // The current turn's user message is delivered separately via `userMessage`
    // and re-added by `loop.start` — including it in existingMessages would
    // double-post it to the model.
    expect(opts.userMessage).toBe('9 am works. draft. local file.');
    expect(
      (opts.existingMessages as { content: string }[]).some(
        (m) => m.content === '9 am works. draft. local file.',
      ),
    ).toBe(false);
  });

  it('first-turn (no prior history) → existingMessages is empty', async () => {
    const svc = makeEditorService({ chatHistory: [] });

    await svc.sendMessage({
      agentEntityId: 'ae_1',
      message: 'first message ever',
      userId: 'user_ada',
      userName: 'Ada',
      canvasDirty: false,
    });

    const opts = startAgentRun.mock.calls[0][0];
    // Either undefined or [] is acceptable — both mean "no history" to the loop.
    if (opts.existingMessages !== undefined) {
      expect(opts.existingMessages).toEqual([]);
    }
  });

  it('classifies sender by TEMPLATE_EDITOR_USER_ID, not by hardcoded names', async () => {
    // A user whose displayName happens to be "Template Editor" is still a
    // USER role — the discriminator is the senderId.
    const chatHistory: FakeChatMsg[] = [
      {
        id: 'm1',
        userId: 'user_real',
        userName: 'Template Editor',
        content: 'hello from a confusingly-named user',
        createdAt: '2026-05-20T10:00:00.000Z',
      },
      {
        id: 'm2',
        userId: TEMPLATE_EDITOR_USER_ID,
        userName: 'Template Editor',
        content: 'assistant reply',
        createdAt: '2026-05-20T10:00:01.000Z',
      },
    ];

    const svc = makeEditorService({ chatHistory });

    await svc.sendMessage({
      agentEntityId: 'ae_1',
      message: 'follow-up',
      userId: 'user_real',
      userName: 'Ada',
      canvasDirty: false,
    });

    const opts = startAgentRun.mock.calls[0][0];
    expect(opts.existingMessages).toEqual([
      { role: 'user', content: 'hello from a confusingly-named user' },
      { role: 'assistant', content: 'assistant reply' },
    ]);
  });
});

describe('AgentConversationService.sendJobDesignMessage — prior agent-conversation history is threaded into the next turn', () => {
  it('passes prior user+assistant messages from the agent-conversation store as existingMessages', async () => {
    // Job-backing ['agent'] channel — the design transcript lives in the
    // agent-conversation store (the store the job chat panel reads), NOT in
    // chat_channel_messages.
    const conversation: FakeConvMsg[] = [
      {
        id: 'cm1',
        role: 'user',
        content: 'make me a daily blog post about RunHQ',
        seq: 1,
        createdAt: '2026-05-20T10:41:16.000Z',
      },
      {
        id: 'cm2',
        role: 'assistant',
        content: 'Built a pipeline. My assumptions: 9 AM UTC, drafts, WordPress.',
        seq: 2,
        createdAt: '2026-05-20T10:41:39.000Z',
      },
    ];

    const svc = makeJobDesignService({ jobId: 'job_1', conversation });

    await svc.sendJobDesignMessage({
      jobId: 'job_1',
      agentEntityId: null,
      message: '9 am works. draft. local file.',
      channelId: 'chan_job_1',
      userId: 'user_ada',
      userName: 'Ada',
      runCloser: async () => null,
    });

    expect(startAgentRun).toHaveBeenCalledTimes(1);
    const opts = startAgentRun.mock.calls[0][0];

    expect(opts.existingMessages).toBeDefined();
    expect(opts.existingMessages).toEqual([
      { role: 'user', content: 'make me a daily blog post about RunHQ' },
      {
        role: 'assistant',
        content: 'Built a pipeline. My assumptions: 9 AM UTC, drafts, WordPress.',
      },
    ]);
    expect(
      (opts.existingMessages as { content: string }[]).some(
        (m) => m.content === '9 am works. draft. local file.',
      ),
    ).toBe(false);
  });

  it('drops system messages (the loop only takes user/assistant roles)', async () => {
    const conversation: FakeConvMsg[] = [
      { id: 'c1', role: 'system', content: 'system note', seq: 1, createdAt: '2026-05-20T10:00:00.000Z' },
      { id: 'c2', role: 'user', content: 'real user message', seq: 2, createdAt: '2026-05-20T10:00:01.000Z' },
    ];

    const svc = makeJobDesignService({ jobId: 'job_1', conversation });

    await svc.sendJobDesignMessage({
      jobId: 'job_1',
      agentEntityId: null,
      message: 'next',
      channelId: 'chan_job_1',
      userId: 'user_ada',
      userName: 'Ada',
      runCloser: async () => null,
    });

    const opts = startAgentRun.mock.calls[0][0];
    expect(opts.existingMessages).toEqual([
      { role: 'user', content: 'real user message' },
    ]);
  });
});
