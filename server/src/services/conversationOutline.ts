/**
 * A coder conversation's outline — every message the person sent, with the
 * start of the coder's last reply to it — read from the CLI's own transcript
 * (a Claude `.jsonl`, a Codex rollout). See `ConversationOutlineEntry` in
 * @runhq/server-protocol for what it is for.
 *
 * Cost. A long job's transcript is tens of megabytes, almost all of it tool
 * output; the outline is a few KB. So:
 *  - Lines that cannot be a message or a reply are skipped on a byte search,
 *    without being parsed (see `mayMatter`): on a 40 MB transcript that left
 *    176 of 3,294 lines to parse — ~13 ms against ~83 ms for all of them.
 *  - The file is only ever appended to, so what was read of it stays read:
 *    each file's outline is kept, and a later read parses only what the CLI
 *    has written since. Every reader of a conversation (each pane, each
 *    reconnect) shares one scan.
 *  - The read is asynchronous, a chunk at a time, so a first scan of a large
 *    transcript never holds up the server's other work.
 */
import * as fs from 'node:fs';
import {
  isSignInRefusalMessage,
  isUsageLimitMessage,
  OUTLINE_PROMPT_CHARS,
  OUTLINE_REPLY_CHARS,
  outlineSnippet,
  personMessageOf,
  type ClaudeArchiveCursor,
  type ConversationOutlineEntry,
} from '@runhq/server-protocol';
import { completeLinesEnd, readBytesAt, type JsonlBytes } from '../utils/jsonlBackward.js';
import { transcriptCursorEnd } from './claudeSessions/transcriptArchive.js';
import { recordToEvent, type ClaudeStreamEvent, type TranscriptRecord } from './claudeSessions/transcriptRecords.js';
import { codexRolloutCursorEnd } from './codexSessions/codexRolloutArchive.js';
import { openCodexRollout } from './codexSessions/codexRolloutSource.js';
import { mapCodexRolloutRecord } from './codexSessions/codexRolloutReplay.js';

export type OutlineCoder = 'claude' | 'codex';

export type ConversationOutlineRead =
  | { kind: 'outline'; entries: ConversationOutlineEntry[] }
  /** The file is gone, or does not hold the cursor. */
  | { kind: 'unavailable' };

const READ_CHUNK_BYTES = 1 << 20;
/** How much of what was read is kept to recognise the file by. */
const FINGERPRINT_BYTES = 64;
/** Outlines kept at once; the least recently read goes first. Each is a few KB. */
const DEFAULT_MAX_FILES = 64;

const USER = Buffer.from('"type":"user"');
const ASSISTANT = Buffer.from('"type":"assistant"');
const TEXT_BLOCK = Buffer.from('"type":"text"');
const TOOL_RESULT = Buffer.from('"tool_use_id":');
const SIDECHAIN = Buffer.from('"isSidechain":true');
const RESPONSE_ITEM = Buffer.from('"type":"response_item"');
const MESSAGE_ITEM = Buffer.from('"type":"message"');

/**
 * What this line can be to the outline, on a cheap byte search: records are
 * compact JSON, so these keys appear exactly so, and inside some message's
 * text their quotes are escaped and never match. A false 'parse' only costs a
 * parse.
 *  - 'parse':    a message the person sent, or a reply with words in it.
 *  - 'progress': the coder working with no words — a tool call, its result,
 *                thinking. Not parsed; it only says the turn got under way.
 *  - 'skip':     anything else (bookkeeping, a subagent's turns).
 *
 * A Claude user record carrying tool results carries nothing else — the CLI
 * files what the person says as a record of its own (0 of 8,807 tool-result
 * records across 60 transcripts held text or a picture beside the results).
 */
function lineKind(coder: OutlineCoder, line: Buffer): 'parse' | 'progress' | 'skip' {
  if (coder === 'codex') return line.includes(RESPONSE_ITEM) && line.includes(MESSAGE_ITEM) ? 'parse' : 'skip';
  if (line.includes(SIDECHAIN)) return 'skip';
  if (line.includes(USER)) return line.includes(TOOL_RESULT) ? 'progress' : 'parse';
  if (!line.includes(ASSISTANT)) return 'skip';
  return line.includes(TEXT_BLOCK) ? 'parse' : 'progress';
}

function eventsOf(coder: OutlineCoder, line: Buffer): ClaudeStreamEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.toString('utf8'));
  } catch {
    return [];
  }
  if (coder === 'codex') return mapCodexRolloutRecord(parsed);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const event = recordToEvent(parsed as TranscriptRecord);
  return event ? [event] : [];
}

/** The words of a reply — its text blocks — or '' for one with none (tool calls, thinking, the CLI's own error notes). */
function replyText(event: ClaudeStreamEvent): string {
  const message = event.message as { model?: unknown; content?: unknown } | undefined;
  // The CLI's own messages (a failure it filed) are drawn as errors, not as the coder speaking.
  if (!message || message.model === '<synthetic>' || !Array.isArray(message.content)) return '';
  return message.content
    .flatMap((block) => (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string'
      ? [(block as { text: string }).text]
      : []))
    .join('\n')
    .trim();
}

interface FileOutline {
  coder: OutlineCoder;
  /** Read up to here — always a line start. */
  scanned: number;
  /**
   * The bytes just before `scanned`, as read. A file that no longer has them
   * there is not the one this outline was read from (replaced, rewritten —
   * an inode number alone is reused) and is read again from the start.
   */
  fingerprint: Buffer;
  entries: ConversationOutlineEntry[];
  /** The last entry's message in full — its text and how many pictures — to tell a copy of it by. */
  lastPrompt: string | null;
  /** Something of the coder's (a reply, a tool call, its result) followed the last entry. */
  progressed: boolean;
  /**
   * The CLI refused to run the last entry's message — no sign-in, a usage
   * limit — before any of its turn ran. The server sends a refused message
   * again once it can run, and that copy replaces the entry: the refused one
   * reached no model, and listing both reads as the person having sent it twice.
   */
  refused: boolean;
  /** The scan in progress; every read of the file waits its turn behind it. */
  queue: Promise<void>;
}

/** Does the file open on `fd` still hold what `outline` read of it? */
function sameFile(fd: JsonlBytes, tail: number, outline: FileOutline): boolean {
  if (outline.scanned > tail) return false;
  const length = outline.fingerprint.length;
  const now = Buffer.alloc(length);
  return readBytesAt(fd, now, length, outline.scanned - length) === length && now.equals(outline.fingerprint);
}

/**
 * A conversation's log open for reading: the Claude transcript, or the Codex
 * rollout — which for a forked or rewound thread is several files read as one
 * (codexRolloutSource.ts), so offsets here are the ones its archive pages by.
 */
interface OpenLog {
  bytes: JsonlBytes;
  size: number;
  /** Where the part before `cursor` ends, or null when the cursor is not in this log. */
  cursorEnd(tail: number, cursor: ClaudeArchiveCursor): number | null;
  close(): void;
}

function openLog(file: string, coder: OutlineCoder): OpenLog {
  if (coder === 'codex') {
    const source = openCodexRollout(file);
    return { bytes: source, size: source.size, cursorEnd: (tail, cursor) => codexRolloutCursorEnd(source, tail, cursor), close: () => source.close() };
  }
  const fd = fs.openSync(file, 'r');
  try {
    return { bytes: fd, size: fs.fstatSync(fd).size, cursorEnd: (tail, cursor) => transcriptCursorEnd(fd, tail, cursor), close: () => fs.closeSync(fd) };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

export class ConversationOutlineIndex {
  private readonly files = new Map<string, FileOutline>();
  private readonly maxFiles: number;

  constructor(options: { maxFiles?: number } = {}) {
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_MAX_FILES);
  }

  /**
   * The person's messages in `file` from before `cursor` — the part of the
   * conversation a reader holding everything from `cursor` on has not drawn.
   */
  async read(file: string, coder: OutlineCoder, cursor: ClaudeArchiveCursor): Promise<ConversationOutlineRead> {
    let end: number | null;
    let tail: number;
    let outline: FileOutline;
    try {
      const log = openLog(file, coder);
      try {
        // Complete lines only: the CLI may be mid-write at the end.
        tail = completeLinesEnd(log.bytes, log.size);
        end = log.cursorEnd(tail, cursor);
        outline = this.outlineOf(file, coder, log.bytes, tail);
      } finally {
        log.close();
      }
    } catch (err) {
      // Gone between locating and reading (the CLI prunes old transcripts).
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'unavailable' };
      throw err;
    }
    if (end === null) return { kind: 'unavailable' };

    const through = end;
    const scan = outline.queue.then(() => this.scan(file, outline, tail));
    outline.queue = scan.catch(() => undefined);
    try {
      await scan;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'unavailable' };
      throw err;
    }
    return { kind: 'outline', entries: outline.entries.filter((entry) => entry.offset < through).map((entry) => ({ ...entry })) };
  }

  /** The kept outline of `file` (open on `fd`), or a fresh one when there is none or the file is not the one it was read from. */
  private outlineOf(file: string, coder: OutlineCoder, fd: JsonlBytes, tail: number): FileOutline {
    const kept = this.files.get(file);
    this.files.delete(file);
    const outline = kept && kept.coder === coder && sameFile(fd, tail, kept)
      ? kept
      : { coder, scanned: 0, fingerprint: Buffer.alloc(0), entries: [], lastPrompt: null, progressed: false, refused: false, queue: Promise.resolve() };
    // Most recently read last; the oldest goes when there are too many.
    this.files.set(file, outline);
    while (this.files.size > this.maxFiles) this.files.delete(this.files.keys().next().value as string);
    return outline;
  }

  /** Read `outline`'s file from where it was read up to `tail` (a line end), adding what it says. */
  private async scan(file: string, outline: FileOutline, tail: number): Promise<void> {
    if (outline.scanned >= tail) return;
    let log: OpenLog | null = null;
    try {
      log = openLog(file, outline.coder);
      // A line longer than a chunk arrives over several reads.
      let pieces: Buffer[] = [];
      let lineStart = outline.scanned;
      let pos = outline.scanned;
      while (pos < tail) {
        const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, tail - pos));
        const bytesRead = readBytesAt(log.bytes, buf, buf.length, pos);
        if (bytesRead === 0) break;
        // A long conversation is many chunks: everything else the server does gets its turn between them.
        await new Promise<void>((resolve) => setImmediate(resolve));
        const chunk = buf.subarray(0, bytesRead);
        let from = 0;
        for (let nl = chunk.indexOf(0x0a); nl !== -1; nl = chunk.indexOf(0x0a, from)) {
          pieces.push(chunk.subarray(from, nl));
          const line = pieces.length === 1 ? pieces[0] : Buffer.concat(pieces);
          pieces = [];
          const kind = line.length > 0 ? lineKind(outline.coder, line) : 'skip';
          if (kind === 'parse') {
            for (const event of eventsOf(outline.coder, line)) this.take(outline, event, lineStart);
          } else if (kind === 'progress') {
            outline.progressed = true;
          }
          lineStart = pos + nl + 1;
          from = nl + 1;
        }
        if (from < chunk.length) pieces.push(chunk.subarray(from));
        pos += bytesRead;
      }
      const length = Math.min(FINGERPRINT_BYTES, lineStart);
      const fingerprint = Buffer.alloc(length);
      readBytesAt(log.bytes, fingerprint, length, lineStart - length);
      // Together, so a read checking the file meanwhile sees one or the other.
      outline.scanned = lineStart;
      outline.fingerprint = fingerprint;
    } finally {
      log?.close();
    }
  }

  private take(outline: FileOutline, event: ClaudeStreamEvent, offset: number): void {
    const message = event.message as { content?: unknown } | undefined;
    if (event.type === 'user') {
      const person = personMessageOf(message?.content);
      if (!person) return;
      const key = JSON.stringify([person.text, person.images]);
      // The refused message, sent again: this copy is the one that runs.
      if (outline.refused && outline.lastPrompt === key) outline.entries.pop();
      outline.entries.push({
        offset,
        uuid: typeof event.uuid === 'string' && event.uuid ? event.uuid : null,
        prompt: outlineSnippet(person.text, OUTLINE_PROMPT_CHARS),
        images: person.images,
        reply: '',
      });
      outline.lastPrompt = key;
      outline.progressed = false;
      outline.refused = false;
      return;
    }
    if (event.type !== 'assistant') return;
    if (isSignInRefusalMessage(event) || isUsageLimitMessage(event)) {
      // Refused on the prompt itself; one refused partway is carried on with a continuation, not this message.
      outline.refused = outline.lastPrompt !== null && !outline.progressed;
      return;
    }
    outline.progressed = true;
    const last = outline.entries[outline.entries.length - 1];
    const text = last ? replyText(event) : '';
    // The reply that answers a message is the last thing the coder said before the next one.
    if (text) last.reply = outlineSnippet(text, OUTLINE_REPLY_CHARS);
  }
}

/** The server's one outline index: every reader of a conversation shares its scan. */
export const conversationOutlines = new ConversationOutlineIndex();
