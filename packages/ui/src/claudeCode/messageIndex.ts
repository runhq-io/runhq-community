/**
 * The conversation's table of contents — one entry per message the person
 * sent, for the Formatted view's jump rail.
 *
 * Like the prompt history, it is read off the rendered conversation rather
 * than kept anywhere of its own, so it can never name a message that is not
 * on screen. Lines the CLI files as user records on the person's behalf
 * (interrupt markers, slash-command bookkeeping) never reach `turns` as
 * `user`, so every entry here is something the person actually said.
 */
import { OUTLINE_REPLY_CHARS, outlineSnippet, type ConversationOutlineEntry } from '@runhq/server-protocol';
import { userTurnId, type ClaudeTurn } from './reducer';

export interface ClaudeMessageMark {
  /** The user turn's id — what the view scrolls to. */
  turnId: string;
  /** What the person typed, whitespace intact. Empty for a picture alone. */
  prompt: string;
  /** Pictures the message carried. */
  images: number;
  /**
   * The start of the coder's last reply to it — the same text the outline
   * carries for a message not drawn yet. Empty while it has said nothing.
   */
  reply: string;
}

function textOf(turn: ClaudeTurn): string {
  return turn.blocks
    .flatMap((b) => (b.kind === 'text' ? [b.text] : []))
    .join('\n')
    .trim();
}

/** The person's messages in the conversation, oldest first. */
export function messageIndexOf(turns: ClaudeTurn[]): ClaudeMessageMark[] {
  const marks: ClaudeMessageMark[] = [];
  for (const turn of turns) {
    if (turn.role === 'user') {
      marks.push({
        turnId: turn.id,
        prompt: textOf(turn),
        images: turn.blocks.filter((b) => b.kind === 'image').length,
        reply: '',
      });
      continue;
    }
    const mark = marks[marks.length - 1];
    if (!mark || turn.role !== 'assistant') continue;
    // The reply that answers a message is the last thing the coder said before the next one.
    for (let i = turn.blocks.length - 1; i >= 0; i--) {
      const block = turn.blocks[i];
      if (block.kind === 'text' && block.text.trim()) {
        mark.reply = outlineSnippet(block.text.trim(), OUTLINE_REPLY_CHARS);
        break;
      }
    }
  }
  return marks;
}

/** One tick of the jump rail: a message drawn, or one of the outline's not read in yet. */
export interface ClaudeRailMark {
  key: string;
  prompt: string;
  images: number;
  reply: string;
  /**
   * The turn it is drawn as — or, not drawn yet, will be once read in. Null
   * only for a message not drawn whose coder filed it with no id.
   */
  turnId: string | null;
  /** Not drawn yet: where it is in the transcript, to read the conversation down to before going there. Null once drawn. */
  offset: number | null;
}

/**
 * The jump rail's list: the outline's messages not read in yet (they are all
 * older than anything drawn), then the messages drawn. As pages are read in,
 * entries move from the first part to the second and the list keeps its
 * length and order — a tick stays where it was.
 */
export function messageRailOf(outline: ConversationOutlineEntry[], marks: ClaudeMessageMark[]): ClaudeRailMark[] {
  return [
    ...outline.map((entry) => ({
      key: `outline:${entry.offset}`,
      prompt: entry.prompt,
      images: entry.images,
      reply: entry.reply,
      turnId: entry.uuid ? userTurnId(entry.uuid) : null,
      offset: entry.offset,
    })),
    ...marks.map((mark) => ({ ...mark, key: mark.turnId, offset: null })),
  ];
}

/**
 * Which message the reader is on: the last one whose top has passed the
 * reading line — or, scrolled to the end, the last one on screen at all,
 * because a short final exchange can never scroll up to the line.
 *
 * `tops` are each mark's top edge in the same frame as `readingLine` and
 * `viewportBottom`, in index order; null for a mark not laid out.
 */
export function activeMessageIndex(
  tops: Array<number | null>,
  { readingLine, viewportBottom, atEnd }: { readingLine: number; viewportBottom: number; atEnd: boolean },
): number {
  const line = atEnd ? viewportBottom : readingLine;
  let active = -1;
  tops.forEach((top, i) => {
    if (top !== null && top <= line) active = i;
  });
  // Above the first message the reader is still in its part of the page.
  if (active === -1 && tops.length > 0) return 0;
  return active;
}
