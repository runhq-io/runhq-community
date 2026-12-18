import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readTranscriptArchive, type TranscriptArchiveCursor } from './transcriptArchive.js';
import { parseTranscriptLines, transcriptToEvents, type ClaudeStreamEvent } from './transcriptRecords.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

let uuidCounter = 0;
/** A record uuid in the CLI's form, unique per call. */
function uuid(): string {
  const n = (uuidCounter++).toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${n}`;
}

/**
 * Transcript lines as the CLI files a conversation of `turns` exchanges —
 * prompt, a two-block assistant message (text + tool call), the tool's result,
 * the closing reply — with the bookkeeping records it interleaves.
 */
function transcriptLines(turns: number, filler = 'x'.repeat(2000)): string[] {
  const lines: string[] = [JSON.stringify({ type: 'queue-operation', operation: 'enqueue' })];
  const rec = (type: string, message: unknown) => JSON.stringify({ type, uuid: uuid(), sessionId: 's', timestamp: '2026-10-07T00:00:00Z', message });
  for (let t = 0; t < turns; t++) {
    lines.push(rec('user', { role: 'user', content: `prompt ${t}` }));
    lines.push(JSON.stringify({ type: 'attachment', uuid: uuid() }));
    lines.push(rec('assistant', { id: `a${t}`, role: 'assistant', content: [{ type: 'text', text: filler }] }));
    lines.push(rec('assistant', { id: `a${t}`, role: 'assistant', content: [{ type: 'tool_use', id: `tu${t}`, name: 'Bash', input: { command: 'ls' } }] }));
    lines.push(rec('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${t}`, content: filler }] }));
    lines.push(rec('assistant', { id: `b${t}`, role: 'assistant', content: [{ type: 'text', text: `done ${t}` }] }));
    lines.push(JSON.stringify({ type: 'last-prompt' }));
  }
  return lines;
}

function writeTranscript(lines: string[], trailing = ''): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-archive-'));
  dirs.push(dir);
  const file = path.join(dir, 's.jsonl');
  fs.writeFileSync(file, lines.join('\n') + '\n' + trailing);
  return file;
}

/** Every page before `first`, oldest page first, the way a reader pages back. */
function readBack(file: string, first: TranscriptArchiveCursor, maxBytes: number): ClaudeStreamEvent[][] {
  const pages: ClaudeStreamEvent[][] = [];
  let cursor: TranscriptArchiveCursor | null = first;
  while (cursor) {
    const page = readTranscriptArchive(file, cursor, { maxBytes });
    if (!page) throw new Error('cursor did not address the transcript');
    pages.unshift(page.events);
    cursor = page.earlier === null ? null : { before: page.earlier };
  }
  return pages;
}

describe('readTranscriptArchive', () => {
  it('reads back from a trimmed seed to the start, with nothing missing or repeated', () => {
    const lines = transcriptLines(40);
    const file = writeTranscript(lines);
    const records = parseTranscriptLines(lines.join('\n'));
    const whole = transcriptToEvents(records, { maxBytes: 100_000_000 });
    const seed = transcriptToEvents(records, { maxBytes: 30_000 });
    expect(seed.trimmed).toBe(true);

    const anchor = seed.events[0].uuid as string;
    const pages = readBack(file, { anchor }, 20_000);
    expect(pages.length).toBeGreaterThan(2);
    expect([...pages.flat(), ...seed.events]).toEqual(whole.events);
  });

  it('starts each page at something the person said when one is within reach', () => {
    const file = writeTranscript(transcriptLines(40));
    const records = parseTranscriptLines(fs.readFileSync(file, 'utf8'));
    const all = transcriptToEvents(records, { maxBytes: 100_000_000 }).events;
    const last = all[all.length - 1].uuid as string;
    const pages = readBack(file, { anchor: last }, 12_000);
    for (const page of pages) {
      expect(page[0].type).toBe('user');
      expect(typeof (page[0].message as { content: unknown }).content).toBe('string');
    }
  });

  it('never starts a page on a tool result or inside a message when no person message is near', () => {
    // One long run of tool use after a single prompt: no person message to cut at.
    const lines: string[] = [JSON.stringify({ type: 'user', uuid: uuid(), message: { role: 'user', content: 'go' } })];
    for (let i = 0; i < 60; i++) {
      lines.push(JSON.stringify({ type: 'assistant', uuid: uuid(), message: { id: `m${i}`, content: [{ type: 'text', text: 'y'.repeat(1500) }] } }));
      lines.push(JSON.stringify({ type: 'assistant', uuid: uuid(), message: { id: `m${i}`, content: [{ type: 'tool_use', id: `t${i}`, name: 'Read', input: {} }] } }));
      lines.push(JSON.stringify({ type: 'user', uuid: uuid(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `t${i}`, content: 'z'.repeat(1500) }] } }));
    }
    const file = writeTranscript(lines);
    const records = parseTranscriptLines(lines.join('\n'));
    const all = transcriptToEvents(records, { maxBytes: 100_000_000 }).events;
    const pages = readBack(file, { anchor: all[all.length - 1].uuid as string }, 8_000);
    expect(pages.length).toBeGreaterThan(3);
    for (const page of pages.slice(1)) {
      const first = page[0] as { type: string; message: { id?: string; content: Array<{ type: string }> } };
      expect(first.type).toBe('assistant');
      expect(first.message.content[0].type).toBe('text'); // the first block of its message
    }
    expect([...pages.flat(), all[all.length - 1]]).toEqual(all);
  });

  it('reads through a record, inclusive, when that is the newest the reader lacks', () => {
    const lines = transcriptLines(6);
    const file = writeTranscript(lines);
    const whole = transcriptToEvents(parseTranscriptLines(lines.join('\n')), { maxBytes: 100_000_000 }).events;
    const through = whole[whole.length - 3].uuid as string;
    const pages = readBack(file, { through }, 4_000);
    expect(pages.flat()).toEqual(whole.slice(0, -2));
    expect(readTranscriptArchive(file, { through: '00000000-0000-4000-8000-ffffffffffff' }, { maxBytes: 10_000 })).toBeNull();
  });

  it('answers null for a cursor that does not address the transcript', () => {
    const lines = transcriptLines(3);
    const file = writeTranscript(lines);
    expect(readTranscriptArchive(file, { anchor: '00000000-0000-4000-8000-ffffffffffff' }, { maxBytes: 10_000 })).toBeNull();
    expect(readTranscriptArchive(file, { anchor: 'not-a-uuid' }, { maxBytes: 10_000 })).toBeNull();
    expect(readTranscriptArchive(file, { before: 5 }, { maxBytes: 10_000 })).toBeNull(); // mid-line
    expect(readTranscriptArchive(file, { before: fs.statSync(file).size + 100 }, { maxBytes: 10_000 })).toBeNull();
    expect(readTranscriptArchive(file, { before: -1 }, { maxBytes: 10_000 })).toBeNull();
    expect(readTranscriptArchive(file, { before: 1.5 }, { maxBytes: 10_000 })).toBeNull();
  });

  it('does not take a uuid quoted inside a message for the record itself', () => {
    const target = uuid();
    const lines = [
      JSON.stringify({ type: 'user', uuid: uuid(), message: { role: 'user', content: 'first' } }),
      JSON.stringify({ type: 'user', uuid: target, message: { role: 'user', content: 'second' } }),
      // Mentions the target's record verbatim — escaped inside the text, as JSON writes it.
      JSON.stringify({ type: 'assistant', uuid: uuid(), message: { id: 'q', content: [{ type: 'text', text: `{"uuid":"${target}"}` }] } }),
    ];
    const file = writeTranscript(lines);
    const page = readTranscriptArchive(file, { anchor: target }, { maxBytes: 10_000 });
    expect(page?.events.map((e) => (e.message as { content: unknown }).content)).toEqual(['first']);
    expect(page?.earlier).toBeNull();
  });

  it('ignores a record the CLI is still writing, and reads lines longer than a read chunk', () => {
    const big = 'b'.repeat(3 * 1024 * 1024);
    const anchor = uuid();
    const lines = [
      JSON.stringify({ type: 'user', uuid: uuid(), message: { role: 'user', content: 'start' } }),
      JSON.stringify({ type: 'assistant', uuid: uuid(), message: { id: 'm', content: [{ type: 'text', text: big }] } }),
      JSON.stringify({ type: 'user', uuid: anchor, message: { role: 'user', content: 'later' } }),
    ];
    const file = writeTranscript(lines, `{"type":"user","uuid":"${anchor}","message":{"rol`);
    const page = readTranscriptArchive(file, { anchor }, { maxBytes: 100_000_000 });
    expect(page?.events).toHaveLength(2);
    expect(page?.events[0].message).toEqual({ role: 'user', content: 'start' });
    expect(page?.earlier).toBeNull();
  });
});
