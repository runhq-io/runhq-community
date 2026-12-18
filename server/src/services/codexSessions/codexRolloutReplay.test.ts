import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { codexRolloutTurnEdge, findCodexRollout, mapCodexRolloutRecord, readCodexRolloutCwd, replayCodexRollout } from './codexRolloutReplay.js';

const THREAD = '0e000004-0000-7000-8000-000000000000';
const item = (payload: Record<string, unknown>) => ({ type: 'response_item', payload });

describe('mapCodexRolloutRecord — a rollout in the Formatted view\'s vocabulary', () => {
  it('a user message is a user turn; the CLI\'s injected context blocks are not', () => {
    expect(mapCodexRolloutRecord(item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix the bug' }] })))
      .toEqual([{ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'fix the bug' }] } }]);
    expect(mapCodexRolloutRecord(item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\ncwd: /w\n</environment_context>' }] }))).toEqual([]);
    expect(mapCodexRolloutRecord(item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'instructions' }] }))).toEqual([]);
  });

  it('an assistant message is a text block; reasoning is its summary as thinking', () => {
    expect(mapCodexRolloutRecord(item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] })))
      .toEqual([{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } }]);
    expect(mapCodexRolloutRecord(item({ type: 'reasoning', summary: [{ type: 'summary_text', text: 'Considering options' }], encrypted_content: 'x' })))
      .toEqual([{ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Considering options' }] } }]);
    // Encrypted reasoning with no summary has nothing to show.
    expect(mapCodexRolloutRecord(item({ type: 'reasoning', summary: [], encrypted_content: 'x' }))).toEqual([]);
  });

  it('a tool call and its output are a tool_use / tool_result pair keyed by call id', () => {
    expect(mapCodexRolloutRecord(item({ type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: 'call_1' })))
      .toEqual([{ type: 'assistant', uuid: 'call_1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'shell', input: { command: ['ls'] } }] } }]);
    expect(mapCodexRolloutRecord(item({ type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'a.ts\n' }] })))
      .toEqual([{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'a.ts\n', is_error: false }] } }]);
    expect(mapCodexRolloutRecord(item({ type: 'custom_tool_call', name: 'exec', input: 'tools.exec_command(...)', call_id: 'call_2' })))
      .toEqual([{ type: 'assistant', uuid: 'call_2', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call_2', name: 'exec', input: { input: 'tools.exec_command(...)' } }] } }]);
  });

  it('an assistant item keeps its own id as the event uuid (stable across re-reads)', () => {
    expect(mapCodexRolloutRecord(item({ type: 'message', role: 'assistant', id: 'msg_7', content: [{ type: 'output_text', text: 'done' }] })))
      .toEqual([{ type: 'assistant', uuid: 'msg_7', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }]);
  });

  it('a completed turn ends in `result`; an aborted one in the interrupt marker, then `result`', () => {
    // A rollout's assistant message has no stop_reason: without these a
    // mirror of a terminal's codex would show it working forever.
    expect(mapCodexRolloutRecord({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't' } }))
      .toEqual([{ type: 'result', subtype: 'success', is_error: false }]);
    expect(mapCodexRolloutRecord({ type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } })).toEqual([
      { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } },
      { type: 'result', subtype: 'error_during_execution', is_error: true },
    ]);
    expect(codexRolloutTurnEdge({ type: 'event_msg', payload: { type: 'task_started' } })).toBe('start');
    expect(codexRolloutTurnEdge({ type: 'event_msg', payload: { type: 'task_complete' } })).toBe('end');
    expect(codexRolloutTurnEdge({ type: 'event_msg', payload: { type: 'turn_aborted' } })).toBe('end');
    expect(codexRolloutTurnEdge(item({ type: 'message', role: 'user', content: [] }))).toBeNull();
  });

  it('ignores the CLI\'s bookkeeping records', () => {
    expect(mapCodexRolloutRecord({ type: 'session_meta', payload: { id: THREAD } })).toEqual([]);
    expect(mapCodexRolloutRecord({ type: 'event_msg', payload: { type: 'task_started' } })).toEqual([]);
    expect(mapCodexRolloutRecord({ type: 'turn_context', payload: {} })).toEqual([]);
    expect(mapCodexRolloutRecord('nonsense')).toEqual([]);
  });
});

describe('replayCodexRollout — a reply the person stopped', () => {
  // As codex 0.174.0 files an interrupted turn, and the reply RunHQ filed
  // into the thread afterwards (`thread/inject_items`): codex writes the
  // abort first, so the reply lands after the turn's end.
  const MARKER = { type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } };
  const STOPPED = { type: 'result', subtype: 'error_during_execution', is_error: true };
  const event = (payload: Record<string, unknown>) => ({ type: 'event_msg', payload });
  const interrupted = (turn: string, ask: string, partial: string | null): unknown[] => [
    event({ type: 'task_started', turn_id: turn }),
    item({ type: 'message', role: 'user', id: `msg_user_${turn}`, content: [{ type: 'input_text', text: ask }] }),
    item({ type: 'reasoning', id: `rs_${turn}`, summary: [], encrypted_content: 'x' }),
    item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<turn_aborted>\nThe previous turn was interrupted on purpose.\n</turn_aborted>' }] }),
    event({ type: 'turn_aborted', turn_id: turn, reason: 'interrupted' }),
    ...(partial === null ? [] : [item({ type: 'message', role: 'assistant', id: `msg_${turn}`, content: [{ type: 'output_text', text: partial }] })]),
  ];
  const write = (records: unknown[]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollout-'));
    const file = path.join(dir, `rollout-x-${THREAD}.jsonl`);
    fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return file;
  };

  it('replays the stopped reply before the interrupt, as the live view showed it', () => {
    const file = write([
      { type: 'session_meta', payload: { id: THREAD, cwd: '/w' } },
      ...interrupted('t1', 'write an essay', 'A lighthouse stands\nat the meeting place'),
      event({ type: 'task_started', turn_id: 't2' }),
      item({ type: 'message', role: 'user', id: 'msg_user_t2', content: [{ type: 'input_text', text: 'shorter' }] }),
      item({ type: 'message', role: 'assistant', id: 'msg_t2', content: [{ type: 'output_text', text: 'Lighthouses guide ships.' }] }),
      event({ type: 'task_complete', turn_id: 't2' }),
    ]);
    const replay = replayCodexRollout(file, { maxBytes: 1_000_000 });
    expect(replay.events).toEqual([
      { type: 'user', uuid: 'msg_user_t1', message: { role: 'user', content: [{ type: 'text', text: 'write an essay' }] } },
      { type: 'assistant', uuid: 'msg_t1', message: { role: 'assistant', content: [{ type: 'text', text: 'A lighthouse stands\nat the meeting place' }] } },
      MARKER,
      STOPPED,
      { type: 'user', uuid: 'msg_user_t2', message: { role: 'user', content: [{ type: 'text', text: 'shorter' }] } },
      { type: 'assistant', uuid: 'msg_t2', message: { role: 'assistant', content: [{ type: 'text', text: 'Lighthouses guide ships.' }] } },
      { type: 'result', subtype: 'success', is_error: false },
    ]);
    expect(replay.inFlight).toBe(false);
  });

  it('a stopped reply as the last thing in the thread still comes before its interrupt; one stopped before any reply is just the interrupt', () => {
    const last = replayCodexRollout(write([...interrupted('t1', 'a', null), ...interrupted('t2', 'b', 'half')]), { maxBytes: 1_000_000 });
    expect(last.events.map((e) => (e.type === 'assistant' ? `assistant:${(e as any).uuid}` : e.type))).toEqual(['user', 'user', 'result', 'user', 'assistant:msg_t2', 'user', 'result']);
    expect(last.events.slice(-3)).toEqual([expect.objectContaining({ uuid: 'msg_t2' }), MARKER, STOPPED]);
    expect(last.inFlight).toBe(false);
  });

  it('a turn codex starts on its own after an interrupt (a goal continuing) keeps its reply in its own turn', () => {
    const replay = replayCodexRollout(write([
      ...interrupted('t1', 'a', null),
      event({ type: 'task_started', turn_id: 't2' }),
      item({ type: 'message', role: 'assistant', id: 'msg_t2', content: [{ type: 'output_text', text: 'continuing the goal' }] }),
      event({ type: 'task_complete', turn_id: 't2' }),
    ]), { maxBytes: 1_000_000 });
    expect(replay.events.map((e) => e.type)).toEqual(['user', 'user', 'result', 'assistant', 'result']);
    expect(replay.events[1]).toEqual(MARKER);
  });
});

describe('findCodexRollout / replayCodexRollout', () => {
  it('locates the thread\'s rollout by the id in its file name, newest day first, and replays it', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollouts-'));
    const dir = path.join(root, '2026', '09', '22');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-2026-09-22T12-20-37-${THREAD}.jsonl`);
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'session_meta', payload: { id: THREAD } }),
      JSON.stringify(item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] })),
      JSON.stringify(item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] })),
    ].join('\n') + '\n');

    expect(findCodexRollout([root], THREAD)).toBe(file);
    expect(findCodexRollout([root], THREAD.toUpperCase())).toBe(file);
    expect(findCodexRollout([root], 'deadbeef-0000-4000-8000-000000000000')).toBeNull();
    expect(findCodexRollout(['/nonexistent'], THREAD)).toBeNull();

    const replay = replayCodexRollout(file, { maxBytes: 1_000_000 });
    expect(replay.trimmed).toBe(false);
    expect(replay.events.map((e) => e.type)).toEqual(['user', 'assistant']);
  });

  it('reads only the tail of a rollout past the budget and says it was trimmed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollout-'));
    const file = path.join(dir, `rollout-x-${THREAD}.jsonl`);
    const lines: string[] = [];
    // Filed with their item ids, as the CLI files a reply: the replay starts at
    // one, so a read further back can be anchored on it.
    for (let i = 0; i < 50; i++) lines.push(JSON.stringify(item({ type: 'message', role: 'assistant', id: `msg_${i}`, content: [{ type: 'output_text', text: `turn ${i} ${'x'.repeat(100)}` }] })));
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const replay = replayCodexRollout(file, { maxBytes: 1_000 });
    expect(replay.trimmed).toBe(true);
    expect(replay.events.length).toBeGreaterThan(0);
    expect(replay.events.length).toBeLessThan(50);
    // The last record is intact — the cut happened at the front.
    const last = replay.events[replay.events.length - 1] as unknown as { message: { content: Array<{ text: string }> } };
    expect(last.message.content[0].text).toMatch(/^turn 49 /);
    expect(replay.events[0]).toMatchObject({ uuid: expect.stringMatching(/^msg_/) });
  });

  it('starts a trimmed replay at a message with an id, never between a tool call and its output', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollout-'));
    const file = path.join(dir, `rollout-x-${THREAD}.jsonl`);
    const lines: string[] = [];
    for (let i = 0; i < 20; i++) {
      // An older CLI: the person's message filed without an id.
      lines.push(JSON.stringify(item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `ask ${i}` }] })));
      lines.push(JSON.stringify(item({ type: 'function_call', name: 'shell', arguments: '{}', call_id: `call_${i}` })));
      lines.push(JSON.stringify(item({ type: 'function_call_output', call_id: `call_${i}`, output: 'o'.repeat(400) })));
    }
    fs.writeFileSync(file, lines.join('\n') + '\n');
    // Smaller than one output: the newest output alone fills it.
    const replay = replayCodexRollout(file, { maxBytes: 100 });
    expect(replay.trimmed).toBe(true);
    expect(replay.events.map((e) => e.type)).toEqual(['assistant', 'user']);
    expect(replay.events[0]).toMatchObject({ uuid: 'call_19' });
  });

  it('charges the budget for what is shown, not for bookkeeping — one huge record does not evict the conversation', () => {
    // A real thread: codex writes a command's whole output into an
    // `event_msg item_completed` record (2.2 MB for one `pnpm test`), after
    // the turns the view shows — longer than one read chunk, as that one was.
    // A byte-tail read landed inside that one line and replayed nothing but
    // "Earlier messages trimmed".
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollout-'));
    const file = path.join(dir, `rollout-x-${THREAD}.jsonl`);
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'session_meta', payload: { id: THREAD } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
      JSON.stringify(item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run the tests' }] })),
      JSON.stringify(item({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Running them.' }] })),
      JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { output: 'x'.repeat(2_500_000) } } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } }),
    ].join('\n') + '\n');

    const replay = replayCodexRollout(file, { maxBytes: 10_000 });
    expect(replay.trimmed).toBe(false);
    expect(replay.inFlight).toBe(false);
    expect(replay.events.map((e) => e.type)).toEqual(['user', 'assistant', 'user', 'result']);
    expect(replay.readTo).toBe(fs.statSync(file).size);
  });
});

describe('readCodexRolloutCwd', () => {
  it('reads the directory codex recorded for the thread from its first record, and null when it does not say', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rollout-'));
    const withCwd = path.join(dir, `rollout-a-${THREAD}.jsonl`);
    fs.writeFileSync(withCwd, JSON.stringify({ type: 'session_meta', payload: { id: THREAD, cwd: '/w/project' } }) + '\n' + JSON.stringify(item({ type: 'message', role: 'user', content: [] })) + '\n');
    expect(readCodexRolloutCwd(withCwd)).toBe('/w/project');
    const without = path.join(dir, `rollout-b-${THREAD}.jsonl`);
    fs.writeFileSync(without, JSON.stringify(item({ type: 'message', role: 'user', content: [] })) + '\n');
    expect(readCodexRolloutCwd(without)).toBeNull();
    expect(readCodexRolloutCwd(path.join(dir, 'missing.jsonl'))).toBeNull();
  });
});

describe('replayCodexRollout — where a turn stands, and where a follower resumes', () => {
  const write = (lines: string[], tail = '') => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-replay-'));
    const file = path.join(dir, `rollout-2026-09-28T12-00-00-${THREAD}.jsonl`);
    fs.writeFileSync(file, lines.map((l) => l + '\n').join('') + tail);
    return file;
  };
  const started = JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } });
  const complete = JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } });
  const ask = JSON.stringify(item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }));

  it('says a turn is in flight when the last one started and has not ended', () => {
    expect(replayCodexRollout(write([started, ask]), { maxBytes: 1e6 }).inFlight).toBe(true);
    expect(replayCodexRollout(write([started, ask, complete]), { maxBytes: 1e6 }).inFlight).toBe(false);
    expect(replayCodexRollout(write([started, ask, complete, started]), { maxBytes: 1e6 }).inFlight).toBe(true);
  });

  it('stops at the last complete line: a record the TUI is still writing is left for the follower', () => {
    const partial = '{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"héllo';
    const file = write([started, ask], partial);
    const replay = replayCodexRollout(file, { maxBytes: 1e6 });
    expect(replay.readTo).toBe(fs.statSync(file).size - Buffer.byteLength(partial));
    expect(replay.events.map((e) => e.type)).toEqual(['user']);
  });
});

describe('readCodexRolloutCwd', () => {
  it('reads the cwd from a real-sized session_meta — the CLI\'s instructions make it ~20 KB', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-meta-'));
    const file = path.join(dir, `rollout-2026-09-28T12-00-00-${THREAD}.jsonl`);
    const meta = { type: 'session_meta', payload: { id: THREAD, base_instructions: { text: 'x'.repeat(20_000) }, cwd: '/w/ticket-1' } };
    fs.writeFileSync(file, JSON.stringify(meta) + '\n' + JSON.stringify(item({ type: 'message', role: 'user', content: [] })) + '\n');
    expect(readCodexRolloutCwd(file)).toBe('/w/ticket-1');
  });
});


describe('mapCodexRolloutRecord — when each item was said', () => {
  it('carries the record\'s own timestamp onto its events', () => {
    const record = { timestamp: '2026-12-10T13:32:28.378Z', type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'msg_1', content: [{ type: 'output_text', text: 'Done.' }] } };
    expect(mapCodexRolloutRecord(record)).toEqual([
      { type: 'assistant', uuid: 'msg_1', timestamp: '2026-12-10T13:32:28.378Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } },
    ]);
  });
});
