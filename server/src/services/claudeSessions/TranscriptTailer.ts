/**
 * Follows a `claude` transcript as the CLI appends to it.
 *
 * This is what makes a terminal's conversation *watchable* from the chat
 * surface without touching the process that owns it. The TUI in the terminal
 * appends a JSONL record per message and per tool result; tailing those and
 * converting them with `recordToEvent` yields the same event stream a live
 * stream-json process would, minus token-level partials — so the chat view
 * updates at message granularity while the terminal keeps the only writer.
 *
 * Reads are incremental from a byte offset, and only complete lines are
 * parsed: the CLI writes a record in one `write`, but a read can still land
 * between the bytes of one, so the trailing fragment is carried to the next
 * read. A file that has not been created yet (a fresh session before its
 * first turn) is simply waited for.
 *
 * `fs.watch` on the directory is the fast path; a slow poll is the backstop,
 * because inotify is not guaranteed on every mount (bind mounts, overlays).
 *
 * The following is format-agnostic ({@link JsonlTailer}); what a line means is
 * the parser's business. A Codex rollout is followed the same way, with its
 * own parser (see CodexChatSessionManager's mirror).
 */

import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { parseTranscriptLines, type TranscriptRecord } from './transcriptRecords.js';

export interface TranscriptTailerOptions {
  /** Byte offset already consumed (what the caller seeded from). */
  startOffset?: number;
  /** Backstop poll interval. */
  pollMs?: number;
  /** Largest single read; a burst beyond it is consumed over successive reads. */
  maxReadBytes?: number;
}

const DEFAULT_POLL_MS = 1_500;
const DEFAULT_MAX_READ_BYTES = 4 * 1024 * 1024;

/**
 * Follows any append-only JSONL file.
 *
 * Events:
 * - 'records': (records: R[]) — newly appended, complete records.
 * - 'error': (err: Error) — a read failed; tailing continues on the next tick.
 */
export class JsonlTailer<R> extends EventEmitter {
  private offset: number;
  private carry = '';
  private watcher: fs.FSWatcher | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private reading: Promise<void> | null = null;
  private pendingRead = false;
  private stopped = false;
  private readonly pollMs: number;
  private readonly maxReadBytes: number;

  constructor(
    readonly file: string,
    /** Complete lines (newline-terminated) → the records they hold. */
    private readonly parse: (text: string) => R[],
    options: TranscriptTailerOptions = {},
  ) {
    super();
    this.offset = options.startOffset ?? 0;
    this.pollMs = options.pollMs ?? DEFAULT_POLL_MS;
    this.maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
  }

  /** Bytes consumed so far. */
  get position(): number {
    return this.offset;
  }

  /** Where the last complete line read ends — {@link position} less a partial line still carried. */
  get completePosition(): number {
    return this.offset - Buffer.byteLength(this.carry, 'utf8');
  }

  start(): void {
    if (this.stopped) return;
    try {
      this.watcher = fs.watch(path.dirname(this.file), { persistent: false }, (_event, name) => {
        if (name && name !== path.basename(this.file)) return;
        void this.read();
      });
      this.watcher.on('error', () => {
        // The poll keeps things moving; a dead watcher is just a slower tail.
        this.watcher = null;
      });
    } catch {
      this.watcher = null;
    }
    this.timer = setInterval(() => void this.read(), this.pollMs);
    this.timer.unref?.();
    void this.read();
  }

  stop(): void {
    this.stopped = true;
    this.watcher?.close();
    this.watcher = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Read whatever was appended since the last read. Serialized; a request during a read runs once after it. */
  read(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.reading) {
      this.pendingRead = true;
      return this.reading;
    }
    this.reading = this.readOnce()
      .catch((err) => {
        // A read that was already in flight when stop() ran has no one left to
        // tell — and the file may be gone with the session that owned it.
        if (this.stopped) return;
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        this.reading = null;
        if (this.pendingRead) {
          this.pendingRead = false;
          void this.read();
        }
      });
    return this.reading;
  }

  private async readOnce(): Promise<void> {
    let size: number;
    try {
      size = (await fsp.stat(this.file)).size;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; // not written yet
      throw err;
    }
    if (size < this.offset) {
      // Truncated or replaced — start over rather than read from beyond the end.
      this.offset = 0;
      this.carry = '';
    }
    if (size === this.offset || this.stopped) return;

    let handle: fsp.FileHandle;
    try {
      handle = await fsp.open(this.file, 'r');
    } catch (err) {
      // Removed between the stat and the open: as absent as before it existed.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw err;
    }
    try {
      const length = Math.min(size - this.offset, this.maxReadBytes);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, this.offset);
      if (bytesRead === 0) return;
      const text = this.carry + buffer.subarray(0, bytesRead).toString('utf8');
      const lastNewline = text.lastIndexOf('\n');
      // Everything up to the last newline is complete; the rest is carried.
      const complete = lastNewline >= 0 ? text.slice(0, lastNewline + 1) : '';
      this.carry = lastNewline >= 0 ? text.slice(lastNewline + 1) : text;
      this.offset += bytesRead;
      if (complete) {
        const records = this.parse(complete);
        if (records.length > 0 && !this.stopped) this.emit('records', records);
      }
      // A burst larger than one read: come straight back for the rest.
      if (this.offset < size) this.pendingRead = true;
    } finally {
      await handle.close();
    }
  }
}

/** Follows a `claude` transcript: its lines parsed as transcript records. */
export class TranscriptTailer extends JsonlTailer<TranscriptRecord> {
  constructor(file: string, options: TranscriptTailerOptions = {}) {
    super(file, parseTranscriptLines, options);
  }
}
