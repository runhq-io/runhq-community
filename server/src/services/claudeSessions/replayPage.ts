/**
 * A coder conversation's replay, read a page at a time — the newest first.
 *
 * A long job's replay is megabytes (a 960-event conversation measured 1.9 MB,
 * most of it tool inputs and outputs the view draws as one line each). Sent
 * as one frame, the person waited for all of it to cross the network and be
 * drawn before seeing the last thing said, which is the one thing they opened
 * the job to read. So a viewer asks for the TAIL first and fetches what came
 * before it in pages, in the background.
 *
 * Pages are addressed by `runhqSeq` — the number every event in a session's
 * ring is stamped with as it is recorded — never by index: the ring trims its
 * front as the conversation grows, which moves every index but no sequence.
 *
 * A page never starts in the middle of a message: never on a tool result (its
 * call would be on the page before) nor on the second block of a message (the
 * CLI files one `assistant` event per block, all under one `message.id`). It
 * starts, where that is within reach, at something the person said — so the
 * first thing shown is an exchange from its question on, and a reply is not
 * split across pages — and otherwise at the first block of one of the coder's
 * messages. The client folds the pages together into exactly the conversation
 * a single full replay would have drawn.
 */
import type { ClaudeStreamEvent } from './transcriptRecords.js';

/** What a first read sends: enough to fill the screen with the latest exchange. */
export const REPLAY_TAIL_BYTES = 128 * 1024;
/**
 * What each later read sends. Large on purpose: once the tail is on screen
 * nobody is waiting on these, and every page the client folds in redraws the
 * conversation — measured on a 1.9 MB replay, four 512 KB pages cost twice the
 * drawing of one. Paging still bounds a single frame for the largest rings.
 */
export const REPLAY_PAGE_BYTES = 2 * 1024 * 1024;
/** No read may ask for less than this — a page has to hold at least a message. */
const MIN_PAGE_BYTES = 4 * 1024;

export interface ReplayPage {
  events: ClaudeStreamEvent[];
  /**
   * There is more before this page: pass this as `before` to read it. Null
   * when the page reaches the start of what the session holds.
   */
  earlier: number | null;
}

/** The size a client receives for this event: its JSON, pictures included. */
function wireSize(event: ClaudeStreamEvent): number {
  try {
    return JSON.stringify(event).length;
  } catch {
    return 512;
  }
}

export function messageIdOf(event: ClaudeStreamEvent | undefined): string | null {
  if (event?.type !== 'assistant') return null;
  const id = (event.message as { id?: unknown } | undefined)?.id;
  return typeof id === 'string' ? id : null;
}

export function isToolResult(event: ClaudeStreamEvent): boolean {
  if (event.type !== 'user') return false;
  const content = (event.message as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) && content.some((block) => (block as { type?: unknown } | null)?.type === 'tool_result');
}

/**
 * Can a page start at `log[i]`? Only where nothing before it is needed to
 * draw it: anywhere but a tool result or a later block of the message the
 * event before it opened.
 */
function isPageStart(log: readonly ClaudeStreamEvent[], i: number): boolean {
  const event = log[i];
  if (typeof event.runhqSeq !== 'number') return false; // only a stamped event is addressable
  if (isToolResult(event)) return false;
  const id = messageIdOf(event);
  return id === null || id !== messageIdOf(log[i - 1]);
}

/** Something the person said: a `user` event that is not tool results flowing back. */
function isPersonMessage(event: ClaudeStreamEvent): boolean {
  return event.type === 'user' && typeof event.runhqSeq === 'number' && !isToolResult(event);
}

/**
 * The newest page of `log` that ends before sequence `before` (the whole log
 * when absent), holding at least `maxBytes` of it where there is that much.
 * It starts at the nearest message the person sent once that much is held,
 * if one is within another `maxBytes`; else at the nearest message start.
 */
export function replayPage(
  log: readonly ClaudeStreamEvent[],
  options: { before?: number; maxBytes: number },
): ReplayPage {
  const maxBytes = Math.max(MIN_PAGE_BYTES, options.maxBytes);
  let end = log.length;
  if (options.before !== undefined) {
    end = 0;
    for (let i = log.length - 1; i >= 0; i--) {
      const seq = log[i].runhqSeq;
      if (typeof seq !== 'number' || seq < options.before) {
        end = i + 1;
        break;
      }
    }
  }

  let bytes = 0;
  let start = end;
  /** The nearest message start past the budget: where the page ends if no person's message is near. */
  let fallback: number | null = null;
  while (start > 0) {
    if (bytes >= maxBytes) {
      if (isPersonMessage(log[start])) break;
      if (fallback === null && isPageStart(log, start)) fallback = start;
      if (fallback !== null && bytes >= 2 * maxBytes) {
        start = fallback;
        break;
      }
    }
    start -= 1;
    bytes += wireSize(log[start]);
  }

  const events = log.slice(start, end);
  return { events, earlier: start > 0 ? (log[start].runhqSeq as number) : null };
}
