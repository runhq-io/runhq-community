/**
 * dragTracker — the pointer drag the page is in, kept for the diagnostics
 * that need to say "…while dragging a job row" (the long-frame reporter and
 * the main-thread watchdog share one).
 *
 * Listens in the capture phase: a handler that stops propagation (the job
 * rows do) must not hide the drag from the record.
 */

import type { ClientLongFrameDragContext } from '@runhq/server-protocol';

/** Characters of the drag source's text kept in the summary. */
const SOURCE_TEXT_CHARS = 48;

export interface DragState {
  /** `performance.now()` at `dragstart`. */
  startedAt: number;
  /** `performance.now()` at `drop`/`dragend`; null while in flight. */
  endedAt: number | null;
  /** The source element, summarised — see {@link describeDragSource}. */
  source: string;
}

export interface DragTracker {
  current(): DragState | null;
  uninstall(): void;
}

/**
 * `li.cursor-grab "evaluate agent chat capabilities and"` — enough to tell
 * a job row from a tab or a project card in the log, no more.
 */
export function describeDragSource(target: EventTarget | null): string {
  if (!(target instanceof Element)) return 'unknown';
  const tag = target.tagName.toLowerCase();
  const id = target.id ? `#${target.id}` : '';
  const classes = Array.from(target.classList).slice(0, 2).map((c) => `.${c}`).join('');
  const text = (target.textContent ?? '').replace(/\s+/g, ' ').trim();
  const snippet = text ? ` "${text.length > SOURCE_TEXT_CHARS ? `${text.slice(0, SOURCE_TEXT_CHARS)}…` : text}"` : '';
  return `${tag}${id}${classes}${snippet}`;
}

/**
 * The drag a moment belongs to, if any: one still in flight when the span
 * `[at, at + duration]` ran, or one that landed no more than `dropWindowMs`
 * before it started (the drop's own handler runs in a frame that began
 * before `dragend` fired).
 */
export function dragContextFor(
  drag: DragState | null,
  at: number,
  duration: number,
  dropWindowMs: number,
): ClientLongFrameDragContext | null {
  if (!drag) return null;
  const end = at + duration;
  if (end < drag.startedAt) return null;
  if (drag.endedAt === null) {
    return { phase: 'dragging', source: drag.source, sinceStartMs: Math.max(0, Math.round(at - drag.startedAt)) };
  }
  if (at - drag.endedAt > dropWindowMs) return null;
  return { phase: 'dropped', source: drag.source, sinceStartMs: Math.max(0, Math.round(at - drag.startedAt)) };
}

export function installDragTracker(win: Window & typeof globalThis = window): DragTracker {
  const now = () => win.performance.now();
  let drag: DragState | null = null;
  const onDragStart = (e: Event) => {
    drag = { startedAt: now(), endedAt: null, source: describeDragSource(e.target) };
  };
  const onDragFinish = () => {
    if (drag && drag.endedAt === null) drag.endedAt = now();
  };
  win.document.addEventListener('dragstart', onDragStart, true);
  win.document.addEventListener('dragend', onDragFinish, true);
  win.document.addEventListener('drop', onDragFinish, true);
  return {
    current: () => drag,
    uninstall: () => {
      drag = null;
      win.document.removeEventListener('dragstart', onDragStart, true);
      win.document.removeEventListener('dragend', onDragFinish, true);
      win.document.removeEventListener('drop', onDragFinish, true);
    },
  };
}
