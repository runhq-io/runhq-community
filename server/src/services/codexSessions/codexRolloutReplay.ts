/**
 * codexRolloutReplay — a Codex thread's history, in the stream-json shape the
 * Formatted view renders.
 *
 * Codex keeps every conversation as a rollout file under
 * `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<timestamp>-<thread id>.jsonl`
 * (a forked or rewound thread: several, read as one — codexRolloutSource.ts).
 * A chat that RESUMES a thread gets only its new turns from the CLI, so —
 * exactly as the Claude chat seeds its replay
 * buffer from the CLI's transcript — the thread's history is read from its
 * rollout here and seeded in front of the live stream: ONE ordered stream,
 * history then live, never two sources a client would have to merge.
 *
 * The rollout's `response_item` records are the conversation; the rest
 * (`event_msg`, `turn_context`, `token_usage_record`, `world_state`…) is the
 * CLI's own bookkeeping. Mapped, in the vocabulary `reduceClaudeEvent`
 * already understands (see appServer/CodexAppServerMapper.ts for the live counterpart):
 *
 *   message role=user        → `user` event (a user turn)
 *   message role=assistant   → `assistant` text block
 *   reasoning                → `assistant` thinking block, from its summary
 *                              (the body is encrypted; only the summary is
 *                              readable, and only when the model wrote one)
 *   function_call /
 *   custom_tool_call         → `assistant` tool_use, keyed by call_id
 *   *_output                 → `user` tool_result for that call_id
 *   message role=developer   → dropped: the CLI's own instructions, never
 *                              something the person said
 *   event_msg task_complete  → `result` success — the turn's end. A rollout
 *                              assistant message carries no `stop_reason`, so
 *                              this is the only end-of-turn a watcher gets.
 *   event_msg turn_aborted   → the interrupt marker, then `result` — the view
 *                              reads that pair as "stopped by the person"
 *
 * A reply filed AFTER its turn's end belongs before it. Codex keeps nothing
 * of a reply it was stopped in the middle of; the chat files what was written
 * of it into the thread once the turn is over (`thread/inject_items`, see
 * CodexChatSessionManager `fileUnfinished`), so the rollout reads
 * `turn_aborted`, then the reply. Replayed as filed, the interrupt would come
 * above the reply it stopped — the live view, like Claude's, shows the reply,
 * then the interrupt. So a page puts the replies that follow a turn's end,
 * before anything else does (the next turn's start), ahead of that end.
 *
 * User messages that are the CLI's own injected context — an
 * `<environment_context>…</environment_context>` block, the plugin
 * recommendations — are dropped the way the Claude replay drops its `isMeta`
 * records: they are one tag block start to end, and no person types those.
 */
import type { ClaudeStreamEvent } from '../ClaudeCodeSessionManager.js';
import { readFirstLine } from '../../workflow/codexSession.js';
import { isFiledMainMessage } from '@runhq/server-protocol';
import { completeLinesEnd, linesBackward, type JsonlBytes } from '../../utils/jsonlBackward.js';
import { openCodexRollout } from './codexRolloutSource.js';

export interface CodexRolloutReplay {
  events: ClaudeStreamEvent[];
  /** A turn was running at the end of what was read — started, not yet complete or aborted. */
  inFlight: boolean;
  /** True when the file was longer than the budget and only its tail was read. */
  trimmed: boolean;
  /** Bytes of the thread's own file the replay covers — where a follower of that file picks up. */
  readTo: number;
}

export { findCodexRollout } from './codexRolloutSource.js';

/** One tag block, start to end — the shape of everything the CLI injects as a "user" message. */
const INJECTED_BLOCK_RE = /^\s*<([a-z_]+)>[\s\S]*<\/\1>\s*$/;

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : ''))
    .join('');
}

/**
 * An assistant event for a rollout item, carrying the item's own id as the
 * event's `uuid` — stable across re-reads of the file, so whatever keys on an
 * event (the live-transcript mirror's dedup turn id) gets the item, not a guess.
 */
function assistant(content: Array<Record<string, unknown>>, itemId: string | null = null): ClaudeStreamEvent {
  return { type: 'assistant', ...(itemId ? { uuid: itemId } : {}), message: { role: 'assistant', content } };
}

/** A response item's id: its own `id`, else the tool call's `call_id`. */
function itemIdOf(p: Record<string, unknown>): string | null {
  if (typeof p.id === 'string' && p.id) return p.id;
  if (typeof p.call_id === 'string' && p.call_id) return p.call_id;
  return null;
}

/** The marker the Formatted view reads as "the person stopped this turn" — the same one the live Codex chat writes. */
const INTERRUPT_MARKER = '[Request interrupted by user]';

/** Whether a record opens a turn, closes one, or neither. */
export function codexRolloutTurnEdge(record: unknown): 'start' | 'end' | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as { type?: unknown; payload?: { type?: unknown } };
  if (r.type !== 'event_msg') return null;
  if (r.payload?.type === 'task_started') return 'start';
  if (r.payload?.type === 'task_complete' || r.payload?.type === 'turn_aborted') return 'end';
  return null;
}

/**
 * Map one rollout record to stream events (usually one, often none), each
 * carrying the record's own `timestamp` — when it was said, which a replay
 * into a live session would otherwise stamp with when it was read.
 */
export function mapCodexRolloutRecord(record: unknown): ClaudeStreamEvent[] {
  const events = rolloutRecordEvents(record);
  const timestamp = record && typeof record === 'object' ? (record as { timestamp?: unknown }).timestamp : undefined;
  if (typeof timestamp !== 'string' || events.length === 0) return events;
  return events.map((event) => ({ ...event, timestamp }));
}

function rolloutRecordEvents(record: unknown): ClaudeStreamEvent[] {
  if (!record || typeof record !== 'object') return [];
  const r = record as { type?: unknown; payload?: unknown };
  if (r.type === 'event_msg' && r.payload && typeof r.payload === 'object') {
    switch ((r.payload as { type?: unknown }).type) {
      case 'task_complete':
        return [{ type: 'result', subtype: 'success', is_error: false }];
      case 'turn_aborted':
        return [
          { type: 'user', message: { role: 'user', content: [{ type: 'text', text: INTERRUPT_MARKER }] } },
          { type: 'result', subtype: 'error_during_execution', is_error: true },
        ];
      default:
        return [];
    }
  }
  if (r.type !== 'response_item' || !r.payload || typeof r.payload !== 'object') return [];
  const p = r.payload as Record<string, unknown>;
  switch (p.type) {
    case 'message': {
      const text = textOf(p.content);
      if (!text.trim()) return [];
      if (p.role === 'assistant') return [assistant([{ type: 'text', text }], itemIdOf(p))];
      if (p.role === 'user') {
        if (INJECTED_BLOCK_RE.test(text)) return [];
        const uuid = itemIdOf(p);
        return [{ type: 'user', ...(uuid ? { uuid } : {}), message: { role: 'user', content: [{ type: 'text', text }] } }];
      }
      return []; // developer: the CLI's own instructions
    }
    case 'reasoning': {
      const summary = Array.isArray(p.summary) ? textOf(p.summary) : '';
      return summary.trim() ? [assistant([{ type: 'thinking', thinking: summary }], itemIdOf(p))] : [];
    }
    case 'function_call':
    case 'custom_tool_call': {
      const id = typeof p.call_id === 'string' ? p.call_id : typeof p.id === 'string' ? p.id : null;
      if (!id) return [];
      const name = typeof p.name === 'string' && p.name ? p.name : String(p.type);
      const raw = p.type === 'function_call' ? p.arguments : p.input;
      let input: Record<string, unknown> = {};
      if (typeof raw === 'string') {
        try {
          const parsed = JSON.parse(raw);
          input = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { input: raw };
        } catch {
          input = { input: raw };
        }
      } else if (raw && typeof raw === 'object') {
        input = raw as Record<string, unknown>;
      }
      return [assistant([{ type: 'tool_use', id, name, input }], itemIdOf(p))];
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      const id = typeof p.call_id === 'string' ? p.call_id : null;
      if (!id) return [];
      const content = textOf(p.output);
      return [{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: false }] } }];
    }
    default:
      return [];
  }
}

/** A page of a rollout's conversation, read back from some point in the file. */
export interface CodexRolloutPage {
  events: ClaudeStreamEvent[];
  /** The offset of the page's first record: there is more before it. Null when the page reaches the file's start. */
  earlier: number | null;
}

/** One record's events on a page being read back, and what a page could end at it. */
interface PageEntry {
  events: ClaudeStreamEvent[];
  start: number;
  /** Its first event is a message a reader can name (see {@link isFiledMainMessage}): a read further back can be anchored on it. */
  addressable: boolean;
  /** Its first event is something the person said: a turn starts here. */
  opensTurn: boolean;
  /** No tool result from here on is waiting for a call from before here. */
  closed: boolean;
}

/** Words the coder said, and nothing else — what a reply filed after its turn's end is. */
function isReplyEvent(event: ClaudeStreamEvent): boolean {
  const content = (event.message as { content?: unknown } | undefined)?.content;
  return event.type === 'assistant' && Array.isArray(content) && content.length > 0 && content.every((b) => (b as { type?: unknown })?.type === 'text');
}

function isToolResultEvent(event: ClaudeStreamEvent): boolean {
  const content = (event.message as { content?: unknown } | undefined)?.content;
  return event.type === 'user' && Array.isArray(content) && content.some((b) => (b as { type?: unknown })?.type === 'tool_result');
}

/** The tool_use / tool_result ids an event carries. */
function toolIdsOf(event: ClaudeStreamEvent, type: 'tool_use' | 'tool_result'): string[] {
  const content = (event.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const key = type === 'tool_use' ? 'id' : 'tool_use_id';
  return content
    .filter((b) => (b as { type?: unknown })?.type === type)
    .map((b) => (b as Record<string, unknown>)[key])
    .filter((id): id is string => typeof id === 'string');
}

/**
 * Where a page past twice its budget ends, no turn having started within
 * reach: the first record past the budget line no tool call is split at —
 * one a read can be anchored on first, and for an anchored page only that
 * (see {@link readCodexRolloutPageBefore}). Null while there is none: read on.
 * Never a record before the line: a page cut there would drop what filled it.
 */
function fallbackCut(page: readonly PageEntry[], budgetLine: number, anchored: boolean): number | null {
  let closed: number | null = null;
  for (let i = budgetLine; i < page.length; i++) {
    if (!page[i].closed) continue;
    if (page[i].addressable) return i;
    closed ??= i;
  }
  return anchored ? null : closed;
}

/**
 * The page of a rollout's conversation that ends at `end` (a line start),
 * read newest first until the events it shows fill `maxBytes` — the same
 * budget, in the same unit, as the Claude transcript replay
 * (`transcriptToEvents`), charged for what the view SHOWS, never for the
 * file's bytes. Most of a rollout is the CLI's bookkeeping, and one record of
 * it can be megabytes on its own — codex copies a command's whole output into
 * an `event_msg item_completed` — so a byte-tail read could land inside that
 * one record and show nothing at all.
 *
 * A page never ends between a tool call and its result: a result's call is
 * always on its page. It ends at something the person said where one is
 * within twice the budget, else at the start of a step of the reply.
 *
 * `anchored`: the page is a reader's opening read, and what it asks for next
 * is anchored on the oldest message it holds that has an id (the
 * conversation replay's `archiveCursorFor`). Such a page starts at a message
 * the rollout files with an id — the person's, a reply, its reasoning, a tool
 * call — so the read before it ends exactly where it starts, and paging back
 * shows every turn once. (Pages read after it are addressed by the offset
 * the last one started at, and may start anywhere.) A stretch with no such
 * message is read through: every tool call is filed with its `call_id`, so
 * only a tool-less chat from a CLI that filed no item ids has one longer than
 * a turn.
 *
 * A reply filed after its turn's end is read as part of that end (see the
 * file's head), and the two are one entry: a page never ends between them.
 *
 * `observe` sees every record read, the page's or not, newest first.
 */
export function readCodexRolloutPageBefore(
  fd: JsonlBytes,
  end: number,
  opts: { maxBytes: number; anchored: boolean },
  observe?: (record: unknown) => void,
): CodexRolloutPage {
  const page: PageEntry[] = [];
  /** Tool results on the page whose call has not been read yet. */
  const awaitingCall = new Set<string>();
  let bytes = 0;
  /** The index of the entry that filled the budget; -1 while it is not full. */
  let budgetLine = -1;
  let earlier: number | null = null;
  /** The newest entries on the page that are replies, read since the last turn start — filed after the end before them, if one is. */
  let trailingReplies = 0;

  for (const { line, start } of linesBackward(fd, end)) {
    const record = parseCodexRolloutLines(line.toString('utf8'))[0];
    if (record === undefined) continue;
    observe?.(record);
    const edge = codexRolloutTurnEdge(record);
    // Replies after a turn's start are that turn's own.
    if (edge === 'start') trailingReplies = 0;
    const events = mapCodexRolloutRecord(record);
    if (events.length === 0) continue;

    if (edge === 'end' && trailingReplies > 0) {
      // The turn's end, and the replies filed after it: one entry, the replies first.
      const replies = page.splice(page.length - trailingReplies).reverse();
      trailingReplies = 0;
      page.push({
        events: [...replies.flatMap((entry) => entry.events), ...events],
        start,
        // Its first record is the end, which names nothing: a read is never anchored here.
        addressable: false,
        opensTurn: false,
        closed: awaitingCall.size === 0,
      });
      bytes += JSON.stringify(events).length;
      if (budgetLine >= page.length) budgetLine = page.length - 1;
      if (budgetLine < 0 && bytes >= opts.maxBytes) budgetLine = page.length - 1;
      continue;
    }

    // There is a record before the page's oldest: the page could end at that
    // one, knowing now that it is not the file's first.
    if (budgetLine >= 0) {
      const oldest = page[page.length - 1];
      if (oldest.opensTurn && oldest.closed && (oldest.addressable || !opts.anchored)) {
        earlier = oldest.start;
        break;
      }
      if (bytes >= 2 * opts.maxBytes) {
        const cut = fallbackCut(page, budgetLine, opts.anchored);
        if (cut !== null) {
          page.length = cut + 1;
          earlier = page[cut].start;
          break;
        }
      }
    }

    for (const event of events) {
      for (const id of toolIdsOf(event, 'tool_result')) awaitingCall.add(id);
      for (const id of toolIdsOf(event, 'tool_use')) awaitingCall.delete(id);
    }
    const first = events[0];
    page.push({
      events,
      start,
      addressable: isFiledMainMessage(first),
      // Not the interrupt marker an aborted turn ends with: that is the CLI's.
      opensTurn: first.type === 'user' && !isToolResultEvent(first) && edge === null,
      closed: awaitingCall.size === 0,
    });
    trailingReplies = events.every(isReplyEvent) ? trailingReplies + 1 : 0;
    bytes += JSON.stringify(events).length;
    if (budgetLine < 0 && bytes >= opts.maxBytes) budgetLine = page.length - 1;
  }

  return { events: page.reverse().flatMap((entry) => entry.events), earlier };
}

/**
 * Replay a rollout file: its newest page (see {@link readCodexRolloutPageBefore}).
 * A long thread keeps its recent turns, the oldest ones go, and the replay
 * says it was trimmed — what went is read on request by
 * `readCodexRolloutArchive`, back from the page's first message.
 */
export function replayCodexRollout(file: string, opts: { maxBytes: number }): CodexRolloutReplay {
  const fd = openCodexRollout(file);
  try {
    const size = fd.size;
    // Only complete lines: the TUI may be mid-write, and a follower picks up
    // from `readTo`, so a trailing fragment belongs to its next read. Found on
    // the byte, not the decoded text — a character split mid-write would
    // otherwise miscount the offset.
    const readTo = completeLinesEnd(fd, size);
    // Where the thread's last turn stands is its newest turn edge.
    let inFlight: boolean | null = null;
    const seeEdge = (record: unknown) => {
      if (inFlight !== null) return;
      const edge = codexRolloutTurnEdge(record);
      if (edge) inFlight = edge === 'start';
    };
    const page = readCodexRolloutPageBefore(fd, readTo, { maxBytes: opts.maxBytes, anchored: true }, seeEdge);
    // Sought past the page too: a turn is bracketed by its own edges, so this
    // never reads further back than the turn in progress.
    if (inFlight === null && page.earlier !== null) {
      for (const { line } of linesBackward(fd, page.earlier)) {
        const record = parseCodexRolloutLines(line.toString('utf8'))[0];
        if (record !== undefined) seeEdge(record);
        if (inFlight !== null) break;
      }
    }
    // History a missing base file held is history not shown: trimmed, like a page cut short.
    return { events: page.events, inFlight: inFlight ?? false, trimmed: page.earlier !== null || fd.baseMissing, readTo: readTo - fd.inherited };
  } finally {
    fd.close();
  }
}

/** Complete rollout lines → their records; a line that is not JSON is skipped. */
export function parseCodexRolloutLines(text: string): unknown[] {
  const out: unknown[] = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try { out.push(JSON.parse(t)); } catch { /* not a record */ }
  }
  return out;
}

/**
 * The working directory codex recorded for a thread (`session_meta.cwd`, the
 * first record of its rollout), or null when the file does not say. What a
 * resume-by-id is checked against: a thread belongs to the directory it was
 * had in, and a chat on another channel's checkout has no business in it.
 */
export function readCodexRolloutCwd(file: string): string | null {
  // The whole first line: a real `session_meta` carries the CLI's base
  // instructions and runs ~18–22 KB, so a fixed-size head read cuts the JSON
  // and never finds the cwd.
  const first = readFirstLine(file);
  if (!first?.trim()) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(first); } catch { return null; }
  const r = parsed as { type?: unknown; payload?: { cwd?: unknown } };
  if (r.type !== 'session_meta') return null;
  return typeof r.payload?.cwd === 'string' ? r.payload.cwd : null;
}
