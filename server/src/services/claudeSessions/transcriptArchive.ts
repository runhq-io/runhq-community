/**
 * A Claude conversation from before what its session holds, read on request
 * from the CLI's own transcript, newest page first.
 *
 * A session's replay is bounded twice: a resumed conversation is seeded with
 * only its newest few hundred KB (see `transcriptToEvents`), and the ring
 * drops its oldest events as a long run grows it past its budget. What went
 * is still in the transcript, which the CLI only ever appends to. So when a
 * reader scrolls to the top of what the session holds, the conversation
 * before it is read here — the file is the record, the ring a window on it.
 *
 * Addressing. The first read is anchored on the oldest main-thread message
 * the reader holds, by its `uuid`: the CLI stamps every message it streams
 * with the uuid its transcript files it under (verified on 2.1.x: stream-json
 * and the `.jsonl` carry the same ids), so the ring's oldest message — seeded
 * or streamed live — is found in the file whatever trimmed what before it.
 * Not a subagent's: those stream with uuids too, but are filed in the
 * subagent's own transcript, so this file has never heard of them (see
 * `isFiledMainMessage` in @runhq/server-protocol). A ring trimmed while
 * subagents filled it may hold no main-thread message at all; its trim
 * marker then names the last one it dropped, and the read ends just after
 * that record (`through`). Each
 * page then hands back the byte offset its first record starts at; the next
 * read continues from there, so paging to the start of a long transcript
 * reads it once, not once per page. Offsets stay valid because the file is
 * only appended to.
 *
 * Pages cut where the ring's do (see replayPage.ts): at something the person
 * said where one is within reach, else at the first block of a message —
 * never on a tool result whose call is on the page before. The reader folds
 * every page into one replay, so a cut is only ever a question of what a
 * page shows while the next one has not arrived.
 */
import * as fs from 'node:fs';
import type { ClaudeArchiveCursor } from '@runhq/server-protocol';
import { completeLinesEnd, isLineStart, linesBackward } from '../../utils/jsonlBackward.js';
import { isToolResult, messageIdOf } from './replayPage.js';
import { isValidSessionId } from './transcriptPaths.js';
import {
  DEFAULT_MAX_IMAGE_CHARS,
  recordToEvent,
  replayedImageChars,
  transformImageBlocks,
  type ClaudeStreamEvent,
  type TranscriptRecord,
} from './transcriptRecords.js';

/**
 * What one archive read sends. Smaller than a background ring page: this one
 * is read while the person waits at the top of the conversation for it.
 */
export const ARCHIVE_PAGE_BYTES = 512 * 1024;
/** No read may ask for less than this — a page has to hold at least a message. */
const MIN_PAGE_BYTES = 4 * 1024;

/** Where an archive read ends — see {@link ClaudeArchiveCursor}. */
export type TranscriptArchiveCursor = ClaudeArchiveCursor;

export interface TranscriptArchivePage {
  events: ClaudeStreamEvent[];
  /** There is more before this page: pass as `before` to read it. Null at the transcript's start. */
  earlier: number | null;
}

function parseRecord(line: Buffer): TranscriptRecord | null {
  try {
    const parsed = JSON.parse(line.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as TranscriptRecord) : null;
  } catch {
    return null;
  }
}

/** Something the person said: a `user` event that is not tool results flowing back. */
function isPersonMessage(event: ClaudeStreamEvent): boolean {
  return event.type === 'user' && !isToolResult(event);
}

/** The line holding the record `uuid`, searching back from `end`; null when it is not there. */
function lineOfRecord(fd: number, end: number, uuid: string): { start: number; end: number } | null {
  // A cheap byte search first: records are compact JSON, and a uuid quoted
  // inside some message's text is escaped there, so it never matches this.
  const needle = Buffer.from(`"uuid":"${uuid}"`);
  for (const { line, start } of linesBackward(fd, end)) {
    if (!line.includes(needle)) continue;
    // Its end is past its newline: `end` holds complete lines only.
    if (parseRecord(line)?.uuid === uuid) return { start, end: start + line.length + 1 };
  }
  return null;
}

/**
 * The offset in the transcript open on `fd` (complete lines up to `tail`)
 * that a read ending at `cursor` ends at; null when the cursor does not
 * address this transcript: the message is not in it, or the offset is not a
 * line start inside it.
 */
export function transcriptCursorEnd(fd: number, tail: number, cursor: TranscriptArchiveCursor): number | null {
  if ('anchor' in cursor || 'through' in cursor) {
    const uuid = 'anchor' in cursor ? cursor.anchor : cursor.through;
    // Record uuids have the session id's form; anything else is not one.
    if (!isValidSessionId(uuid)) return null;
    const found = lineOfRecord(fd, tail, uuid);
    if (found === null) return null;
    return 'anchor' in cursor ? found.start : found.end;
  }
  if (!Number.isSafeInteger(cursor.before) || cursor.before < 0 || cursor.before > tail) return null;
  return isLineStart(fd, cursor.before) ? cursor.before : null;
}

/**
 * The page of `file`'s conversation that ends at `cursor`, holding at least
 * `maxBytes` of it where there is that much (pictures have their own
 * allowance, as in a seed). Null when the cursor does not address this
 * transcript: the anchor is not in it, or the offset is not a line start
 * inside it.
 */
export function readTranscriptArchive(
  file: string,
  cursor: TranscriptArchiveCursor,
  options: { maxBytes: number; maxImageChars?: number },
): TranscriptArchivePage | null {
  const maxBytes = Math.max(MIN_PAGE_BYTES, options.maxBytes);
  const maxImageChars = options.maxImageChars ?? DEFAULT_MAX_IMAGE_CHARS;
  const fd = fs.openSync(file, 'r');
  try {
    // Complete lines only: the CLI may be mid-write at the end.
    const end = transcriptCursorEnd(fd, completeLinesEnd(fd, fs.fstatSync(fd).size), cursor);
    if (end === null) return null;

    /** The page, newest first, each event with the offset of the record it came from. */
    const page: Array<{ event: ClaudeStreamEvent; start: number }> = [];
    let bytes = 0;
    let imageChars = 0;
    /** The oldest message start found past the budget: where the page ends if no person's message is near. */
    let fallback: number | null = null;
    let earlier: number | null = null;

    for (const { line, start } of linesBackward(fd, end)) {
      const record = parseRecord(line);
      const raw = record ? recordToEvent(record) : null;
      if (!raw) continue;
      // The newest pictures get the allowance; elided ones keep their turn.
      const event = transformImageBlocks(raw, (info) => {
        if (imageChars + info.chars > maxImageChars) return false;
        imageChars += info.chars;
        return true;
      });

      if (bytes >= maxBytes && page.length > 0) {
        const oldest = page[page.length - 1].event;
        // The page holds enough. It ends at the oldest event so far if that
        // is the person speaking; it could end there — knowing now what came
        // before it — if that is the first block of a message.
        if (isPersonMessage(oldest)) {
          earlier = page[page.length - 1].start;
          break;
        }
        if (fallback === null && !isToolResult(oldest)) {
          const id = messageIdOf(oldest);
          if (id === null || id !== messageIdOf(event)) fallback = page.length - 1;
        }
        if (fallback !== null && bytes >= 2 * maxBytes) {
          page.length = fallback + 1;
          earlier = page[fallback].start;
          break;
        }
      }

      let size: number;
      try {
        size = JSON.stringify(event).length - replayedImageChars(event);
      } catch {
        size = 512;
      }
      bytes += size;
      page.push({ event, start });
    }

    return { events: page.reverse().map((item) => item.event), earlier };
  } finally {
    fs.closeSync(fd);
  }
}
