/**
 * Paging a long Codex conversation back from its opening read to its start.
 *
 * The rollouts here are shaped like the CLI's own (codex 0.5x, the dev box's
 * `~/.codex/sessions`): every turn bracketed by `task_started` /
 * `task_complete`, reasoning and tool calls filed with their item ids, tool
 * output both as a `*_output` item and as an `event_msg item_completed` copy,
 * and token bookkeeping in between. Older CLIs filed the person's message
 * with no id; both shapes are paged.
 *
 * The reader is driven the way the chat view drives it
 * (conversationReplay.ts): the first read anchored on the oldest message held
 * that has an id, every read after it from the `earlier` offset the last one
 * handed back.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isFiledMainMessage, type ClaudeArchiveCursor } from '@runhq/server-protocol';
import type { ClaudeStreamEvent } from '../ClaudeCodeSessionManager.js';
import { readCodexRolloutArchive } from './codexRolloutArchive.js';
import { replayCodexRollout } from './codexRolloutReplay.js';

const THREAD = '0e000006-0000-7000-8000-000000000000';
const item = (payload: Record<string, unknown>) => ({ type: 'response_item', payload });
const event = (payload: Record<string, unknown>) => ({ type: 'event_msg', payload });

/** One turn as the CLI files it: `parallel` tool calls issued together, then their outputs. */
function turn(i: number, opts: { userIds: boolean; calls: number; parallel: boolean; outputBytes: number; stopped?: boolean }): unknown[] {
  const records: unknown[] = [
    event({ type: 'task_started', turn_id: `turn-${i}` }),
    { type: 'turn_context', payload: { cwd: '/w', model: 'gpt-5-codex' } },
    item({ type: 'message', role: 'user', ...(opts.userIds ? { id: `msg_user_${i}` } : {}), content: [{ type: 'input_text', text: `ask ${i}` }] }),
    item({ type: 'reasoning', id: `rs_${i}_0`, summary: [{ type: 'summary_text', text: `thinking about ${i}` }], encrypted_content: 'x'.repeat(200) }),
  ];
  const call = (c: number) => item({ type: 'custom_tool_call', id: `ctc_${i}_${c}`, call_id: `call_${i}_${c}`, name: 'exec', input: `tools.exec_command({cmd:"step ${i}.${c}"})` });
  const output = (c: number) => [
    item({ type: 'custom_tool_call_output', id: `ctco_${i}_${c}`, call_id: `call_${i}_${c}`, output: [{ type: 'input_text', text: `out ${i}.${c} ${'o'.repeat(opts.outputBytes)}` }] }),
    event({ type: 'item_completed', item: { call_id: `call_${i}_${c}`, output: 'o'.repeat(opts.outputBytes * 4) } }),
    event({ type: 'token_count', info: { total: i * 100 + c } }),
  ];
  if (opts.parallel) {
    for (let c = 0; c < opts.calls; c++) records.push(call(c));
    for (let c = 0; c < opts.calls; c++) records.push(...output(c));
  } else {
    for (let c = 0; c < opts.calls; c++) records.push(call(c), ...output(c));
  }
  if (opts.stopped) {
    // Interrupted mid-reply: codex files the abort, and the reply RunHQ filed
    // into the thread for it (thread/inject_items) lands after.
    records.push(
      item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<turn_aborted>\ninterrupted\n</turn_aborted>' }] }),
      event({ type: 'turn_aborted', turn_id: `turn-${i}`, reason: 'interrupted' }),
      item({ type: 'message', role: 'assistant', id: `msg_reply_${i}`, content: [{ type: 'output_text', text: `answer ${i} (stopped)` }] }),
    );
    return records;
  }
  records.push(
    item({ type: 'message', role: 'assistant', id: `msg_reply_${i}`, content: [{ type: 'output_text', text: `answer ${i}` }] }),
    event({ type: 'task_complete', turn_id: `turn-${i}` }),
  );
  return records;
}

function writeRollout(turns: number, opts: { userIds: boolean; stopped?: (i: number) => boolean }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-archive-'));
  const file = path.join(dir, `rollout-2026-10-19T02-33-03-${THREAD}.jsonl`);
  const records: unknown[] = [
    { type: 'session_meta', payload: { id: THREAD, cwd: '/w', base_instructions: { text: 'b'.repeat(20_000) } } },
    item({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'instructions' }] }),
    item({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>\ncwd: /w\n</environment_context>' }] }),
  ];
  for (let i = 0; i < turns; i++) {
    records.push(...turn(i, { userIds: opts.userIds, calls: 1 + (i % 4), parallel: i % 3 === 0, outputBytes: 300 + (i % 5) * 400, stopped: opts.stopped?.(i) }));
  }
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

/** The chat view's first cursor (conversationReplay.ts `archiveCursorFor`). */
function firstCursor(events: ClaudeStreamEvent[]): ClaudeArchiveCursor | null {
  const oldest = events.find(isFiledMainMessage);
  return oldest ? { anchor: oldest.uuid } : null;
}

/** Every tool result on a page has its call on that page. */
function expectNoSplitCall(events: ClaudeStreamEvent[]) {
  const calls = new Set<string>();
  for (const e of events) {
    const content = (e.message as { content?: Array<Record<string, unknown>> } | undefined)?.content ?? [];
    for (const block of content) {
      if (block.type === 'tool_use') calls.add(block.id as string);
      if (block.type === 'tool_result') expect(calls.has(block.tool_use_id as string)).toBe(true);
    }
  }
}

/** Read the opening page, then page back to the start the way the view does; the pages, oldest first. */
function pageBack(file: string, openingBytes: number, pageBytes: number) {
  const opening = replayCodexRollout(file, { maxBytes: openingBytes });
  const pages: ClaudeStreamEvent[][] = [opening.events];
  let cursor = opening.trimmed ? firstCursor(opening.events) : null;
  let reads = 0;
  while (cursor) {
    const page = readCodexRolloutArchive(file, cursor, { maxBytes: pageBytes });
    expect(page).not.toBeNull();
    pages.unshift(page!.events);
    cursor = page!.earlier === null ? null : { before: page!.earlier };
    if (++reads > 10_000) throw new Error('paging did not reach the start');
  }
  return { opening, pages, reads };
}

describe('readCodexRolloutArchive — paging a Codex conversation back to its start', () => {
  for (const userIds of [true, false]) {
    it(`returns every turn exactly once, in order (${userIds ? 'person messages filed with ids' : 'an older CLI: person messages filed without ids'})`, () => {
      const file = writeRollout(60, { userIds });
      const whole = replayCodexRollout(file, { maxBytes: Number.MAX_SAFE_INTEGER });
      expect(whole.trimmed).toBe(false);

      const { opening, pages, reads } = pageBack(file, 6_000, 4_096);

      expect(opening.trimmed).toBe(true);
      expect(reads).toBeGreaterThan(3);
      // Folded together, the pages are the whole conversation: nothing twice,
      // nothing missing, nothing out of order.
      expect(pages.flat()).toEqual(whole.events);
      for (let i = 0; i < 60; i++) {
        const asked = pages.flat().filter((e) => JSON.stringify(e).includes(`"ask ${i}"`));
        expect(asked).toHaveLength(1);
      }
      for (const page of pages) {
        expect(page.length).toBeGreaterThan(0);
        expectNoSplitCall(page);
      }
    });
  }

  for (const [userIds, pageBytes] of [[true, 4_096], [true, 600], [false, 4_096], [false, 600]] as const) {
    it(`pages a conversation with stopped replies: each before its interrupt, nothing twice (${pageBytes}-byte pages, person messages ${userIds ? 'with' : 'without'} ids)`, () => {
      const file = writeRollout(40, { userIds, stopped: (i) => i % 3 === 1 });
      const whole = replayCodexRollout(file, { maxBytes: Number.MAX_SAFE_INTEGER });
      const { pages } = pageBack(file, 6_000, pageBytes);
      expect(pages.flat()).toEqual(whole.events);
      const flat = whole.events;
      const markers = flat.flatMap((e, i) => (e.type === 'user' && JSON.stringify(e).includes('[Request interrupted by user]') ? [i] : []));
      expect(markers).toHaveLength(Array.from({ length: 40 }, (_, i) => i).filter((i) => i % 3 === 1).length);
      for (const at of markers) expect(JSON.stringify(flat[at - 1])).toContain('(stopped)');
    });
  }

  it('starts a page at something the person said when one is within reach', () => {
    // A turn here shows at most ~9 KB: one always starts within twice 20 KB.
    for (const userIds of [true, false]) {
      const file = writeRollout(30, { userIds });
      const { pages } = pageBack(file, 20_000, 20_000);
      expect(pages.length).toBeGreaterThan(2);
      // Every page but the file's first starts a turn — but an opening read
      // starts at a message the next read can be anchored on, and an older
      // CLI's person message has no id: that one starts at a step of a reply.
      const opening = pages[pages.length - 1];
      for (const page of userIds ? pages.slice(1) : pages.slice(1, -1)) {
        expect(page[0]).toMatchObject({ type: 'user', message: { content: [{ type: 'text', text: expect.stringMatching(/^ask /) }] } });
      }
      if (!userIds) {
        expect(isFiledMainMessage(opening[0]) && opening[0].type === 'assistant').toBe(true);
      }
    }
  });

  it('never ends a page between parallel tool calls and their outputs, however small the budget', () => {
    const file = writeRollout(12, { userIds: true });
    const whole = replayCodexRollout(file, { maxBytes: Number.MAX_SAFE_INTEGER });
    // The opening read at the least budget there is, and every page after it
    // at the least a read may ask for.
    const { pages } = pageBack(file, 1, 1);
    expect(pages.length).toBeGreaterThan(5);
    expect(pages.flat()).toEqual(whole.events);
    for (const page of pages) expectNoSplitCall(page);
  });

  it('a `through` cursor ends the read just after the message it names', () => {
    const file = writeRollout(5, { userIds: true });
    const page = readCodexRolloutArchive(file, { through: 'msg_reply_2' }, { maxBytes: 1_000_000 });
    expect(page?.earlier).toBeNull();
    expect(page?.events.at(-1)).toMatchObject({ uuid: 'msg_reply_2' });
  });

  it('says it does not address this rollout: an unknown or malformed anchor, an offset that is not a line start', () => {
    const file = writeRollout(3, { userIds: true });
    expect(readCodexRolloutArchive(file, { anchor: 'msg_nowhere' }, { maxBytes: 4_096 })).toBeNull();
    expect(readCodexRolloutArchive(file, { anchor: '"msg_reply_1"' }, { maxBytes: 4_096 })).toBeNull();
    // A call's id is named by its output and the CLI's bookkeeping too; only the call is the message.
    expect(readCodexRolloutArchive(file, { anchor: 'ctco_1_0' }, { maxBytes: 4_096 })).toBeNull();
    expect(readCodexRolloutArchive(file, { before: 7 }, { maxBytes: 4_096 })).toBeNull();
    expect(readCodexRolloutArchive(file, { before: fs.statSync(file).size + 1 }, { maxBytes: 4_096 })).toBeNull();
    expect(readCodexRolloutArchive(file, { before: 0 }, { maxBytes: 4_096 })).toEqual({ events: [], earlier: null });
  });

  it('an anchor on a tool call reads back to just before that call, its output not included', () => {
    const file = writeRollout(4, { userIds: true });
    const page = readCodexRolloutArchive(file, { anchor: 'call_2_1' }, { maxBytes: 1_000_000 });
    // custom_tool_call is replayed under its own item id, not the call id.
    expect(page).toBeNull();
    const byItem = readCodexRolloutArchive(file, { anchor: 'ctc_2_1' }, { maxBytes: 1_000_000 });
    expect(byItem?.events.at(-1)).toMatchObject({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call_2_0' }] } });
    expect(JSON.stringify(byItem?.events)).not.toContain('"call_2_1"');
  });

  it('ignores a record the CLI is still writing at the end', () => {
    const file = writeRollout(20, { userIds: true });
    fs.appendFileSync(file, '{"type":"response_item","payload":{"type":"message","role":"assistant","id":"msg_partial","content":[{"type":"output_text","text":"hé');
    const opening = replayCodexRollout(file, { maxBytes: 6_000 });
    const cursor = firstCursor(opening.events)!;
    const page = readCodexRolloutArchive(file, cursor, { maxBytes: 4_096 });
    expect(page).not.toBeNull();
    expect(JSON.stringify(page!.events)).not.toContain('msg_partial');
  });
});
