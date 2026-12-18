/**
 * Prompt history for the chat composer — ↑ and ↓ walk back through what the
 * person has said in this conversation, the way they do in the terminal.
 *
 * The history is not stored anywhere of its own: it is read off the rendered
 * conversation, which the transcript replay rebuilds on every attach. So it
 * survives a reload, follows the conversation between devices, and can never
 * disagree with what is on screen. Lines the CLI files as user records on the
 * person's behalf (interrupt markers, skill bodies, slash-command bookkeeping)
 * never reach `turns` as `user` — the server and reducer drop or relabel them —
 * so nothing here has to know about them.
 *
 * Browsing is a cursor over that list plus the draft it started from, so ↓
 * past the newest entry gives back whatever was half-typed when ↑ was first
 * pressed. The functions are pure: the composer owns the cursor and decides
 * when a keypress means "recall" rather than "move the caret".
 */
import type { ClaudeTurn } from './reducer';

export interface PromptHistoryCursor {
  /** Position in the history of the entry now shown; null when the draft is. */
  index: number | null;
  /** What was being typed when browsing began; restored on the way back down. */
  draft: string;
}

/** Not browsing: the composer shows what the person is typing. */
export const promptHistoryAtDraft: PromptHistoryCursor = { index: null, draft: '' };

export interface PromptHistoryRecall {
  cursor: PromptHistoryCursor;
  /** What the composer should now show. */
  text: string;
}

function spokenText(turn: ClaudeTurn): string {
  return turn.blocks
    .flatMap((b) => (b.kind === 'text' ? [b.text] : []))
    .join('\n')
    .trim();
}

/**
 * What the person has said, oldest first — the conversation, then anything
 * still queued behind a running turn. A message that was only a picture has
 * nothing to recall. The same words sent twice in a row are one entry, so ↑
 * never appears to do nothing.
 */
export function promptHistoryOf(turns: ClaudeTurn[], queued: ClaudeTurn[] = []): string[] {
  const history: string[] = [];
  for (const turn of [...turns, ...queued]) {
    if (turn.role !== 'user') continue;
    const text = spokenText(turn);
    if (!text || history[history.length - 1] === text) continue;
    history.push(text);
  }
  return history;
}

/**
 * Step to the previous entry. `current` is what the composer shows now; it is
 * kept as the draft when this is the first step back. Null at the oldest entry
 * (or with nothing to recall): the keypress should do what it normally does.
 */
export function recallOlder(history: string[], cursor: PromptHistoryCursor, current: string): PromptHistoryRecall | null {
  const from = Math.min(cursor.index ?? history.length, history.length);
  if (from === 0) return null;
  const index = from - 1;
  return { cursor: { index, draft: cursor.index === null ? current : cursor.draft }, text: history[index] };
}

/**
 * Step to the next entry, or back to the draft past the newest one. Null when
 * not browsing: there is nothing newer than what is being typed.
 */
export function recallNewer(history: string[], cursor: PromptHistoryCursor): PromptHistoryRecall | null {
  if (cursor.index === null) return null;
  const index = cursor.index + 1;
  if (index >= history.length) return { cursor: promptHistoryAtDraft, text: cursor.draft };
  return { cursor: { ...cursor, index }, text: history[index] };
}

/** What taking the queue back puts in the composer. */
export interface QueuedRecall {
  text: string;
  /** Pictures the queued messages carried, to attach again. */
  images: Array<{ mediaType: string; data: string }>;
}

/**
 * The composer after ↑ takes queued messages back, as the terminal does with
 * its queue: their words, oldest first, ahead of whatever is being typed, and
 * their pictures as attachments — so sending again sends what was queued. A
 * picture the replay elided (`data` null) has nothing left to send.
 */
export function recallQueued(withdrawn: ClaudeTurn[], current: string): QueuedRecall {
  const images: QueuedRecall['images'] = [];
  for (const turn of withdrawn) {
    for (const block of turn.blocks) {
      if (block.kind === 'image' && block.data) images.push({ mediaType: block.mediaType, data: block.data });
    }
  }
  const text = [...withdrawn.map(spokenText), current].filter(Boolean).join('\n');
  return { text, images };
}

/**
 * Whether ↑ at this caret has nowhere to go inside the text. Logical lines:
 * the composer's own wrapping is not knowable here, and "the first line of
 * what I typed" is the rule the terminal follows too.
 */
export function caretOnFirstLine(value: string, caret: number): boolean {
  return !value.slice(0, caret).includes('\n');
}

/** Whether ↓ at this caret has nowhere to go inside the text. */
export function caretOnLastLine(value: string, caret: number): boolean {
  return !value.slice(caret).includes('\n');
}
