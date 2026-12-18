/**
 * Records claude 2.1.337 files for `/goal` and `/recap` (copied from a real
 * transcript, trimmed), read back the way the live stream sends them.
 */
import { describe, expect, it } from 'vitest';
import { recordToEvent, transcriptToEvents } from './transcriptRecords.js';
import { parseGoalStatusLines, goalAfterEvents } from './goalTracker.js';

const recapRecords = [
  {
    type: 'user',
    uuid: '002c69e5',
    timestamp: '2026-12-07T13:31:09.859Z',
    message: { role: 'user', content: '<command-name>/recap</command-name>\n            <command-message>recap</command-message>\n            <command-args></command-args>' },
  },
  {
    type: 'system',
    subtype: 'local_command',
    content: "<local-command-stdout>The goal was creating notes.txt with the word hello, and that's finished and verified.</local-command-stdout>",
    level: 'info',
    timestamp: '2026-12-07T13:31:11.032Z',
    uuid: '8889d3fa',
    isMeta: false,
    commandRun: { command: 'recap', args: '' },
  },
];

describe('recordToEvent — a local command’s output', () => {
  it('is given the live shape: a <synthetic> assistant message carrying local_command_run', () => {
    expect(recordToEvent(recapRecords[1])).toEqual({
      type: 'assistant',
      uuid: '8889d3fa',
      timestamp: '2026-12-07T13:31:11.032Z',
      local_command_run: { command: 'recap', args: '' },
      message: {
        id: '8889d3fa',
        model: '<synthetic>',
        role: 'assistant',
        stop_reason: 'end_turn',
        content: [{ type: 'text', text: "The goal was creating notes.txt with the word hello, and that's finished and verified." }],
      },
    });
  });

  it('leaves a conversation ending on it at rest', () => {
    expect(transcriptToEvents(recapRecords).inFlight).toBe(false);
  });

  it('drops other system records and empty output', () => {
    expect(recordToEvent({ type: 'system', subtype: 'api_error', content: 'x' })).toBeNull();
    expect(recordToEvent({ type: 'system', subtype: 'local_command', content: '<local-command-stdout></local-command-stdout>', commandRun: { command: 'x', args: '' } })).toBeNull();
  });
});

describe('recordToEvent — goal_status', () => {
  const set = { type: 'attachment', timestamp: '2026-12-07T13:26:25.962Z', attachment: { type: 'goal_status', met: false, sentinel: true, condition: 'done.txt exists' } };
  const met = { type: 'attachment', timestamp: '2026-12-07T13:26:31.000Z', attachment: { type: 'goal_status', met: true, condition: 'done.txt exists', reason: 'ls shows it', iterations: 1, durationMs: 5048, tokens: 444 } };

  it('becomes the event the server forwards live', () => {
    expect(recordToEvent(set)).toEqual({ type: 'runhq:goal_status', goal: { met: false, sentinel: true, condition: 'done.txt exists' }, at: Date.parse('2026-12-07T13:26:25.962Z') });
  });

  it('replays into the goal it left', () => {
    const { events } = transcriptToEvents([set, met]);
    expect(goalAfterEvents(events)).toMatchObject({ condition: 'done.txt exists', state: 'met', checks: 1, lastReason: 'ls shows it' });
  });

  it('ignores other attachments', () => {
    expect(recordToEvent({ type: 'attachment', attachment: { type: 'prompt_snapshot', systemPrompt: [] } })).toBeNull();
  });
});

describe('parseGoalStatusLines', () => {
  it('parses only goal_status lines', () => {
    const text = [
      JSON.stringify({ type: 'api-request-blob', message: 'goal_status mentioned in prose' }),
      JSON.stringify({ type: 'attachment', attachment: { type: 'goal_status', met: false, sentinel: true, condition: 'c' } }),
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'the "goal_status" record' }] } }),
      '',
    ].join('\n');
    expect(parseGoalStatusLines(text)).toEqual([{ type: 'attachment', attachment: { type: 'goal_status', met: false, sentinel: true, condition: 'c' } }]);
  });
});
