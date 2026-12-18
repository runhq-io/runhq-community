/**
 * longFrameReporter — the client's black box for "the client froze".
 *
 * A freeze is one animation frame the main thread never finished: input is
 * swallowed, the drag ghost stops, the page looks dead. The report that
 * reaches us afterwards ("dragging a job froze the client") carries none of
 * what was running, and a reproduction on another machine, against another
 * page state, need not stall at all — the Jobs-list drag has been "fixed" once
 * already on exactly that basis. So the page records the stall itself.
 *
 * Chrome's Long Animation Frames API attributes every frame over 50 ms to the
 * scripts that ran in it — invoker (`HTMLLIElement.ondragover`,
 * `WebSocket.onmessage`), source location, and how much of each script's time
 * was style/layout it forced. Frames past {@link LongFrameReporterOptions.thresholdMs}
 * are shipped to the workspace server (`POST /api/logs/client`) with the
 * pointer-drag context — in flight, or landed within the last few seconds —
 * and read back from `GET /api/logs?category=browser`.
 *
 * Deliberately narrow: only stalls a person notices (1 s+ by default; 250 ms+
 * while a drag is in flight, where a "freeze" may be a run of shorter stalls
 * rather than one long one), a per-minute cap so a wedged page cannot flood
 * the log, and no buffered entries so page-load frames are not mistaken for
 * interaction stalls. Browsers without the API get a no-op install.
 *
 * An entry is delivered when its frame ends, so a stall the user ends by
 * killing the tab never gets here; `mainThreadWatchdog.ts` covers that from
 * a worker thread.
 */

import type {
  ClientLongFrameDragContext,
  ClientLongFrameReport,
  ClientLongFrameScript,
} from '@runhq/server-protocol';
import { dragContextFor, installDragTracker, type DragTracker } from './dragTracker';

/** The `PerformanceObserver` entry type; lib.dom has no typings for it yet. */
export const LONG_FRAME_ENTRY_TYPE = 'long-animation-frame';

interface PerformanceScriptTiming extends PerformanceEntry {
  invoker: string;
  invokerType: string;
  sourceURL: string;
  sourceFunctionName: string;
  sourceCharPosition: number;
  forcedStyleAndLayoutDuration: number;
  pauseDuration: number;
}

interface PerformanceLongAnimationFrameTiming extends PerformanceEntry {
  renderStart: number;
  styleAndLayoutStart: number;
  firstUIEventTimestamp: number;
  blockingDuration: number;
  scripts: PerformanceScriptTiming[];
}

export interface LongFrameReporterOptions {
  report: (report: ClientLongFrameReport) => void;
  /** Frames at least this long are reported. Default 1000 — a stall a person notices, not ordinary jank. */
  thresholdMs?: number;
  /** The bar while a drag is in flight or just landed. Default 250. */
  dragThresholdMs?: number;
  /** Reports per rolling minute before the rest are dropped. Default 6. */
  maxReportsPerMinute?: number;
  /** How long after a drop a frame still counts as the drop's. Default 5000. */
  dropWindowMs?: number;
  /** The window to observe; the real one by default. A seam for tests. */
  win?: Window & typeof globalThis;
  /** A drag tracker the page already runs (shared with the watchdog); one is installed here otherwise. */
  drag?: DragTracker;
}

/** Scripts kept per report — the longest ones; a frame can hold hundreds. */
export const MAX_SCRIPTS_PER_REPORT = 12;

export function isLongFrameReportingSupported(win: Window & typeof globalThis = window): boolean {
  const ctor = win.PerformanceObserver as (typeof PerformanceObserver & { supportedEntryTypes?: readonly string[] }) | undefined;
  return !!ctor?.supportedEntryTypes?.includes(LONG_FRAME_ENTRY_TYPE);
}

function toScript(s: PerformanceScriptTiming): ClientLongFrameScript {
  return {
    invoker: s.invoker,
    invokerType: s.invokerType,
    sourceURL: s.sourceURL,
    sourceFunctionName: s.sourceFunctionName,
    sourceCharPosition: s.sourceCharPosition,
    duration: Math.round(s.duration),
    forcedStyleAndLayoutDuration: Math.round(s.forcedStyleAndLayoutDuration),
    pauseDuration: Math.round(s.pauseDuration),
  };
}

/** A timestamp of 0 means "never happened" in the LoAF entry. */
const offsetOrNull = (stamp: number, frameStart: number): number | null =>
  stamp > 0 ? Math.round(stamp - frameStart) : null;

export function toReport(
  entry: PerformanceLongAnimationFrameTiming,
  drag: ClientLongFrameDragContext | null,
  win: Window & typeof globalThis,
): ClientLongFrameReport {
  const scripts = [...(entry.scripts ?? [])]
    .sort((a, b) => b.duration - a.duration)
    .slice(0, MAX_SCRIPTS_PER_REPORT)
    .map(toScript);
  return {
    duration: Math.round(entry.duration),
    blockingDuration: Math.round(entry.blockingDuration),
    renderStartOffset: offsetOrNull(entry.renderStart, entry.startTime),
    styleAndLayoutStartOffset: offsetOrNull(entry.styleAndLayoutStart, entry.startTime),
    firstUIEventOffset: offsetOrNull(entry.firstUIEventTimestamp, entry.startTime),
    scripts,
    drag,
    route: win.location.pathname,
    userAgent: win.navigator.userAgent,
    at: Math.round(win.performance.timeOrigin + entry.startTime),
  };
}

/**
 * Start observing. Returns the uninstaller. A no-op (still returning an
 * uninstaller) where the browser lacks the API.
 */
export function installLongFrameReporter(options: LongFrameReporterOptions): () => void {
  const win = options.win ?? window;
  const thresholdMs = options.thresholdMs ?? 1000;
  const dragThresholdMs = options.dragThresholdMs ?? 250;
  const maxPerMinute = options.maxReportsPerMinute ?? 6;
  const dropWindowMs = options.dropWindowMs ?? 5000;
  if (!isLongFrameReportingSupported(win)) return () => {};

  const now = () => win.performance.now();
  const ownDrag = options.drag ? null : installDragTracker(win);
  const drag = options.drag ?? ownDrag!;

  const sent: number[] = [];
  const underCap = (t: number): boolean => {
    while (sent.length && t - sent[0] > 60_000) sent.shift();
    if (sent.length >= maxPerMinute) return false;
    sent.push(t);
    return true;
  };

  const observer = new win.PerformanceObserver((list) => {
    for (const raw of list.getEntries()) {
      const entry = raw as PerformanceLongAnimationFrameTiming;
      const context = dragContextFor(drag.current(), entry.startTime, entry.duration, dropWindowMs);
      if (entry.duration < (context ? dragThresholdMs : thresholdMs)) continue;
      if (!underCap(now())) continue;
      options.report(toReport(entry, context, win));
    }
  });
  observer.observe({ type: LONG_FRAME_ENTRY_TYPE, buffered: false });

  return () => {
    observer.disconnect();
    ownDrag?.uninstall();
  };
}
