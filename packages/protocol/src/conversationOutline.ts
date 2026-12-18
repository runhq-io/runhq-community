/**
 * A conversation's outline: one entry per message the person sent, with the
 * start of what the coder answered — what the chat view's jump rail lists for
 * the part of a long conversation the reader has not loaded yet.
 *
 * The rail lists every message of the conversation, but the view loads a long
 * one newest page first and the pages above only when the reader scrolls up
 * to them. Loading all of it to draw a list of ticks would send the whole
 * transcript (megabytes) to show a few hundred characters. So the server reads
 * the transcript for the outline alone, and the view lists its entries above
 * the messages it has drawn.
 *
 * What counts as "a message the person sent" is decided here, once, for the
 * server that writes the outline and the chat view that draws the messages:
 * the CLI also files user records the person never typed (below), and the
 * outline must list exactly the messages the view would draw for them.
 */

/**
 * The text the CLI records as a user message when a turn is interrupted
 * (verified against claude 2.1.209 / 2.1.263 transcripts). It is the only
 * signal there is — the record has no other marker.
 */
const INTERRUPT_MARKERS = new Set([
  '[Request interrupted by user]',
  '[Request interrupted by user for tool use]',
]);

/**
 * The CLI files its own slash commands into the transcript as user records:
 * the invocation as `<command-name>/model</command-name>…<command-args>sonnet
 * </command-args>` and the outcome as `<local-command-stdout>Set model to
 * sonnet</local-command-stdout>`. A `set_model` from the composer produces the
 * same pair. Neither is something the person said: the invocation is dropped
 * and the outcome shown as a status line, exactly as the terminal shows it.
 */
export function localCommandRecord(text: string): { kind: 'invocation' } | { kind: 'output'; text: string } | null {
  const trimmed = text.trim();
  if (/^<command-name>/.test(trimmed)) return { kind: 'invocation' };
  const output = trimmed.match(/^<local-command-stdout>([\s\S]*?)<\/local-command-stdout>$/);
  if (output) return { kind: 'output', text: output[1].trim() };
  return null;
}

/**
 * The CLI queues its own background-task and Monitor events for itself as
 * plain user records — `<task-notification>` envelopes nobody typed (no flag
 * distinguishes them; verified on 2.1.267). Read as one plain line each, or
 * null when the text is not made of them: a status the person can skim,
 * instead of XML rendered as if they had said it.
 */
export function cliNotificationLines(text: string): string[] | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('<task-notification>')) return null;
  const envelopes = [...trimmed.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)];
  if (envelopes.length === 0) return null;
  // Only envelopes, possibly separated by whitespace — anything else is prose.
  if (trimmed.replace(/<task-notification>[\s\S]*?<\/task-notification>/g, '').trim() !== '') return null;
  const field = (body: string, name: string): string | null => {
    const m = body.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
    return m ? m[1].trim() : null;
  };
  return envelopes.map(([, body]) => {
    const summary = field(body, 'summary');
    const status = field(body, 'status');
    const event = field(body, 'event');
    const head = status ? `Background task ${status}` : summary ?? 'Background task';
    const tail = status ? summary : event;
    return tail ? `${head} — ${tail}` : head;
  });
}

export function isClaudeInterruptMarker(text: string): boolean {
  return INTERRUPT_MARKERS.has(text.trim());
}

/**
 * Something the person said, read off a `user` message's content: its text
 * and how many pictures it carried. Null for anything else a user record
 * carries — tool results flowing back, the interrupt marker, slash-command
 * bookkeeping, the CLI's background-task notices — which the chat view draws
 * as status lines, if at all, never as a message from the person.
 */
export function personMessageOf(content: unknown): { text: string; images: number } | null {
  const texts: string[] = [];
  let images = 0;
  if (typeof content === 'string') {
    if (content) texts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === 'tool_result') return null;
      if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
      else if (b.type === 'image') images += 1;
    }
  }
  const joined = texts.join('');
  if (images === 0) {
    if (!joined) return null;
    if (isClaudeInterruptMarker(joined) || cliNotificationLines(joined) || localCommandRecord(joined)) return null;
  }
  return { text: texts.join('\n').trim(), images };
}

/** How much of a message an outline entry carries — more than the rail's preview shows, never the whole of a long one. */
export const OUTLINE_PROMPT_CHARS = 240;
/** How much of the coder's answer an outline entry carries. */
export const OUTLINE_REPLY_CHARS = 200;

/** The first `max` characters of `text`, whitespace intact, never splitting a surrogate pair. */
export function outlineSnippet(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = max;
  const code = text.charCodeAt(cut - 1);
  if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  return `${text.slice(0, cut).trimEnd()}…`;
}

/** One message the person sent, as the outline lists it. */
export interface ConversationOutlineEntry {
  /**
   * The byte offset of the record in the coder's transcript. A page read back
   * from the transcript starts at an offset too (its `earlier`), so a reader
   * holding pages from offset X on has drawn every entry at X or after.
   */
  offset: number;
  /** The id the transcript files the message under — the id its drawn turn has; null where the coder files none. */
  uuid: string | null;
  /** What the person typed, up to {@link OUTLINE_PROMPT_CHARS}. Empty for a picture alone. */
  prompt: string;
  images: number;
  /** The start of the coder's last reply to it, up to {@link OUTLINE_REPLY_CHARS}; empty while it has said nothing. */
  reply: string;
}
