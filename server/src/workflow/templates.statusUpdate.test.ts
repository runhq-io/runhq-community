import { describe, it, expect } from 'vitest';
import { AUTONOMOUS_FINISH_INSTRUCTIONS, LIVE_CHAT_INSTRUCTIONS, getTemplate } from './templates.js';

describe('autonomous templates instruct the two-channel narration cadence', () => {
  it('the customer policy splits say (live chat) vs milestone (activity feed)', () => {
    const t = LIVE_CHAT_INSTRUCTIONS.customer;
    expect(t).toContain('runhq say');
    expect(t).toContain('runhq milestone');
    // Live chat = frequent; activity feed = status-change gated.
    expect(t.toLowerCase()).toContain('frequent');
    expect(t.toLowerCase()).toContain('status change');
    expect(t.toLowerCase()).toContain('reproduce');
    // Questions are ALLOWED (the old "Do NOT ask the user questions" is gone).
    expect(t.toLowerCase()).toContain('clarifying question');
    expect(t).not.toContain('Do NOT ask the user questions');
    // Never-leak rule preserved.
    expect(t.toLowerCase()).toContain('screened');
    expect(t.toLowerCase()).toContain('secret');
  });

  it("the team policy (a member's own ticket) has no customer to narrate to or screen for", () => {
    const t = LIVE_CHAT_INSTRUCTIONS.team;
    expect(t).not.toContain('runhq say');
    expect(t).not.toContain('runhq milestone');
    expect(t.toLowerCase()).not.toContain('customer');
    expect(t.toLowerCase()).not.toContain('screened');
    expect(t.toLowerCase()).toContain('clarifying question');
  });

  it('AUTONOMOUS_FINISH_INSTRUCTIONS leaves the policy to the job', () => {
    expect(AUTONOMOUS_FINISH_INSTRUCTIONS).toContain('{{$job.liveChatInstructions}}');
    expect(AUTONOMOUS_FINISH_INSTRUCTIONS).not.toContain('runhq say');
    expect(AUTONOMOUS_FINISH_INSTRUCTIONS).not.toContain('runhq milestone');
  });

  for (const id of ['claude-code-widget', 'codex-widget'] as const) {
    it(`${id} terminal command carries the per-job policy and has a chat-message trigger`, () => {
      const tpl = getTemplate(id);
      const terminalNodes = tpl.graph.nodes.filter((n: any) => n.type === 'terminal');
      const cmd = terminalNodes.map((n: any) => JSON.stringify(n.data)).join('\n');
      expect(cmd).toContain('{{$job.liveChatInstructions}}');
      // Broad chat-message trigger replaces the old widget-message trigger.
      const triggerKinds = tpl.graph.nodes.filter((n: any) => n.type === 'trigger').map((n: any) => n.data.kind);
      expect(triggerKinds).toContain('chat-message');
      expect(triggerKinds).not.toContain('widget-message');
    });
  }
});
