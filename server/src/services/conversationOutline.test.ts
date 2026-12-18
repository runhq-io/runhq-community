/**
 * The outline of a conversation the reader has not loaded — every message the
 * person sent, before what they hold — and how it lines up with the pages the
 * chat view reads back (an entry at or after a page's `earlier` offset is on
 * that page, drawn).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OUTLINE_PROMPT_CHARS, type ClaudeArchiveCursor } from '@runhq/server-protocol';
import { readTranscriptArchive } from './claudeSessions/transcriptArchive.js';
import { readCodexRolloutArchive } from './codexSessions/codexRolloutArchive.js';
import { ConversationOutlineIndex } from './conversationOutline.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempFile(name: string, body: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-outline-'));
  dirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
let next = 0;
const rec = (type: string, message: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type, uuid: id(next++), sessionId: 's', timestamp: '2026-12-04T00:00:00Z', message, ...extra });

/** A Claude exchange as the CLI files it: the prompt, a first reply, a tool call and its result, the closing reply. */
function exchange(t: number, filler = 'x'.repeat(3000)): string[] {
  return [
    rec('user', { role: 'user', content: `prompt ${t}` }),
    rec('assistant', { id: `a${t}`, role: 'assistant', content: [{ type: 'text', text: `looking at ${t}` }] }),
    rec('assistant', { id: `a${t}`, role: 'assistant', content: [{ type: 'tool_use', id: `tu${t}`, name: 'Bash', input: { command: 'ls' } }] }),
    rec('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${t}`, content: filler }] }),
    rec('assistant', { id: `b${t}`, role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }] }),
    rec('assistant', { id: `b${t}`, role: 'assistant', content: [{ type: 'text', text: `done ${t}` }] }),
    JSON.stringify({ type: 'last-prompt' }),
  ];
}

const uuidOf = (line: string) => (JSON.parse(line) as { uuid: string }).uuid;

describe('ConversationOutlineIndex (Claude transcript)', () => {
  it('lists every message before the cursor, each with the last thing said in reply', async () => {
    const lines = Array.from({ length: 6 }, (_, t) => exchange(t)).flat();
    const file = tempFile('s.jsonl', lines.join('\n') + '\n');
    // The reader holds exchanges 4 and 5: anchored on prompt 4.
    const anchor = uuidOf(lines[4 * 7]);
    const read = await new ConversationOutlineIndex().read(file, 'claude', { anchor });
    expect(read.kind).toBe('outline');
    if (read.kind !== 'outline') return;
    expect(read.entries.map((e) => [e.prompt, e.reply, e.uuid])).toEqual(
      [0, 1, 2, 3].map((t) => [`prompt ${t}`, `done ${t}`, uuidOf(lines[t * 7])]),
    );
  });

  it('lists exactly the messages the pages read back draw, and none they do not', async () => {
    const lines = Array.from({ length: 30 }, (_, t) => exchange(t)).flat();
    const file = tempFile('s.jsonl', lines.join('\n') + '\n');
    const first: ClaudeArchiveCursor = { anchor: uuidOf(lines[29 * 7]) };
    const read = await new ConversationOutlineIndex().read(file, 'claude', first);
    if (read.kind !== 'outline') throw new Error('unavailable');
    expect(read.entries).toHaveLength(29);

    // Page back as the chat view does; after each page, the entries at or
    // after its `earlier` are the person's messages that page drew.
    let cursor: ClaudeArchiveCursor | null = first;
    let undrawn = read.entries;
    while (cursor) {
      const page = readTranscriptArchive(file, cursor, { maxBytes: 8_000 });
      if (!page) throw new Error('cursor did not address the transcript');
      const drawn = page.events
        .filter((e) => e.type === 'user' && typeof (e.message as { content?: unknown }).content === 'string')
        .map((e) => e.uuid);
      const remaining = page.earlier === null ? [] : undrawn.filter((e) => e.offset < page.earlier!);
      expect(undrawn.slice(remaining.length).map((e) => e.uuid)).toEqual(drawn);
      undrawn = remaining;
      cursor = page.earlier === null ? null : { before: page.earlier };
    }
    expect(undrawn).toEqual([]);
  });

  it('leaves out what the person did not say, and counts pictures', async () => {
    const png = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } };
    const lines = [
      rec('user', { role: 'user', content: '<command-name>/model</command-name><command-args>sonnet</command-args>' }),
      rec('user', { role: 'user', content: '<local-command-stdout>Set model to sonnet</local-command-stdout>' }),
      rec('user', { role: 'user', content: [{ type: 'text', text: 'look at this' }, png, png] }),
      rec('user', { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] }),
      rec('user', { role: 'user', content: '<task-notification><status>completed</status><summary>Agent finished</summary></task-notification>' }),
      rec('user', { role: 'user', content: 'injected' }, { isMeta: true }),
      rec('user', { role: 'user', content: 'subagent prompt' }, { isSidechain: true }),
      rec('assistant', { role: 'assistant', content: [{ type: 'text', text: 'subagent reply' }] }, { isSidechain: true }),
      rec('assistant', { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error' }] }),
      rec('user', { role: 'user', content: [png] }),
      rec('assistant', { role: 'assistant', content: [{ type: 'text', text: 'a picture of a cat' }] }),
      rec('user', { role: 'user', content: 'held' }),
    ];
    const file = tempFile('s.jsonl', lines.join('\n') + '\n');
    const read = await new ConversationOutlineIndex().read(file, 'claude', { anchor: uuidOf(lines[11]) });
    if (read.kind !== 'outline') throw new Error('unavailable');
    expect(read.entries.map(({ prompt, images, reply }) => ({ prompt, images, reply }))).toEqual([
      { prompt: 'look at this', images: 2, reply: '' },
      { prompt: '', images: 1, reply: 'a picture of a cat' },
    ]);
  });

  it('carries only the start of a long message', async () => {
    const long = 'word '.repeat(500);
    const lines = [rec('user', { role: 'user', content: long }), rec('user', { role: 'user', content: 'held' })];
    const file = tempFile('s.jsonl', lines.join('\n') + '\n');
    const read = await new ConversationOutlineIndex().read(file, 'claude', { anchor: uuidOf(lines[1]) });
    if (read.kind !== 'outline') throw new Error('unavailable');
    expect(read.entries[0].prompt.length).toBeLessThanOrEqual(OUTLINE_PROMPT_CHARS + 1);
    expect(read.entries[0].prompt.endsWith('…')).toBe(true);
  });

  it('reads only what was appended since, and the reply to the newest message as it grows', async () => {
    const lines = Array.from({ length: 3 }, (_, t) => exchange(t)).flat();
    const file = tempFile('s.jsonl', lines.join('\n') + '\n');
    const index = new ConversationOutlineIndex();
    const first = await index.read(file, 'claude', { anchor: uuidOf(lines[2 * 7]) });
    if (first.kind !== 'outline') throw new Error('unavailable');
    expect(first.entries).toHaveLength(2);

    // Overwrite what was already read: a re-scan of it would now find nothing.
    // Only appended bytes are read, so the outline keeps what it had.
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r+');
    fs.writeSync(fd, Buffer.alloc(lines.slice(0, 7).join('\n').length, 0x20), 0, undefined, 0);
    fs.closeSync(fd);
    const more = [
      rec('assistant', { role: 'assistant', content: [{ type: 'text', text: 'and one more thing' }] }),
      ...exchange(3),
      // A line the CLI is still writing: not read until it is whole.
      '{"type":"user","message":{"role":"user","content":"half',
    ];
    fs.appendFileSync(file, more.join('\n'));
    expect(fs.statSync(file).size).toBeGreaterThan(size);

    const second = await index.read(file, 'claude', { before: size + more.slice(0, -1).join('\n').length + 1 });
    if (second.kind !== 'outline') throw new Error('unavailable');
    expect(second.entries.map((e) => [e.prompt, e.reply])).toEqual([
      ['prompt 0', 'done 0'],
      ['prompt 1', 'done 1'],
      ['prompt 2', 'and one more thing'],
      ['prompt 3', 'done 3'],
    ]);
  });

  it('serves concurrent readers from one scan', async () => {
    const lines = Array.from({ length: 50 }, (_, t) => exchange(t)).flat();
    const file = tempFile('s.jsonl', lines.join('\n') + '\n');
    const index = new ConversationOutlineIndex();
    const anchor = uuidOf(lines[49 * 7]);
    const reads = await Promise.all([1, 2, 3].map(() => index.read(file, 'claude', { anchor })));
    for (const read of reads) expect(read.kind === 'outline' && read.entries.length).toBe(49);
  });

  it('is unavailable for a cursor the transcript does not hold, or a file that is gone', async () => {
    const lines = exchange(0);
    const file = tempFile('s.jsonl', lines.join('\n') + '\n');
    const index = new ConversationOutlineIndex();
    expect(await index.read(file, 'claude', { anchor: id(999_999) })).toEqual({ kind: 'unavailable' });
    expect(await index.read(file, 'claude', { before: 3 })).toEqual({ kind: 'unavailable' });
    expect(await index.read(`${file}.gone`, 'claude', { before: 0 })).toEqual({ kind: 'unavailable' });
  });

  it('starts over when a different file takes the path', async () => {
    const index = new ConversationOutlineIndex();
    const a = exchange(0).concat(exchange(1));
    const file = tempFile('s.jsonl', a.join('\n') + '\n');
    await index.read(file, 'claude', { anchor: uuidOf(a[7]) });
    const b = exchange(7).concat(exchange(8));
    fs.rmSync(file);
    fs.writeFileSync(file, b.join('\n') + '\n');
    const read = await index.read(file, 'claude', { anchor: uuidOf(b[7]) });
    expect(read.kind === 'outline' && read.entries.map((e) => e.prompt)).toEqual(['prompt 7']);
  });
});

describe('ConversationOutlineIndex — a message refused and sent again', () => {
  // As the CLI files it (seen on file, a job's chat): the prompt, its synthetic
  // refusal, and — once the workspace can run it — the same prompt again.
  const signInRefusal = () => rec('assistant', { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: 'Failed to authenticate: this login reached its time limit and cannot be renewed.' }] }, { error: 'authentication_failed', isApiErrorMessage: true });
  const limitRefusal = () => rec('assistant', { id: 'syn', model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text: "You've hit your session limit · resets 9:50am (UTC)" }] }, { error: 'rate_limit', apiError: 'usage_limit_reached' });
  const ask = (text: string) => rec('user', { role: 'user', content: [{ type: 'text', text }] });
  const reply = (text: string) => rec('assistant', { id: `r${next}`, role: 'assistant', content: [{ type: 'text', text }] });
  const toolCall = () => rec('assistant', { id: `t${next}`, role: 'assistant', content: [{ type: 'tool_use', id: 'tu', name: 'Bash', input: { command: 'ls' } }] });
  const toolResult = () => rec('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu', content: 'ok' }] });

  async function outline(lines: string[]) {
    const tail = ask('the last message');
    const file = tempFile('s.jsonl', [...lines, tail].join('\n') + '\n');
    const read = await new ConversationOutlineIndex().read(file, 'claude', { anchor: uuidOf(tail) });
    if (read.kind !== 'outline') throw new Error('no outline');
    return read.entries.map((e) => [e.prompt, e.uuid, e.reply]);
  }

  it('lists a message refused for want of a sign-in once: the copy that ran', async () => {
    const resent = ask('explain this');
    expect(await outline([ask('explain this'), signInRefusal(), resent, reply('It means…')])).toEqual([['explain this', uuidOf(resent), 'It means…']]);
  });

  it('lists it once however many times it was refused', async () => {
    const ran = ask('explain this');
    expect(await outline([ask('explain this'), signInRefusal(), ask('explain this'), limitRefusal(), ran, reply('Sure.')])).toEqual([['explain this', uuidOf(ran), 'Sure.']]);
  });

  it('keeps the refused message when something else was sent instead', async () => {
    const lines = [ask('explain this'), signInRefusal(), ask('something else'), reply('Ok.')];
    expect((await outline(lines)).map(([prompt]) => prompt)).toEqual(['explain this', 'something else']);
  });

  it('keeps both when the same words were sent twice and both ran', async () => {
    const lines = [ask('again'), reply('Done.'), ask('again'), reply('Done again.')];
    expect((await outline(lines)).map(([prompt]) => prompt)).toEqual(['again', 'again']);
  });

  it('keeps the message when a limit stopped its turn partway, words or not', async () => {
    const lines = [ask('fix it'), toolCall(), toolResult(), limitRefusal(), ask('fix it'), reply('Fixed.')];
    expect((await outline(lines)).map(([prompt]) => prompt)).toEqual(['fix it', 'fix it']);
  });
});

describe('ConversationOutlineIndex (Codex rollout)', () => {
  const item = (payload: Record<string, unknown>) => JSON.stringify({ type: 'response_item', payload });
  const event = (payload: Record<string, unknown>) => JSON.stringify({ type: 'event_msg', payload });
  function turn(i: number, withId: boolean): string[] {
    return [
      event({ type: 'task_started', turn_id: `turn-${i}` }),
      item({ type: 'message', role: 'user', ...(withId ? { id: `msg_user_${i}` } : {}), content: [{ type: 'input_text', text: `ask ${i}` }] }),
      item({ type: 'reasoning', id: `rs_${i}`, summary: [{ type: 'summary_text', text: 'thinking' }] }),
      item({ type: 'custom_tool_call', id: `ctc_${i}`, call_id: `call_${i}`, name: 'exec', input: 'x' }),
      item({ type: 'custom_tool_call_output', id: `ctco_${i}`, call_id: `call_${i}`, output: [{ type: 'input_text', text: 'o'.repeat(3000) }] }),
      item({ type: 'message', role: 'assistant', id: `msg_reply_${i}`, content: [{ type: 'output_text', text: `answer ${i}` }] }),
      event({ type: 'task_complete', turn_id: `turn-${i}` }),
    ];
  }

  it('lists the messages before the cursor, with or without ids, lined up with the pages read back', async () => {
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: 't', cwd: '/w' } }),
      ...Array.from({ length: 12 }, (_, i) => turn(i, i % 2 === 0)).flat(),
      event({ type: 'turn_aborted' }),
    ];
    const file = tempFile('rollout.jsonl', lines.join('\n') + '\n');
    const first: ClaudeArchiveCursor = { anchor: 'msg_user_10' };
    const read = await new ConversationOutlineIndex().read(file, 'codex', first);
    if (read.kind !== 'outline') throw new Error('unavailable');
    expect(read.entries.map((e) => [e.prompt, e.reply, e.uuid])).toEqual(
      Array.from({ length: 10 }, (_, i) => [`ask ${i}`, `answer ${i}`, i % 2 === 0 ? `msg_user_${i}` : null]),
    );

    let cursor: ClaudeArchiveCursor | null = first;
    let undrawn = read.entries;
    while (cursor) {
      const page = readCodexRolloutArchive(file, cursor, { maxBytes: 8_000 });
      if (!page) throw new Error('cursor did not address the rollout');
      const drawn = page.events
        .map((e) => (e.type === 'user' ? (e.message as { content: Array<{ type: string; text?: string }> }).content[0] : null))
        .filter((block) => block?.type === 'text')
        .map((block) => block!.text);
      const remaining = page.earlier === null ? [] : undrawn.filter((e) => e.offset < page.earlier!);
      expect(undrawn.slice(remaining.length).map((e) => e.prompt)).toEqual(drawn);
      undrawn = remaining;
      cursor = page.earlier === null ? null : { before: page.earlier };
    }
    expect(undrawn).toEqual([]);
  });
});
