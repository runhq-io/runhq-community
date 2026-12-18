/**
 * Painting find matches in the Formatted chat, with the CSS Custom Highlight
 * API: ranges are registered by name and styled by `::highlight(name)` in
 * index.css — the browser draws them without a node of the conversation
 * changing.
 *
 * The highlight registry is one per document, and several chats can be open
 * in it at once (split panes, a past conversation beside a live one), each
 * with its own find. So each find owns its ranges here, and the two
 * registered highlights are always the union of what every open find holds.
 *
 * A host without the API (an older Safari or Firefox, jsdom) paints nothing;
 * the find still counts, steps and scrolls to each match.
 */

/** Every match of every open find. */
export const CHAT_FIND_HIGHLIGHT = 'chat-find';
/** The match each open find is on. */
export const CHAT_FIND_CURRENT_HIGHLIGHT = 'chat-find-current';

interface Owned {
  all: Range[];
  current: Range | null;
}

const owners = new Map<symbol, Owned>();

function registry(): HighlightRegistry | null {
  if (typeof CSS === 'undefined' || !('highlights' in CSS) || typeof Highlight === 'undefined') return null;
  return CSS.highlights;
}

function repaint(): void {
  const highlights = registry();
  if (!highlights) return;
  const all: Range[] = [];
  const current: Range[] = [];
  for (const owned of owners.values()) {
    for (const r of owned.all) if (r !== owned.current) all.push(r);
    if (owned.current) current.push(owned.current);
  }
  if (all.length) highlights.set(CHAT_FIND_HIGHLIGHT, new Highlight(...all));
  else highlights.delete(CHAT_FIND_HIGHLIGHT);
  if (current.length) highlights.set(CHAT_FIND_CURRENT_HIGHLIGHT, new Highlight(...current));
  else highlights.delete(CHAT_FIND_CURRENT_HIGHLIGHT);
}

/** Show `all` as one find's matches, `current` as the one it is on. */
export function paintChatFind(owner: symbol, all: Range[], current: Range | null): void {
  owners.set(owner, { all, current });
  repaint();
}

/** Take one find's matches off the page. */
export function clearChatFind(owner: symbol): void {
  if (owners.delete(owner)) repaint();
}
