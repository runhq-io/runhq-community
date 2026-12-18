/**
 * A job launched in Chat runs its coder as a child process of the server
 * (ClaudeCodeSessionManager / CodexChatSessionManager), not in a PTY. Closing
 * the job used to close only the PTYs, so the coder kept working after the job
 * was closed — the Evolve E2E caught a cancelled assessment's coder running to
 * the end and marking its closed job ready for review.
 */
import { describe, expect, it, vi } from 'vitest';
import { ChannelTeardownService, type ChatCoderSessions } from './ChannelTeardownService.js';

function chatManager(initial: Record<string, string[]>) {
  const live = new Map(Object.entries(initial).map(([agent, ids]) => [agent, new Set(ids)]));
  const manager: ChatCoderSessions & { live: typeof live } = {
    live,
    getSessionsForAgent: (agentId) => [...(live.get(agentId) ?? [])].map((id) => ({ id })),
    close: vi.fn(async (instanceId: string) => {
      for (const ids of live.values()) ids.delete(instanceId);
    }),
  };
  return manager;
}

describe('ChannelTeardownService — chat-owned coders', () => {
  it("stops the channel's Claude and Codex chat coders, and only that channel's", async () => {
    const claude = chatManager({ ch_job: ['claude-4'], ch_other: ['claude-7'] });
    const codex = chatManager({ ch_job: ['codex-2'] });
    const events: unknown[][] = [];
    const service = new ChannelTeardownService({
      claudeChatSessions: claude,
      codexChatSessions: codex,
      eventBus: { emit: (...args: unknown[]) => { events.push(args); } } as any,
    });

    const report = await service.teardown('ch_job', null);

    expect(claude.live.get('ch_job')?.size).toBe(0);
    expect(codex.live.get('ch_job')?.size).toBe(0);
    expect(claude.live.get('ch_other')?.has('claude-7')).toBe(true);
    expect(events).toContainEqual(['instance:closed', 'ch_job', 'claude-4']);
    expect(events).toContainEqual(['instance:closed', 'ch_job', 'codex-2']);
    expect(report.failures).toBe(0);
    expect(report.steps.find((s) => s.name === 'claudeChat.close')?.count).toBe(1);
  });

  it('records a failed close without skipping the rest of teardown', async () => {
    const claude = chatManager({ ch_job: ['claude-1'] });
    (claude.close as any).mockRejectedValueOnce(new Error('kill failed'));
    const codex = chatManager({ ch_job: ['codex-1'] });
    const service = new ChannelTeardownService({ claudeChatSessions: claude, codexChatSessions: codex });

    const report = await service.teardown('ch_job', null);

    expect(report.failures).toBe(1);
    expect(codex.live.get('ch_job')?.size).toBe(0);
  });
});
