import { describe, expect, it } from 'vitest';
import { emptyAgentTranscriptView, foldAgentTranscriptRead, type ClaudeAgentTranscriptRead } from './agentTranscript';
import { claudeToolLine } from './present';
import type { ClaudeStreamEvent } from './reducer';

/** Events as the server reads them from a subagent's transcript (claude 2.1.341). */
const prompt: ClaudeStreamEvent = { type: 'user', uuid: '00000000-0000-4000-8000-000000000001', message: { role: 'user', content: 'Run ls /tmp, then sleep 8' } };
const callLs: ClaudeStreamEvent = {
  type: 'assistant',
  uuid: '00000000-0000-4000-8000-000000000002',
  message: { id: 'msg_1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_ls', name: 'Bash', input: { command: 'ls /tmp', description: 'List /tmp' } }] },
};
const resultLs: ClaudeStreamEvent = {
  type: 'user',
  uuid: '00000000-0000-4000-8000-000000000003',
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_ls', content: 'a\nb' }] },
};
const done: ClaudeStreamEvent = {
  type: 'assistant',
  uuid: '00000000-0000-4000-8000-000000000004',
  message: { id: 'msg_2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'bg finished' }] },
};

const read = (events: ClaudeStreamEvent[], next: number, more: Partial<ClaudeAgentTranscriptRead> = {}): ClaudeAgentTranscriptRead => ({
  events,
  next,
  reset: false,
  trimmed: false,
  found: true,
  ...more,
});

describe('foldAgentTranscriptRead', () => {
  it('draws the agent\'s prompt and its tool calls as the chat\'s reducer folds them, and follows on from later reads', () => {
    let view = foldAgentTranscriptRead(emptyAgentTranscriptView, read([prompt, callLs], 100, { reset: true }));
    expect(view.next).toBe(100);
    expect(view.state.turns.map((t) => t.role)).toEqual(['user', 'assistant']);
    const pending = view.state.turns[1].blocks[0];
    expect(pending.kind === 'tool' && claudeToolLine(pending.tool).status).toBe('pending');

    // The next read carries the result to a call drawn by the one before.
    view = foldAgentTranscriptRead(view, read([resultLs, done], 220));
    expect(view.next).toBe(220);
    const call = view.state.turns[1].blocks[0];
    expect(call.kind === 'tool' && claudeToolLine(call.tool).status).toBe('done');
    const text = view.state.turns.flatMap((t) => t.blocks).filter((b) => b.kind === 'text');
    expect(text.map((b) => (b.kind === 'text' ? b.text : ''))).toContain('bg finished');
  });

  it('replaces what it holds with a fresh page, and keeps it on a read that brought nothing', () => {
    const view = foldAgentTranscriptRead(emptyAgentTranscriptView, read([prompt, callLs, resultLs], 300, { reset: true }));
    const same = foldAgentTranscriptRead(view, read([], 300));
    expect(same.state).toBe(view.state);

    const fresh = foldAgentTranscriptRead(view, read([done], 900, { reset: true, trimmed: true }));
    expect(fresh.trimmed).toBe(true);
    expect(fresh.state.turns).toHaveLength(1);
    expect(fresh.next).toBe(900);
  });

  it('says when the agent is not on file yet', () => {
    const view = foldAgentTranscriptRead(emptyAgentTranscriptView, read([], 0, { reset: true, found: false }));
    expect(view).toMatchObject({ found: false, next: 0 });
    expect(view.state.turns).toEqual([]);
  });
});
