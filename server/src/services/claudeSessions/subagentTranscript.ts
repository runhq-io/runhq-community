/**
 * A subagent's own conversation — what the chat's background-work row for an
 * agent opens — read from the transcript the CLI files it in.
 *
 * The CLI keeps each subagent's turns in a file of its own, beside the
 * session's transcript:
 *
 *   <projects>/<slug>/<sessionId>/subagents/agent-<agentId>.jsonl
 *
 * and the `task_id` the CLI gives a `local_agent` task (in
 * `background_tasks_changed`, `task_started`, `task_progress`, and as the
 * Agent tool result's `agentId`) IS that `agentId` (verified on 2.1.341 for a
 * backgrounded agent, an agent asked for in the foreground, and a nested one
 * an agent launched: `parent_task_id` set, filed in the same directory). The
 * stream is no substitute: by default the CLI forwards only part of a
 * subagent's turns on stdout (a nested agent's not at all), and a mirror of a
 * terminal session has no stream; the file has every turn, for both.
 *
 * Its records have the main transcript's shape — `user` / `assistant`
 * messages, every one `isSidechain` — so they convert to the stream events
 * the chat's reducer folds (`conversationRecordToEvent`), and a reader draws
 * the agent's work with the same machinery as the conversation's.
 *
 * Reading. A first read takes the newest {@link AGENT_TRANSCRIPT_PAGE_BYTES}
 * of the agent's conversation (a long agent's file runs to megabytes, most of
 * it CLI bookkeeping), and says where it stopped (`next`, a byte offset just
 * past the last complete line). A reader following a running agent passes
 * that back (`after`) and gets only what was appended since. An offset that
 * does not address this file, or a reader so far behind that catching up
 * would mean a huge read, gets a fresh newest page instead (`reset`). The file
 * is only ever appended to, so offsets stay valid.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { completeLinesEnd, isLineStart, linesBackward, readBytesAt } from '../../utils/jsonlBackward.js';
import {
  DEFAULT_MAX_IMAGE_CHARS,
  conversationRecordToEvent,
  parseTranscriptLines,
  replayedImageChars,
  transformImageBlocks,
  type ClaudeStreamEvent,
  type TranscriptRecord,
} from './transcriptRecords.js';

/** The newest part of an agent's conversation a first read sends, by event bytes. */
export const AGENT_TRANSCRIPT_PAGE_BYTES = 512 * 1024;

/** A reader further behind than this many file bytes is sent a fresh page rather than everything since. */
export const AGENT_TRANSCRIPT_MAX_CATCH_UP_BYTES = 8 * 1024 * 1024;

/**
 * The CLI's agent ids are `a` and hex (`af18dfb12f95e0102`). The id is put in
 * a path, so anything that could leave the directory is refused outright.
 */
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidAgentId(value: unknown): value is string {
  return typeof value === 'string' && AGENT_ID_RE.test(value);
}

/** Where the CLI files the subagent `agentId` of the session whose transcript is `sessionTranscript`. */
export function subagentTranscriptPath(sessionTranscript: string, agentId: string): string {
  if (!isValidAgentId(agentId)) throw new Error(`Not an agent id: ${agentId}`);
  const dir = path.dirname(sessionTranscript);
  return path.join(dir, path.basename(sessionTranscript, '.jsonl'), 'subagents', `agent-${agentId}.jsonl`);
}

export interface SubagentTranscriptRead {
  /** The agent's conversation as stream events, oldest first. */
  events: ClaudeStreamEvent[];
  /** Pass as `after` to read what is appended next: the end of the last complete line read. */
  next: number;
  /** `events` replace what the reader holds (a first read, or a fresh page); else they follow it. */
  reset: boolean;
  /** Older events of the agent's conversation were left out of this page (`reset` reads only). */
  trimmed: boolean;
  /** The agent's transcript exists — false before the CLI has written it (or for no such agent). */
  found: boolean;
}

export interface SubagentTranscriptOptions {
  maxBytes?: number;
  maxCatchUpBytes?: number;
  maxImageChars?: number;
}

function parseLine(line: Buffer): TranscriptRecord | null {
  try {
    const parsed = JSON.parse(line.toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as TranscriptRecord) : null;
  } catch {
    return null;
  }
}

function eventBytes(event: ClaudeStreamEvent): number {
  try {
    return JSON.stringify(event).length - replayedImageChars(event);
  } catch {
    return 512;
  }
}

/** A picture allowance spent newest first: pictures past it are elided, their turn kept. */
function imageAllowance(maxImageChars: number): (event: ClaudeStreamEvent) => ClaudeStreamEvent {
  let spent = 0;
  return (event) =>
    transformImageBlocks(event, (info) => {
      if (spent + info.chars > maxImageChars) return false;
      spent += info.chars;
      return true;
    });
}

/** The newest `maxBytes` of the conversation in `[0, end)`. */
function newestPage(fd: number, end: number, maxBytes: number, maxImageChars: number): { events: ClaudeStreamEvent[]; trimmed: boolean } {
  const page: ClaudeStreamEvent[] = [];
  const allow = imageAllowance(maxImageChars);
  let bytes = 0;
  let trimmed = false;
  for (const { line } of linesBackward(fd, end)) {
    const record = parseLine(line);
    const raw = record ? conversationRecordToEvent(record) : null;
    if (!raw) continue;
    const event = allow(raw);
    const size = eventBytes(event);
    if (page.length > 0 && bytes + size > maxBytes) {
      trimmed = true;
      break;
    }
    bytes += size;
    page.push(event);
  }
  return { events: page.reverse(), trimmed };
}

/** Every event in `[from, end)`, both line boundaries. */
function eventsBetween(fd: number, from: number, end: number, maxImageChars: number): ClaudeStreamEvent[] {
  if (end <= from) return [];
  const buffer = Buffer.alloc(end - from);
  const read = readBytesAt(fd, buffer, buffer.length, from);
  const records = parseTranscriptLines(buffer.subarray(0, read).toString('utf8'));
  const events = records.flatMap((record) => {
    const event = conversationRecordToEvent(record);
    return event ? [event] : [];
  });
  // The newest pictures get the allowance, as in a first read.
  const allow = imageAllowance(maxImageChars);
  return events.reverse().map(allow).reverse();
}

/**
 * Read the agent conversation in `file`: the newest page (`after` null), or
 * what was appended after offset `after`. See the module doc.
 */
export function readSubagentTranscript(file: string, after: number | null, options: SubagentTranscriptOptions = {}): SubagentTranscriptRead {
  const maxBytes = options.maxBytes ?? AGENT_TRANSCRIPT_PAGE_BYTES;
  const maxCatchUp = options.maxCatchUpBytes ?? AGENT_TRANSCRIPT_MAX_CATCH_UP_BYTES;
  const maxImageChars = options.maxImageChars ?? DEFAULT_MAX_IMAGE_CHARS;
  let fd: number;
  try {
    fd = fs.openSync(file, 'r');
  } catch (err) {
    // Not written yet (the agent was launched a moment ago), or no such agent:
    // an empty conversation either way, read again from its start.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return { events: [], next: 0, reset: after !== 0, trimmed: false, found: false };
  }
  try {
    // Complete lines only: the CLI may be mid-write at the end.
    const end = completeLinesEnd(fd, fs.fstatSync(fd).size);
    const follows =
      after !== null &&
      Number.isSafeInteger(after) &&
      after >= 0 &&
      after <= end &&
      end - after <= maxCatchUp &&
      isLineStart(fd, after);
    if (follows) {
      return { events: eventsBetween(fd, after, end, maxImageChars), next: end, reset: false, trimmed: false, found: true };
    }
    const page = newestPage(fd, end, maxBytes, maxImageChars);
    return { events: page.events, next: end, reset: true, trimmed: page.trimmed, found: true };
  } finally {
    fs.closeSync(fd);
  }
}
