/**
 * codexRolloutSource — a Codex thread's whole log, read as one file.
 *
 * A thread's rollout is usually one file. A thread that was FORKED or REWOUND
 * is not: codex (history mode `paginated`, 0.155+) starts a new file for it
 * that holds only what came after, and names where everything before is —
 *
 *   session_meta.history_base = { thread_id, end_byte_offset }
 *
 * — the first `end_byte_offset` bytes of another rollout: the thread it was
 * forked from, or its own earlier revision. `thread_id` is that file's own
 * id, the last id in its name:
 *
 *   rollout-<time>-<thread id>.jsonl                 a thread's first file
 *   rollout-<time>-<thread id>_<revision id>.jsonl   the same thread after a rewind
 *
 * and that file may have a base of its own. (Read from 0.174.0: a rewind of a
 * rewind, and a fork of that, each name the file before them.)
 *
 * So the conversation is a chain of file prefixes ending in the thread's
 * current file. {@link openCodexRollout} presents the chain as one run of
 * bytes — the oldest history first — which the rollout readers take in place
 * of a file descriptor (`ByteSource`); offsets into it are offsets into the
 * whole conversation. A base that cannot be found leaves the history starting
 * at what can: the readers report a thread whose start is missing, never fail.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ByteSource } from '../../utils/jsonlBackward.js';
import { readFirstLine } from '../../workflow/codexSession.js';

const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** A rollout's name: its time, the thread's id, and — after a rewind — the revision's. */
const ROLLOUT_NAME_RE = new RegExp(`^rollout-(.*)-(${ID})(?:_(${ID}))?\\.jsonl$`, 'i');

export interface CodexRolloutName {
  /** The file's time, as codex wrote it (sortable). */
  time: string;
  threadId: string;
  /** Set on the file a rewind started. */
  revisionId: string | null;
}

export function parseCodexRolloutName(name: string): CodexRolloutName | null {
  const m = ROLLOUT_NAME_RE.exec(name);
  return m ? { time: m[1], threadId: m[2].toLowerCase(), revisionId: m[3]?.toLowerCase() ?? null } : null;
}

/** Every rollout under `roots` (dated directories, newest day first) whose name `matches`. Stops at the first day that has any. */
function findRollouts(roots: readonly string[], matches: (name: CodexRolloutName) => boolean): string[] {
  for (const root of roots) {
    let years: string[];
    try { years = fs.readdirSync(root); } catch { continue; }
    for (const year of years.sort().reverse()) {
      const yearDir = path.join(root, year);
      let months: string[];
      try { months = fs.readdirSync(yearDir); } catch { continue; }
      for (const month of months.sort().reverse()) {
        const monthDir = path.join(yearDir, month);
        let days: string[];
        try { days = fs.readdirSync(monthDir); } catch { continue; }
        for (const day of days.sort().reverse()) {
          const dayDir = path.join(monthDir, day);
          let files: string[];
          try { files = fs.readdirSync(dayDir); } catch { continue; }
          const hits = files.filter((f) => {
            const name = parseCodexRolloutName(f);
            return name !== null && matches(name);
          });
          if (hits.length > 0) return hits.map((f) => path.join(dayDir, f));
        }
      }
    }
  }
  return [];
}

/** When a rollout was started, from its `session_meta` — finer than its name's clock. */
function startedAt(file: string): string {
  try {
    const meta = JSON.parse(readFirstLine(file) ?? '') as { payload?: { timestamp?: unknown } };
    return typeof meta.payload?.timestamp === 'string' ? meta.payload.timestamp : '';
  } catch {
    return '';
  }
}

/**
 * The rollout file `threadId` is currently written to, under any of `roots`,
 * or null: its newest file — the one its latest rewind started, when it has
 * been rewound. The id is in the file's name, so this is a walk of the dated
 * directories (year/month/day), not a parse of every file — and the newest
 * root wins when several hold one (a confined coder home and the owner's).
 */
export function findCodexRollout(roots: readonly string[], threadId: string): string | null {
  const id = threadId.toLowerCase();
  const files = findRollouts(roots, (name) => name.threadId === id);
  if (files.length <= 1) return files[0] ?? null;
  // Several on its newest day: the thread and its rewinds. Names sort by the second; two in one second, by their own clock.
  return files
    .map((file) => ({ file, time: parseCodexRolloutName(path.basename(file))!.time, started: startedAt(file) }))
    .sort((a, b) => (a.time === b.time ? a.started.localeCompare(b.started) : a.time.localeCompare(b.time)))
    .pop()!.file;
}

/** The rollout file whose OWN id is `id`: a thread's first file, or the one a rewind started. */
function findCodexRolloutById(roots: readonly string[], id: string): string | null {
  const wanted = id.toLowerCase();
  return findRollouts(roots, (name) => (name.revisionId ?? name.threadId) === wanted)[0] ?? null;
}

interface HistoryBase {
  id: string;
  endByteOffset: number;
}

function historyBaseOf(file: string): HistoryBase | null {
  const first = readFirstLine(file);
  if (!first?.trim()) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(first); } catch { return null; }
  const r = parsed as { type?: unknown; payload?: { history_base?: { thread_id?: unknown; end_byte_offset?: unknown } } };
  const base = r.type === 'session_meta' ? r.payload?.history_base : undefined;
  if (!base || typeof base.thread_id !== 'string' || !Number.isSafeInteger(base.end_byte_offset) || (base.end_byte_offset as number) < 0) return null;
  return { id: base.thread_id, endByteOffset: base.end_byte_offset as number };
}

/** The sessions root a rollout sits under: `<root>/YYYY/MM/DD/<file>`. */
function rootOf(file: string): string {
  return path.resolve(path.dirname(file), '..', '..', '..');
}

/** No thread is rewound or forked this many times over; a longer chain is a loop in bad data. */
const MAX_CHAIN = 64;

interface Segment {
  fd: number;
  /** Where the segment starts in the whole. */
  start: number;
  length: number;
}

export interface CodexRolloutSource extends ByteSource {
  /** Bytes that come from the files before the thread's own — 0 for a thread with one file. */
  readonly inherited: number;
  /** True when a file this history rests on could not be found: it starts later than the conversation did. */
  readonly baseMissing: boolean;
  close(): void;
}

/**
 * Open `file` and everything its history rests on. `size` is fixed at open
 * (the thread's own file may still be growing; a reader takes the lines that
 * were complete when it looked). Close it.
 */
export function openCodexRollout(file: string, roots: readonly string[] = []): CodexRolloutSource {
  const searchRoots = [...new Set([rootOf(file), ...roots])];
  // The chain, newest file first: each with how much of it is history.
  const chain: Array<{ file: string; length: number | null }> = [{ file, length: null }];
  let baseMissing = false;
  const seen = new Set([path.resolve(file)]);
  for (let current = file; chain.length < MAX_CHAIN; ) {
    const base = historyBaseOf(current);
    if (!base) break;
    const baseFile = findCodexRolloutById(searchRoots, base.id);
    if (!baseFile || seen.has(path.resolve(baseFile))) {
      baseMissing = true;
      break;
    }
    seen.add(path.resolve(baseFile));
    chain.push({ file: baseFile, length: base.endByteOffset });
    current = baseFile;
  }

  const segments: Segment[] = [];
  let offset = 0;
  try {
    for (const link of chain.reverse()) {
      const fd = fs.openSync(link.file, 'r');
      const fileSize = fs.fstatSync(fd).size;
      const length = link.length === null ? fileSize : Math.min(link.length, fileSize);
      segments.push({ fd, start: offset, length });
      offset += length;
    }
  } catch (err) {
    for (const segment of segments) fs.closeSync(segment.fd);
    throw err;
  }
  const own = segments[segments.length - 1];

  return {
    size: offset,
    inherited: own.start,
    baseMissing,
    read(buffer, length, position) {
      let read = 0;
      for (const segment of segments) {
        if (read >= length) break;
        const at = position + read;
        if (at >= segment.start + segment.length) continue;
        if (at < segment.start) break;
        const want = Math.min(length - read, segment.start + segment.length - at);
        const got = fs.readSync(segment.fd, buffer, read, want, at - segment.start);
        read += got;
        if (got < want) break;
      }
      return read;
    },
    close() {
      for (const segment of segments) fs.closeSync(segment.fd);
    },
  };
}
