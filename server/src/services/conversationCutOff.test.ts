import { describe, expect, it } from 'vitest';
import { conversationEndsCutOff } from './conversationCutOff.js';
import { transcriptToEvents, type TranscriptRecord } from './claudeSessions/transcriptRecords.js';
import type { ClaudeStreamEvent } from './claudeSessions/transcriptRecords.js';

const prompt = (text: string): ClaudeStreamEvent => ({ type: 'user', message: { role: 'user', content: text } });
const reply = (stop: string | null, content: unknown[] = [{ type: 'text', text: 'Done.' }]): ClaudeStreamEvent =>
  ({ type: 'assistant', message: { role: 'assistant', stop_reason: stop, content } });
const toolCall = reply('tool_use', [{ type: 'tool_use', id: 'tu_1', name: 'Bash', input: { command: 'sleep 100' } }]);
const toolResult: ClaudeStreamEvent = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] } };

describe('conversationEndsCutOff', () => {
  it('a turn the model finished is not cut off', () => {
    expect(conversationEndsCutOff([prompt('fix it'), toolCall, toolResult, reply('end_turn')])).toBe(false);
  });

  it('a call the turn never got the result of is cut off (a process killed mid-tool)', () => {
    expect(conversationEndsCutOff([prompt('fix it'), toolCall])).toBe(true);
  });

  it('a tool result the model never read is cut off', () => {
    expect(conversationEndsCutOff([prompt('fix it'), toolCall, toolResult])).toBe(true);
  });

  it('a turn the person stopped is cut off', () => {
    expect(conversationEndsCutOff([prompt('fix it'), toolCall, prompt('[Request interrupted by user for tool use]')])).toBe(true);
    expect(conversationEndsCutOff([prompt('fix it'), reply(null, [{ type: 'text', text: 'Now' }]), prompt('[Request interrupted by user]')])).toBe(true);
  });

  it('a prompt left unanswered is cut off', () => {
    expect(conversationEndsCutOff([prompt('fix it'), reply('end_turn'), prompt('and the tests?')])).toBe(true);
  });

  it('a reply that ran out of tokens is cut off', () => {
    expect(conversationEndsCutOff([prompt('fix it'), reply('max_tokens')])).toBe(true);
  });

  it("the CLI's refusal of a turn (usage limit, sign-in) is not: those are held and re-sent elsewhere", () => {
    expect(conversationEndsCutOff([prompt('fix it'), reply('stop_sequence', [{ type: 'text', text: "You've hit your session limit" }])])).toBe(false);
  });

  it('a slash command typed after a finished reply leaves the reply the last word', () => {
    expect(conversationEndsCutOff([
      prompt('fix it'),
      reply('end_turn'),
      prompt('<command-name>/model</command-name>\n<command-message>model</command-message>'),
      prompt('<local-command-stdout>Set model to opus</local-command-stdout>'),
    ])).toBe(false);
  });

  it('events that belong to no turn are passed over', () => {
    expect(conversationEndsCutOff([prompt('fix it'), reply('end_turn'), { type: 'system', subtype: 'init' }, { type: 'runhq:history' }])).toBe(false);
    expect(conversationEndsCutOff([prompt('fix it'), toolCall, { type: 'runhq:history' }])).toBe(true);
  });

  it('a conversation with nothing in it was not cut off', () => {
    expect(conversationEndsCutOff([])).toBe(false);
  });

  // A Codex rollout replays as Claude-shaped events, with its turn's end filed as a `result`.
  it('a Codex turn ends with its result: finished unless it is an error', () => {
    const codexReply: ClaudeStreamEvent = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } };
    expect(conversationEndsCutOff([prompt('fix it'), codexReply, { type: 'result', subtype: 'success', is_error: false }])).toBe(false);
    expect(conversationEndsCutOff([
      prompt('fix it'),
      prompt('[Request interrupted by user]'),
      { type: 'result', subtype: 'error_during_execution', is_error: true },
    ])).toBe(true);
    // Killed before the turn filed its end: the reply carries no stop reason.
    expect(conversationEndsCutOff([prompt('fix it'), codexReply])).toBe(true);
  });

  it('reads a Claude transcript as replayed from disk (the interrupted job in the report)', () => {
    let n = 0;
    const rec = (r: Partial<TranscriptRecord> & { type: string }): TranscriptRecord => {
      n += 1;
      return { uuid: `u${n}`, parentUuid: n > 1 ? `u${n - 1}` : null, timestamp: new Date(1_800_000_000_000 + n).toISOString(), ...r } as TranscriptRecord;
    };
    const finished = [
      rec({ type: 'user', message: { role: 'user', content: 'review the codebase' } }),
      rec({ type: 'assistant', message: { id: 'm1', role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu_9', name: 'Bash', input: { command: 'until grep -q Tests full.log; do sleep 5; done' } }] } }),
    ];
    const interrupted = [
      ...finished,
      rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_9', is_error: true, content: '[Request interrupted by user for tool use]' }] } }),
      rec({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } }),
    ];
    expect(conversationEndsCutOff(transcriptToEvents(interrupted).events)).toBe(true);
    const answered = [
      ...finished,
      rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_9', content: 'Tests 12 passed' }] } }),
      rec({ type: 'assistant', message: { id: 'm2', role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'All green.' }] } }),
    ];
    expect(conversationEndsCutOff(transcriptToEvents(answered).events)).toBe(false);
  });
});
