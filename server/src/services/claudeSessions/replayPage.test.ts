import { describe, expect, it } from 'vitest';
import { replayPage } from './replayPage.js';
import type { ClaudeStreamEvent } from './transcriptRecords.js';

/** A conversation of `turns` exchanges: prompt → assistant text + tool call → result → assistant text. */
function conversation(turns: number, filler = 'x'.repeat(2000)): ClaudeStreamEvent[] {
  const log: ClaudeStreamEvent[] = [{ type: 'runhq:trimmed' }];
  let seq = 0;
  const push = (event: ClaudeStreamEvent) => log.push({ ...event, runhqSeq: seq++ });
  push({ type: 'runhq:session', claudeSessionId: 's' });
  for (let t = 0; t < turns; t++) {
    push({ type: 'user', message: { role: 'user', content: `prompt ${t}` } });
    push({ type: 'assistant', message: { id: `a${t}`, content: [{ type: 'text', text: filler }] } });
    push({ type: 'assistant', message: { id: `a${t}`, content: [{ type: 'tool_use', id: `tu${t}`, name: 'Bash', input: { command: filler } }] } });
    push({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${t}`, content: filler }] } });
    push({ type: 'assistant', message: { id: `b${t}`, content: [{ type: 'text', text: `done ${t}` }] } });
    push({ type: 'result', subtype: 'success' });
  }
  return log;
}

/** Read every page, newest first, the way a client does. */
function readAll(log: ClaudeStreamEvent[], tailBytes: number, pageBytes: number): ClaudeStreamEvent[][] {
  const pages: ClaudeStreamEvent[][] = [];
  let page = replayPage(log, { maxBytes: tailBytes });
  pages.push(page.events);
  while (page.earlier !== null) {
    page = replayPage(log, { before: page.earlier, maxBytes: pageBytes });
    pages.push(page.events);
  }
  return pages;
}

describe('replayPage', () => {
  it('returns the whole log, with nothing earlier, when it fits', () => {
    const log = conversation(2);
    const page = replayPage(log, { maxBytes: 1_000_000 });
    expect(page.events).toEqual(log);
    expect(page.earlier).toBeNull();
  });

  it('sends the newest part first and the rest in pages that rebuild the log exactly', () => {
    const log = conversation(40);
    const pages = readAll(log, 8_000, 20_000);
    expect(pages.length).toBeGreaterThan(3);
    // The tail is the end of the conversation.
    expect(pages[0].at(-1)).toBe(log.at(-1));
    // Pages read newest-first, put back oldest-first, are the log — no gap, no overlap.
    expect(pages.reverse().flat()).toEqual(log);
  });

  it('starts every page at a message: never on a tool result, never mid-message', () => {
    const log = conversation(40);
    const pages = readAll(log, 5_000, 5_000);
    for (const page of pages.slice(0, -1)) {
      const first = page[0];
      const content = (first.message as { content?: unknown } | undefined)?.content;
      expect(Array.isArray(content) && content.some((b: { type?: string }) => b.type === 'tool_result')).toBe(false);
      if (first.type === 'assistant') {
        const id = (first.message as { id: string }).id;
        const before = log[log.indexOf(first) - 1];
        expect((before.message as { id?: string } | undefined)?.id).not.toBe(id);
      }
    }
  });

  it('starts at what the person said when that is near, so an exchange is read from its question', () => {
    const log = conversation(40);
    const page = replayPage(log, { maxBytes: 8_000 });
    expect(page.events[0].type).toBe('user');
    expect(typeof (page.events[0].message as { content: unknown }).content).toBe('string');
  });

  it('falls back to a message start when the person last spoke far back (one prompt, a long run of work)', () => {
    const log: ClaudeStreamEvent[] = [{ type: 'user', message: { content: 'build it' }, runhqSeq: 0 }];
    for (let i = 1; i < 200; i++) {
      log.push({ type: 'assistant', message: { id: `m${i}`, content: [{ type: 'text', text: 'y'.repeat(1000) }] }, runhqSeq: i });
    }
    const page = replayPage(log, { maxBytes: 10_000 });
    expect(page.events.length).toBeLessThan(30);
    expect(page.events[0].type).toBe('assistant');
    expect(page.earlier).toBe(page.events[0].runhqSeq);
  });

  it('holds at least the budget when there is that much (a page is never cut short)', () => {
    const log = conversation(40);
    const page = replayPage(log, { maxBytes: 30_000 });
    expect(JSON.stringify(page.events).length).toBeGreaterThanOrEqual(30_000);
  });

  it('addresses pages by sequence, so a ring that trimmed its front in between still reads on', () => {
    const log = conversation(40);
    const tail = replayPage(log, { maxBytes: 8_000 });
    // The ring drops its oldest half before the next read.
    const trimmed = [{ type: 'runhq:trimmed' }, ...log.slice(log.length / 2)];
    const rest: ClaudeStreamEvent[][] = [];
    let page = replayPage(trimmed, { before: tail.earlier!, maxBytes: 20_000 });
    rest.push(page.events);
    while (page.earlier !== null) {
      page = replayPage(trimmed, { before: page.earlier, maxBytes: 20_000 });
      rest.push(page.events);
    }
    const rebuilt = [...rest.reverse().flat(), ...tail.events];
    expect(rebuilt).toEqual(trimmed);
    // The trim marker comes with the oldest page, so the reader learns of the cut.
    expect(rebuilt[0]).toEqual({ type: 'runhq:trimmed' });
  });

  it('answers an empty page when nothing is held before the cursor', () => {
    const log = conversation(3);
    expect(replayPage(log, { before: -5, maxBytes: 10_000 })).toEqual({ events: [{ type: 'runhq:trimmed' }], earlier: null });
    expect(replayPage([], { maxBytes: 10_000 })).toEqual({ events: [], earlier: null });
  });
});
