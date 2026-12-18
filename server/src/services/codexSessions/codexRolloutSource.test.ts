/**
 * A forked or rewound Codex thread's log is several files (codex 0.155+,
 * `history_base`). These are shaped like the ones codex 0.174.0 wrote on the
 * dev box: a thread, a rewind of it, a rewind of that, and a fork of the last.
 */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { completeLinesEnd, linesBackward } from '../../utils/jsonlBackward.js';
import { ConversationOutlineIndex } from '../conversationOutline.js';
import { readCodexRolloutArchive } from './codexRolloutArchive.js';
import { replayCodexRollout } from './codexRolloutReplay.js';
import { findCodexRollout, openCodexRollout, parseCodexRolloutName } from './codexRolloutSource.js';

const THREAD = '0e000007-0000-7000-8000-000000000000';
const REV_1 = '0e000008-0000-7000-8000-000000000000';
const REV_2 = '0e000009-0000-7000-8000-000000000000';
const FORK = '0e00000a-0000-7000-8000-000000000000';

const item = (payload: Record<string, unknown>) => ({ type: 'response_item', payload });
const user = (text: string, id: string) => item({ type: 'message', role: 'user', id, content: [{ type: 'input_text', text }] });
const reply = (text: string, id: string) => item({ type: 'message', role: 'assistant', id, content: [{ type: 'output_text', text }] });
const meta = (id: string, timestamp: string, base?: { thread_id: string; end_byte_offset: number }) =>
  ({ type: 'session_meta', payload: { id, timestamp, ...(base ? { history_base: { ...base, end_ordinal_exclusive: 0 } } : {}) } });
const text = (records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';
const bytes = (records: unknown[]) => Buffer.byteLength(text(records));

/** The conversation after both rewinds. */
const HISTORY = ['user:one', 'assistant:ONE', 'user:two', 'assistant:TWO', 'user:three again', 'assistant:THREE AGAIN', 'user:four again', 'assistant:FOUR AGAIN'];

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function sessionsRoot(): { root: string; day: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-chain-'));
  roots.push(root);
  const day = path.join(root, '2026', '12', '07');
  fs.mkdirSync(day, { recursive: true });
  return { root, day };
}

/** The thread (3 turns), rewound to before turn 3 and continued for two, rewound again to before the last of those, then forked. */
function chain() {
  const { root, day } = sessionsRoot();
  const first = [meta(THREAD, '2026-12-07T13:49:00.100Z'), user('one', 'u1'), reply('ONE', 'a1'), user('two', 'u2'), reply('TWO', 'a2'), user('three', 'u3'), reply('THREE', 'a3')];
  const original = path.join(day, `rollout-2026-12-07T13-49-00-${THREAD}.jsonl`);
  fs.writeFileSync(original, text(first));
  // Rewound to before `three`: everything up to there is the original's, by reference.
  const rev1Records = [meta(THREAD, '2026-12-07T13:49:23.200Z', { thread_id: THREAD, end_byte_offset: bytes(first.slice(0, 5)) }), user('three again', 'u3b'), reply('THREE AGAIN', 'a3b'), user('four', 'u4'), reply('FOUR', 'a4')];
  const rev1 = path.join(day, `rollout-2026-12-07T13-49-23-${THREAD}_${REV_1}.jsonl`);
  fs.writeFileSync(rev1, text(rev1Records));
  // Rewound to before `four`: a cut inside the first rewind's file, which rests on the original in turn.
  const rev2Records = [meta(THREAD, '2026-12-07T13:49:27.300Z', { thread_id: REV_1, end_byte_offset: bytes(rev1Records.slice(0, 3)) }), user('four again', 'u4b'), reply('FOUR AGAIN', 'a4b')];
  const rev2 = path.join(day, `rollout-2026-12-07T13-49-27-${THREAD}_${REV_2}.jsonl`);
  fs.writeFileSync(rev2, text(rev2Records));
  // A fork of the thread as it then stood.
  const forkRecords = [meta(FORK, '2026-12-07T13:49:27.900Z', { thread_id: REV_2, end_byte_offset: bytes(rev2Records) }), user('forked', 'uf'), reply('FORKED', 'af')];
  const fork = path.join(day, `rollout-2026-12-07T13-49-27-${FORK}.jsonl`);
  fs.writeFileSync(fork, text(forkRecords));
  return { root, day, original, rev1, rev2, fork, first, rev1Records, rev2Records, forkRecords };
}

/** What a reader of the Formatted view sees: who said what, in order. */
function said(events: Array<Record<string, unknown>>): string[] {
  return events.map((e) => {
    const content = (e.message as { content: Array<{ text?: string }> }).content;
    return `${e.type}:${content[0].text}`;
  });
}

describe('parseCodexRolloutName', () => {
  it('reads the thread id, and the revision id a rewind adds', () => {
    expect(parseCodexRolloutName(`rollout-2026-12-07T13-49-00-${THREAD}.jsonl`)).toEqual({ time: '2026-12-07T13-49-00', threadId: THREAD, revisionId: null });
    expect(parseCodexRolloutName(`rollout-2026-12-07T13-49-23-${THREAD}_${REV_1}.jsonl`)).toEqual({ time: '2026-12-07T13-49-23', threadId: THREAD, revisionId: REV_1 });
    expect(parseCodexRolloutName('notes.jsonl')).toBeNull();
  });
});

describe('findCodexRollout — the file a thread is written to now', () => {
  it('is the newest rewind\'s file, not the thread\'s first', () => {
    const { root, rev2, fork } = chain();
    expect(findCodexRollout([root], THREAD)).toBe(rev2);
    expect(findCodexRollout([root], FORK)).toBe(fork);
    // A revision is not a thread.
    expect(findCodexRollout([root], REV_1)).toBeNull();
  });

  it('tells two rewinds in one second apart by when each was started', () => {
    const { root, day } = sessionsRoot();
    fs.writeFileSync(path.join(day, `rollout-2026-12-07T13-49-00-${THREAD}.jsonl`), text([meta(THREAD, '2026-12-07T13:49:00.100Z')]));
    // Named so the older one sorts last by name alone.
    const older = path.join(day, `rollout-2026-12-07T13-49-27-${THREAD}_${REV_2}.jsonl`);
    const newer = path.join(day, `rollout-2026-12-07T13-49-27-${THREAD}_${REV_1}.jsonl`);
    fs.writeFileSync(older, text([meta(THREAD, '2026-12-07T13:49:27.100Z', { thread_id: THREAD, end_byte_offset: 0 })]));
    fs.writeFileSync(newer, text([meta(THREAD, '2026-12-07T13:49:27.800Z', { thread_id: THREAD, end_byte_offset: 0 })]));
    expect(findCodexRollout([root], THREAD)).toBe(newer);
  });
});

describe('openCodexRollout — the whole conversation as one run of bytes', () => {
  it('a thread with one file reads as that file', () => {
    const { original, first } = chain();
    const source = openCodexRollout(original);
    try {
      expect(source.size).toBe(bytes(first));
      expect(source.inherited).toBe(0);
      expect(source.baseMissing).toBe(false);
      const buffer = Buffer.alloc(source.size);
      expect(source.read(buffer, source.size, 0)).toBe(source.size);
      expect(buffer.toString()).toBe(text(first));
    } finally { source.close(); }
  });

  it('a rewound thread is the base\'s prefix, then its own file — through every base in turn', () => {
    const { rev2, fork, first, rev1Records, rev2Records, forkRecords } = chain();
    const whole = text(first.slice(0, 5)) + text(rev1Records.slice(0, 3)) + text(rev2Records);
    const source = openCodexRollout(rev2);
    try {
      expect(source.size).toBe(Buffer.byteLength(whole));
      expect(source.inherited).toBe(Buffer.byteLength(whole) - bytes(rev2Records));
      const buffer = Buffer.alloc(source.size + 10);
      expect(source.read(buffer, buffer.length, 0)).toBe(source.size);
      expect(buffer.subarray(0, source.size).toString()).toBe(whole);
      // A read that starts in one file and ends in the next.
      const across = Buffer.alloc(40);
      expect(source.read(across, 40, bytes(first.slice(0, 5)) - 20)).toBe(40);
      expect(across.toString()).toBe(whole.slice(bytes(first.slice(0, 5)) - 20, bytes(first.slice(0, 5)) + 20));
      expect(source.read(Buffer.alloc(8), 8, source.size)).toBe(0);
      // The backwards line reader walks it as one file.
      const lines = [...linesBackward(source, completeLinesEnd(source, source.size))].map((l) => l.line.toString()).reverse();
      expect(lines.join('\n') + '\n').toBe(whole);
    } finally { source.close(); }

    const forked = openCodexRollout(fork);
    try {
      expect(forked.size).toBe(Buffer.byteLength(whole) + bytes(forkRecords));
    } finally { forked.close(); }
  });

  it('a base that is gone leaves the history starting at what there is, and says so', () => {
    const { rev1, rev2, rev2Records } = chain();
    fs.rmSync(rev1);
    const source = openCodexRollout(rev2);
    try {
      expect(source.baseMissing).toBe(true);
      expect(source.size).toBe(bytes(rev2Records));
      expect(source.inherited).toBe(0);
    } finally { source.close(); }
    expect(replayCodexRollout(rev2, { maxBytes: 1_000_000 })).toMatchObject({ trimmed: true });
  });

  it('files naming each other as base end the walk instead of looping', () => {
    const { root, day } = sessionsRoot();
    const a = path.join(day, `rollout-2026-12-07T13-49-00-${THREAD}.jsonl`);
    const b = path.join(day, `rollout-2026-12-07T13-49-01-${FORK}.jsonl`);
    fs.writeFileSync(a, text([meta(THREAD, 't', { thread_id: FORK, end_byte_offset: 10 })]));
    fs.writeFileSync(b, text([meta(FORK, 't', { thread_id: THREAD, end_byte_offset: 10 })]));
    const source = openCodexRollout(a, [root]);
    try {
      expect(source.baseMissing).toBe(true);
      expect(source.inherited).toBe(10);
    } finally { source.close(); }
  });
});

describe('a rewound or forked thread in the chat', () => {
  it('replays the conversation as it now stands, and follows only the thread\'s own file', () => {
    const { rev2, fork, rev2Records, forkRecords } = chain();
    const replay = replayCodexRollout(rev2, { maxBytes: 1_000_000 });
    expect(said(replay.events as Array<Record<string, unknown>>)).toEqual(HISTORY);
    expect(replay.trimmed).toBe(false);
    // Where a follower of the file itself picks up: its end, not the conversation's length.
    expect(replay.readTo).toBe(bytes(rev2Records));

    const forked = replayCodexRollout(fork, { maxBytes: 1_000_000 });
    expect(said(forked.events as Array<Record<string, unknown>>)).toEqual([...HISTORY, 'user:forked', 'assistant:FORKED']);
    expect(forked.readTo).toBe(bytes(forkRecords));
  });

  it('pages back from the thread\'s own file into the history it rests on', () => {
    const { fork } = chain();
    const page = readCodexRolloutArchive(fork, { anchor: 'uf' }, { maxBytes: 1_000_000 });
    expect(page).not.toBeNull();
    if (!page) return;
    expect(said(page.events as Array<Record<string, unknown>>)).toEqual(HISTORY);
    expect(page.earlier).toBeNull();
  });

  it('outlines the messages from before the cursor, the inherited ones included', async () => {
    const { fork } = chain();
    const read = await new ConversationOutlineIndex().read(fork, 'codex', { anchor: 'uf' });
    expect(read.kind).toBe('outline');
    if (read.kind !== 'outline') return;
    expect(read.entries.map((e) => [e.prompt, e.reply])).toEqual([['one', 'ONE'], ['two', 'TWO'], ['three again', 'THREE AGAIN'], ['four again', 'FOUR AGAIN']]);
  });
});
