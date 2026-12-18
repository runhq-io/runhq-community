/**
 * A Codex thread's conversation from before what a reader holds, read on
 * request from the thread's rollout, newest page first — the Codex
 * counterpart of `readTranscriptArchive` (claudeSessions/transcriptArchive.ts),
 * under the same contract, so a reader pages a Codex conversation back
 * exactly as it pages a Claude one.
 *
 * The opening read of a rollout (`replayCodexRollout`) is only its newest
 * page; the rollout itself is only ever appended to, so what that page left
 * out is still there, before it.
 *
 * Addressing. The first read is anchored on the oldest message the reader
 * holds that has an id: every reply, reasoning summary and tool call is
 * replayed with the id the rollout files its item under as the event's
 * `uuid` (`mapCodexRolloutRecord`), and so is the person's message where the
 * CLI files one with an id. The opening read always starts at such a message
 * (`readCodexRolloutPageBefore`, anchored), so the anchor IS its first record and
 * the read ends exactly where the opening read began. `through` — the last
 * message a ring dropped — ends the read just after that record, as for
 * Claude. Each page hands back the byte offset its first record starts at
 * (`earlier`); the next read continues from there (`before`), so paging to
 * the start of a long rollout reads it once, and offsets stay valid because
 * the file is only appended to.
 *
 * Pages are cut the way the opening read is: at a turn where one is within
 * reach, never between a tool call and its result — but, being addressed by
 * offset, need not start at a message with an id.
 */
import { isFiledMainMessage, type ClaudeArchiveCursor } from '@runhq/server-protocol';
import { completeLinesEnd, isLineStart, linesBackward, type JsonlBytes } from '../../utils/jsonlBackward.js';
import { openCodexRollout } from './codexRolloutSource.js';
import type { TranscriptArchivePage } from '../claudeSessions/transcriptArchive.js';
import { mapCodexRolloutRecord, parseCodexRolloutLines, readCodexRolloutPageBefore } from './codexRolloutReplay.js';

/** No read may ask for less than this — a page has to hold at least a message. */
const MIN_PAGE_BYTES = 4 * 1024;

/**
 * The form of a rollout item id (`msg_…`, `rs_…`, `fc_…`, `ctc_…`, a tool
 * call's `call_…`). Anything else names no record, and is not searched for.
 */
const ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,255}$/;

/** The line holding the item replayed as the message `id`, searching back from `end`; null when it is not there. */
function lineOfItem(fd: JsonlBytes, end: number, id: string): { start: number; end: number } | null {
  // A cheap byte search first: records are compact JSON, and an id quoted
  // inside some message's text has its quotes escaped there, so it never
  // matches this.
  const needle = Buffer.from(JSON.stringify(id));
  for (const { line, start } of linesBackward(fd, end)) {
    if (!line.includes(needle)) continue;
    // A tool call's output and the CLI's bookkeeping name the call too; only
    // the record replayed as that message is it.
    const record = parseCodexRolloutLines(line.toString('utf8'))[0];
    if (record === undefined) continue;
    if (mapCodexRolloutRecord(record).some((event) => isFiledMainMessage(event) && event.uuid === id)) {
      return { start, end: start + line.length + 1 };
    }
  }
  return null;
}

/**
 * The offset in the rollout open on `fd` (complete lines up to `tail`) that a
 * read ending at `cursor` ends at; null when the cursor does not address this
 * rollout: the item is not in it, or the offset is not a line start inside it.
 */
export function codexRolloutCursorEnd(fd: JsonlBytes, tail: number, cursor: ClaudeArchiveCursor): number | null {
  if ('anchor' in cursor || 'through' in cursor) {
    const id = 'anchor' in cursor ? cursor.anchor : cursor.through;
    if (typeof id !== 'string' || !ITEM_ID_RE.test(id)) return null;
    const found = lineOfItem(fd, tail, id);
    if (found === null) return null;
    return 'anchor' in cursor ? found.start : found.end;
  }
  if (!Number.isSafeInteger(cursor.before) || cursor.before < 0 || cursor.before > tail) return null;
  return isLineStart(fd, cursor.before) ? cursor.before : null;
}

/**
 * The page of `file`'s conversation that ends at `cursor`, holding at least
 * `maxBytes` of it where there is that much. Null when the cursor does not
 * address this rollout: the anchor is not in it, or the offset is not a line
 * start inside it.
 */
export function readCodexRolloutArchive(
  file: string,
  cursor: ClaudeArchiveCursor,
  options: { maxBytes: number },
): TranscriptArchivePage | null {
  const maxBytes = Math.max(MIN_PAGE_BYTES, options.maxBytes);
  // The whole conversation, a forked or rewound thread's earlier files included: offsets are into that.
  const fd = openCodexRollout(file);
  try {
    // Complete lines only: the CLI may be mid-write at the end.
    const end = codexRolloutCursorEnd(fd, completeLinesEnd(fd, fd.size), cursor);
    if (end === null) return null;
    // Read after this one by its offset (`earlier`): it may start anywhere a
    // tool call is not split.
    return readCodexRolloutPageBefore(fd, end, { maxBytes, anchored: false });
  } finally {
    fd.close();
  }
}
