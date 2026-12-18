import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { TranscriptTailer } from './TranscriptTailer.js';
import type { TranscriptRecord } from './transcriptRecords.js';

/**
 * A hook run after each `stat` resolves and before the tailer can `open` —
 * lets a test land a filesystem change exactly in that window.
 */
const afterStat = vi.hoisted(() => ({ file: '', hook: null as null | (() => void | Promise<void>) }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: async (...args: Parameters<typeof actual.stat>) => {
      const stats = await actual.stat(...args);
      if (String(args[0]) === afterStat.file) await afterStat.hook?.();
      return stats;
    },
  };
});

/**
 * Following a transcript the CLI is still writing. The file is real; the
 * watcher is exercised via explicit `read()` calls so the tests do not depend
 * on inotify timing.
 */

let dir: string;
let file: string;

function line(record: unknown): string {
  return JSON.stringify(record) + '\n';
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tailer-'));
  file = path.join(dir, 'session.jsonl');
  afterStat.file = file;
});
afterEach(() => {
  afterStat.hook = null;
  afterStat.file = '';
  fs.rmSync(dir, { recursive: true, force: true });
});

function collect(tailer: TranscriptTailer): TranscriptRecord[] {
  const out: TranscriptRecord[] = [];
  tailer.on('records', (records: TranscriptRecord[]) => out.push(...records));
  return out;
}

describe('TranscriptTailer', () => {
  it('emits only what was appended after the start offset', async () => {
    const seeded = line({ type: 'user', message: { role: 'user', content: 'old' } });
    fs.writeFileSync(file, seeded);
    const tailer = new TranscriptTailer(file, { startOffset: Buffer.byteLength(seeded) });
    const got = collect(tailer);

    await tailer.read();
    expect(got).toEqual([]);

    fs.appendFileSync(file, line({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'new' }] } }));
    await tailer.read();
    expect(got.map((r) => r.type)).toEqual(['assistant']);
    expect(tailer.position).toBe(fs.statSync(file).size);
  });

  it('holds a partial line until its newline arrives', async () => {
    fs.writeFileSync(file, '');
    const tailer = new TranscriptTailer(file);
    const got = collect(tailer);

    const full = line({ type: 'user', message: { role: 'user', content: 'split write' } });
    fs.appendFileSync(file, full.slice(0, 20));
    await tailer.read();
    expect(got).toEqual([]);

    fs.appendFileSync(file, full.slice(20));
    await tailer.read();
    expect(got).toHaveLength(1);
    expect((got[0].message as { content: string }).content).toBe('split write');
  });

  it('waits for a file that does not exist yet', async () => {
    const tailer = new TranscriptTailer(file);
    const got = collect(tailer);
    await tailer.read();
    expect(got).toEqual([]);
    fs.writeFileSync(file, line({ type: 'user', message: { role: 'user', content: 'first' } }));
    await tailer.read();
    expect(got).toHaveLength(1);
  });

  it('starts over when the file shrinks beneath its offset', async () => {
    fs.writeFileSync(file, line({ type: 'user', message: { role: 'user', content: 'one' } }) + line({ type: 'user', message: { role: 'user', content: 'two' } }));
    const tailer = new TranscriptTailer(file);
    const got = collect(tailer);
    await tailer.read();
    expect(got).toHaveLength(2);

    fs.writeFileSync(file, line({ type: 'user', message: { role: 'user', content: 'rewritten' } }));
    await tailer.read();
    expect(got).toHaveLength(3);
    expect((got[2].message as { content: string }).content).toBe('rewritten');
  });

  it('consumes a burst larger than one read across successive reads', async () => {
    fs.writeFileSync(file, '');
    const tailer = new TranscriptTailer(file, { maxReadBytes: 64 });
    const got = collect(tailer);
    for (let i = 0; i < 5; i++) fs.appendFileSync(file, line({ type: 'user', message: { role: 'user', content: `m${i}` } }));
    await tailer.read();
    // The first read got part of it and queued a follow-up; drain it.
    for (let i = 0; i < 20 && tailer.position < fs.statSync(file).size; i++) await tailer.read();
    expect(got).toHaveLength(5);
  });

  it('picks up an append on its own once started', async () => {
    fs.writeFileSync(file, '');
    const tailer = new TranscriptTailer(file, { pollMs: 30 });
    const got = collect(tailer);
    tailer.start();
    try {
      fs.appendFileSync(file, line({ type: 'user', message: { role: 'user', content: 'live' } }));
      const deadline = Date.now() + 2_000;
      while (got.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      expect(got).toHaveLength(1);
    } finally {
      tailer.stop();
    }
  });

  it('emits nothing after stop', async () => {
    fs.writeFileSync(file, '');
    const tailer = new TranscriptTailer(file);
    const got = collect(tailer);
    tailer.start();
    tailer.stop();
    fs.appendFileSync(file, line({ type: 'user', message: { role: 'user', content: 'late' } }));
    await tailer.read();
    expect(got).toEqual([]);
  });

  it('treats a file removed between stat and open as not there', async () => {
    fs.writeFileSync(file, line({ type: 'user', message: { role: 'user', content: 'gone' } }));
    const tailer = new TranscriptTailer(file);
    const got = collect(tailer);
    const errors: Error[] = [];
    tailer.on('error', (err: Error) => errors.push(err));
    afterStat.hook = () => fs.rmSync(file);
    await tailer.read();
    expect(errors).toEqual([]);
    expect(got).toEqual([]);
    expect(tailer.position).toBe(0);
  });

  it('a read in flight at stop settles silently, with no error listener', async () => {
    fs.writeFileSync(file, line({ type: 'user', message: { role: 'user', content: 'late' } }));
    const tailer = new TranscriptTailer(file);
    const got = collect(tailer);
    // The caller stops the tailer and tears the file down (a session closed,
    // a test's cleanup) while a read sits between stat and open.
    afterStat.hook = () => {
      tailer.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    };
    await expect(tailer.read()).resolves.toBeUndefined();
    expect(got).toEqual([]);
  });
});
