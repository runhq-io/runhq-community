/**
 * Find in the Formatted chat — the search itself, apart from any React.
 *
 * The conversation is rich DOM (markdown, code, tool lines), so a match is
 * found in the text the reader SEES and handed back as DOM `Range`s: what the
 * highlighter paints (`chatFindHighlights`) and what the viewport scrolls to.
 * The DOM itself is never touched — wrapping matches in `<mark>` would fight
 * React for nodes it owns and break on every streamed delta.
 *
 * The text is read as one string per conversation with a line break wherever
 * one block ends and the next begins, so a phrase matches across inline
 * formatting ("the **bold** word") but never runs from one paragraph into the
 * next. Text the reader cannot see (the narrow/wide variants of a label, a
 * collapsed detail) is skipped, so every count is something on screen.
 *
 * The query rules are the terminal find bar's (`@runhq/ui` terminalSearch):
 * same toggles, same validity check, same result cap.
 */
import {
  TERMINAL_SEARCH_HIGHLIGHT_LIMIT,
  isValidSearchQuery,
  type TerminalSearchOptions,
} from '../terminalSearch';

/** A run of the conversation's text and where it starts in the joined string. */
interface TextRun {
  node: Text;
  start: number;
}

/** The conversation's visible text, joined, with the nodes it came from. */
export interface ChatText {
  text: string;
  runs: TextRun[];
}

/** A match as offsets into `ChatText.text`. */
export interface TextMatch {
  start: number;
  end: number;
}

/** Elements whose text is never prose a reader is looking at. */
const NON_TEXT_ELEMENTS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'TEXTAREA', 'INPUT', 'SELECT']);

/**
 * The element whose box a text node's line belongs to: its nearest ancestor
 * that is not laid out inline. Two runs under different ones are on different
 * lines, and the joined text gets a break between them.
 */
function blockOf(el: Element, root: Element, displays: Map<Element, string>): Element {
  let cur: Element | null = el;
  while (cur && cur !== root) {
    let display = displays.get(cur);
    if (display === undefined) {
      display = getComputedStyle(cur).display;
      displays.set(cur, display);
    }
    if (!display.startsWith('inline') && display !== 'contents') return cur;
    cur = cur.parentElement;
  }
  return root;
}

/** Whether the reader can see this element's text. */
function isShown(el: Element, cache: Map<Element, boolean>): boolean {
  const known = cache.get(el);
  if (known !== undefined) return known;
  let shown: boolean;
  if (NON_TEXT_ELEMENTS.has(el.tagName) || el.closest('[data-find-skip]')) shown = false;
  // `checkVisibility` answers display:none anywhere up the tree, content-visibility
  // and a closed <details>. A host without it (jsdom) treats all text as shown.
  else if (typeof el.checkVisibility === 'function') shown = el.checkVisibility();
  else shown = true;
  cache.set(el, shown);
  return shown;
}

/** Read the visible text under `root`. */
export function collectChatText(root: Element): ChatText {
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const displays = new Map<Element, string>();
  const shown = new Map<Element, boolean>();
  const runs: TextRun[] = [];
  let text = '';
  let lastBlock: Element | null = null;
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const data = node.data;
    const parent = node.parentElement;
    if (!data || !parent || !isShown(parent, shown)) continue;
    // A closed <details> renders only its summary: an element inside it is
    // answered by checkVisibility, but a bare text node is not an element.
    if (parent instanceof HTMLDetailsElement && !parent.open) continue;
    const block = blockOf(parent, root, displays);
    if (lastBlock && block !== lastBlock && !text.endsWith('\n')) text += '\n';
    lastBlock = block;
    runs.push({ node, start: text.length });
    text += data;
  }
  return { text, runs };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The query as a global RegExp. Whole word means no letter, digit or `_` of
 * any script on either side — which takes the `u` flag. A user's own regex
 * was validated without it and may not compile under it (`\-`, `\a`); that
 * pair falls back to ASCII word characters rather than to nothing.
 */
function compile(query: string, options: TerminalSearchOptions): RegExp | null {
  const flags = `g${options.caseSensitive ? '' : 'i'}`;
  const source = options.regex ? query : escapeRegExp(query);
  const candidates: Array<[string, string]> = options.wholeWord
    ? [
        [`(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`, `${flags}u`],
        [`(?<!\\w)(?:${source})(?!\\w)`, flags],
      ]
    : [[source, flags]];
  for (const [src, f] of candidates) {
    try {
      return new RegExp(src, f);
    } catch {
      // next candidate
    }
  }
  return null;
}

/**
 * Every match of `query` in `text`, in order, up to the shared result cap.
 * An empty query or a regex that will not compile matches nothing; a pattern
 * that can match the empty string never yields an empty match.
 */
export function findTextMatches(text: string, query: string, options: TerminalSearchOptions): TextMatch[] {
  if (!query || !isValidSearchQuery(query, options)) return [];
  const pattern = compile(query, options);
  if (!pattern) return [];
  const matches: TextMatch[] = [];
  for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
    if (m[0].length === 0) {
      pattern.lastIndex += 1;
      continue;
    }
    matches.push({ start: m.index, end: m.index + m[0].length });
    if (matches.length >= TERMINAL_SEARCH_HIGHLIGHT_LIMIT) break;
  }
  return matches;
}

/** The run holding offset `at`: the last one starting at or before it. */
function runAt(runs: TextRun[], at: number): number {
  let lo = 0;
  let hi = runs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (runs[mid].start <= at) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** The DOM range a match covers. Offsets landing on a block break snap to the nearest text. */
export function rangeOfMatch(chat: ChatText, match: TextMatch): Range | null {
  const { runs } = chat;
  if (runs.length === 0) return null;
  const s = runAt(runs, match.start);
  const e = runAt(runs, match.end - 1);
  const startRun = runs[s];
  const endRun = runs[e];
  const range = startRun.node.ownerDocument.createRange();
  range.setStart(startRun.node, Math.min(Math.max(0, match.start - startRun.start), startRun.node.data.length));
  range.setEnd(endRun.node, Math.min(Math.max(0, match.end - endRun.start), endRun.node.data.length));
  return range;
}

/** Find `query` in what is drawn under `root`, as ranges in document order. */
export function findInChat(root: Element, query: string, options: TerminalSearchOptions): Range[] {
  if (!query) return [];
  const chat = collectChatText(root);
  const ranges: Range[] = [];
  for (const match of findTextMatches(chat.text, query, options)) {
    const range = rangeOfMatch(chat, match);
    if (range) ranges.push(range);
  }
  return ranges;
}

/**
 * Which match to stand on after the matches were found again: the first one
 * at or after `anchor` (where the reader was), so a re-search as the
 * conversation streams or the query grows does not move them backwards.
 * Past the last match it is the last one; with no anchor, the first.
 */
export function matchAtOrAfter(ranges: Range[], anchor: Range | null): number {
  if (ranges.length === 0) return -1;
  if (!anchor || !anchor.startContainer.isConnected) return 0;
  for (let i = 0; i < ranges.length; i++) {
    if (ranges[i].compareBoundaryPoints(Range.START_TO_START, anchor) >= 0) return i;
  }
  return ranges.length - 1;
}
