import { describe, it, expect, vi } from 'vitest';
import type { ChatMessage } from '@runhq/server-protocol';
import {
  formatJobStatusChatLine,
  postAgentChatStatusLine,
  JOB_STATUS_CHAT_LABEL,
  type PostAgentChatStatusLineDeps,
} from './agentChatStatusLine.js';

function makeDeps() {
  const posted: Array<{ channelId: string; role: string; content: string; metadata?: Record<string, unknown> }> = [];
  const emitted: Array<{ channelId: string; message: ChatMessage }> = [];
  let seq = 0;
  const channelService = {
    addConversationMessage: vi.fn((channelId: string, role: 'user' | 'assistant' | 'system', content: string, metadata?: Record<string, unknown>): ChatMessage => {
      posted.push({ channelId, role, content, metadata });
      seq += 1;
      return {
        id: `msg_${seq}`,
        role,
        content,
        metadata: metadata ?? {},
        seq,
        createdAt: new Date(0).toISOString(),
        senderId: metadata?.senderId as string | undefined,
        senderName: metadata?.senderName as string | undefined,
      };
    }),
  };
  const deps: PostAgentChatStatusLineDeps = {
    channelService,
    emitAgentMessage: vi.fn((channelId: string, message: ChatMessage) => {
      emitted.push({ channelId, message });
    }),
    lastChatStatusByJob: new Map<string, string>(),
  };
  return { deps, channelService, posted, emitted };
}

describe('formatJobStatusChatLine', () => {
  it('shows just the friendly label for working (no summary, no why line)', () => {
    // The "stating the obvious" summary on non-terminal statuses is dropped, and
    // the transition reason never reaches the chat surface.
    expect(formatJobStatusChatLine('working', 'building the UI')).toBe(JOB_STATUS_CHAT_LABEL.working);
  });

  it('keeps the summary on needs_help — the user needs to know what it is stuck on', () => {
    expect(formatJobStatusChatLine('needs_help', 'Which database should the migration target?')).toBe(
      `${JOB_STATUS_CHAT_LABEL.needs_help} — Which database should the migration target?`,
    );
  });

  it('shows a bare label for needs_help when there is no summary', () => {
    expect(formatJobStatusChatLine('needs_help', null)).toBe(JOB_STATUS_CHAT_LABEL.needs_help);
  });

  it('keeps the summary only on completed — the one line with real payload', () => {
    expect(formatJobStatusChatLine('completed', 'Bug fix deployed: dow=0 fallback')).toBe(
      `${JOB_STATUS_CHAT_LABEL.completed} — Bug fix deployed: dow=0 fallback`,
    );
  });

  it('shows a bare label for completed when there is no summary', () => {
    expect(formatJobStatusChatLine('completed', null)).toBe(JOB_STATUS_CHAT_LABEL.completed);
  });

  it('falls back to the raw status when no label exists', () => {
    expect(formatJobStatusChatLine('mystery', null)).toBe('mystery');
  });
});

describe('postAgentChatStatusLine', () => {
  it('posts the status line into the agent CONVERSATION (messages table), not the team chat channel', () => {
    const { deps, channelService, posted } = makeDeps();

    const msg = postAgentChatStatusLine(deps, {
      jobId: 'job_1',
      channelId: 'agent_1',
      status: 'needs_help',
      summary: 'Which database should the migration target?',
    });

    // The whole bug: this MUST land on addConversationMessage (which feeds
    // ToolAgentChat via agent:message), never on a chat-channel writer.
    expect(channelService.addConversationMessage).toHaveBeenCalledTimes(1);
    expect(posted[0].channelId).toBe('agent_1');
    expect(posted[0].role).toBe('system');
    expect(posted[0].content).toBe('❓ Needs your input — Which database should the migration target?');
    expect(posted[0].metadata).toMatchObject({ senderName: 'Job Monitor', jobStatusLine: { status: 'needs_help' } });
    expect(msg).not.toBeNull();
  });

  it('emits agent:message so the line streams live into ToolAgentChat', () => {
    const { deps, emitted } = makeDeps();

    postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'completed', summary: null });

    expect(deps.emitAgentMessage).toHaveBeenCalledTimes(1);
    expect(emitted[0].channelId).toBe('agent_1');
    expect(emitted[0].message.role).toBe('system');
    expect(emitted[0].message.content).toContain('Completed');
  });

  it('never posts working/idle — that churn is monitor machinery, not conversation', () => {
    const { deps, channelService } = makeDeps();

    const w = postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'working', summary: 'scaffolding routes' });
    const i = postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'idle' });

    expect(w).toBeNull();
    expect(i).toBeNull();
    expect(channelService.addConversationMessage).not.toHaveBeenCalled();
  });

  it('posts running declarations', () => {
    const { deps, channelService } = makeDeps();

    const out = postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'running' });

    expect(out).not.toBeNull();
    expect(channelService.addConversationMessage).toHaveBeenCalledTimes(1);
  });

  it('does not post twice for the same status (re-assessment of the same waiting state must not spam)', () => {
    const { deps, channelService } = makeDeps();

    postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'needs_help' });
    const second = postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'needs_help' });

    expect(channelService.addConversationMessage).toHaveBeenCalledTimes(1);
    expect(second).toBeNull();
  });

  it('a working blip between two needs_help assessments does NOT reopen the gate (anti-flap)', () => {
    // The exact spam pattern from the report: needs_help → working → needs_help
    // → working … For a terminal-delegated agent this can fire every few
    // seconds. working is non-chat-worthy AND must not advance the dedup
    // anchor, so the repeated needs_help collapses to a single line.
    const { deps, channelService, posted } = makeDeps();

    postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'needs_help', summary: 'waiting at prompt' });
    postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'working' });
    postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'needs_help', summary: 'still waiting' });
    postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'idle' });
    postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'needs_help', summary: 'yet again' });

    expect(channelService.addConversationMessage).toHaveBeenCalledTimes(1);
    expect(posted).toHaveLength(1);
  });

  it('posts again when a genuinely different chat-worthy status intervenes', () => {
    const { deps, channelService } = makeDeps();

    postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'needs_help' });
    postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: 'agent_1', status: 'completed', summary: 'done' });

    expect(channelService.addConversationMessage).toHaveBeenCalledTimes(2);
  });

  it('is a no-op when the job has no channel', () => {
    const { deps, channelService } = makeDeps();

    const out = postAgentChatStatusLine(deps, { jobId: 'job_1', channelId: null, status: 'needs_help' });

    expect(out).toBeNull();
    expect(channelService.addConversationMessage).not.toHaveBeenCalled();
  });
});
