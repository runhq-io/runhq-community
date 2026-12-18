// @vitest-environment jsdom
//
// The client's long-frame black box: which frames it reports, what it says
// about them, and how it ties a stall to the drag that was in flight.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  installLongFrameReporter,
  isLongFrameReportingSupported,
  LONG_FRAME_ENTRY_TYPE,
  MAX_SCRIPTS_PER_REPORT,
} from './longFrameReporter';
import { dragContextFor, describeDragSource, installDragTracker } from './dragTracker';

type Entry = Record<string, unknown>;

/**
 * A window whose PerformanceObserver we drive by hand: `emit(entries)` plays
 * a batch of long-animation-frame entries into the installed observer.
 */
function fakeWindow(opts: { supported?: boolean } = {}) {
  let callback: ((list: { getEntries: () => Entry[] }) => void) | null = null;
  let observed: unknown = null;
  let disconnected = false;
  let clock = 10_000;
  class FakePerformanceObserver {
    static supportedEntryTypes = opts.supported === false ? ['longtask'] : ['longtask', LONG_FRAME_ENTRY_TYPE];
    constructor(cb: (list: { getEntries: () => Entry[] }) => void) { callback = cb; }
    observe(o: unknown) { observed = o; }
    disconnect() { disconnected = true; }
  }
  const win = {
    PerformanceObserver: FakePerformanceObserver,
    performance: { now: () => clock, timeOrigin: 1_700_000_000_000 },
    document,
    location: { pathname: '/server/ws-1/project/p-1/jobs/job-1' },
    navigator: { userAgent: 'TestBrowser/1.0' },
  } as unknown as Window & typeof globalThis;
  return {
    win,
    emit: (entries: Entry[]) => callback!({ getEntries: () => entries }),
    advance: (ms: number) => { clock += ms; },
    now: () => clock,
    observed: () => observed,
    disconnected: () => disconnected,
  };
}

const frame = (over: Entry = {}): Entry => ({
  entryType: LONG_FRAME_ENTRY_TYPE,
  startTime: 10_000,
  duration: 1500,
  renderStart: 11_400,
  styleAndLayoutStart: 11_450,
  firstUIEventTimestamp: 10_010,
  blockingDuration: 1450,
  scripts: [
    { invoker: 'HTMLLIElement.ondragover', invokerType: 'event-listener', sourceURL: 'https://app/assets/index.js', sourceFunctionName: 'onDragOver', sourceCharPosition: 1234, duration: 1380, forcedStyleAndLayoutDuration: 1200, pauseDuration: 0 },
    { invoker: 'WebSocket.onmessage', invokerType: 'event-listener', sourceURL: 'https://app/assets/index.js', sourceFunctionName: 'onmessage', sourceCharPosition: 99, duration: 40, forcedStyleAndLayoutDuration: 0, pauseDuration: 0 },
  ],
  ...over,
});

describe('installLongFrameReporter', () => {
  beforeEach(() => {
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
  });

  it('is a no-op where the browser lacks long-animation-frame entries', () => {
    const f = fakeWindow({ supported: false });
    const report = vi.fn();
    expect(isLongFrameReportingSupported(f.win)).toBe(false);
    const uninstall = installLongFrameReporter({ report, win: f.win });
    expect(f.observed()).toBeNull();
    uninstall();
    expect(report).not.toHaveBeenCalled();
  });

  it('observes live (not buffered) long-animation-frame entries', () => {
    const f = fakeWindow();
    installLongFrameReporter({ report: vi.fn(), win: f.win });
    expect(f.observed()).toEqual({ type: LONG_FRAME_ENTRY_TYPE, buffered: false });
  });

  it('reports a frame past the threshold with its scripts longest-first and offsets relative to the frame', () => {
    const f = fakeWindow();
    const report = vi.fn();
    installLongFrameReporter({ report, win: f.win });
    f.emit([frame()]);
    expect(report).toHaveBeenCalledTimes(1);
    const r = report.mock.calls[0][0];
    expect(r).toMatchObject({
      duration: 1500,
      blockingDuration: 1450,
      renderStartOffset: 1400,
      styleAndLayoutStartOffset: 1450,
      firstUIEventOffset: 10,
      drag: null,
      route: '/server/ws-1/project/p-1/jobs/job-1',
      userAgent: 'TestBrowser/1.0',
      at: 1_700_000_010_000,
    });
    expect(r.scripts.map((s: { invoker: string }) => s.invoker)).toEqual(['HTMLLIElement.ondragover', 'WebSocket.onmessage']);
    expect(r.scripts[0]).toMatchObject({ sourceFunctionName: 'onDragOver', sourceCharPosition: 1234, duration: 1380, forcedStyleAndLayoutDuration: 1200 });
  });

  it('ignores frames under the threshold — ordinary jank is not a freeze', () => {
    const f = fakeWindow();
    const report = vi.fn();
    installLongFrameReporter({ report, win: f.win, thresholdMs: 1000 });
    f.emit([frame({ duration: 999 })]);
    expect(report).not.toHaveBeenCalled();
    f.emit([frame({ duration: 1000 })]);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('lowers the bar while a drag is in flight — a drag that feels frozen is a run of shorter stalls', () => {
    const f = fakeWindow();
    const report = vi.fn();
    installLongFrameReporter({ report, win: f.win, thresholdMs: 1000, dragThresholdMs: 250 });
    f.emit([frame({ duration: 400 })]);
    expect(report).not.toHaveBeenCalled();
    const li = document.createElement('li');
    document.body.appendChild(li);
    li.dispatchEvent(new Event('dragstart', { bubbles: true }));
    f.emit([frame({ duration: 249 }), frame({ duration: 400 })]);
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toMatchObject({ duration: 400, drag: { phase: 'dragging' } });
    // The drop's own frame counts too; afterwards the ordinary bar is back.
    f.advance(1000);
    li.dispatchEvent(new Event('drop', { bubbles: true }));
    f.emit([frame({ startTime: f.now() - 100, duration: 400 })]);
    expect(report).toHaveBeenCalledTimes(2);
    f.emit([frame({ startTime: f.now() + 6000, duration: 400 })]);
    expect(report).toHaveBeenCalledTimes(2);
  });

  it('can share a drag tracker installed by the page', () => {
    const f = fakeWindow();
    const report = vi.fn();
    const drag = installDragTracker(f.win);
    installLongFrameReporter({ report, win: f.win, drag });
    document.body.dispatchEvent(new Event('dragstart', { bubbles: true }));
    f.emit([frame()]);
    expect(report.mock.calls[0][0].drag).toMatchObject({ phase: 'dragging' });
    drag.uninstall();
  });

  it('reports "never rendered" as null offsets rather than a bogus negative number', () => {
    const f = fakeWindow();
    const report = vi.fn();
    installLongFrameReporter({ report, win: f.win });
    f.emit([frame({ renderStart: 0, styleAndLayoutStart: 0, firstUIEventTimestamp: 0 })]);
    expect(report.mock.calls[0][0]).toMatchObject({ renderStartOffset: null, styleAndLayoutStartOffset: null, firstUIEventOffset: null });
  });

  it(`keeps at most ${MAX_SCRIPTS_PER_REPORT} scripts, the longest ones`, () => {
    const f = fakeWindow();
    const report = vi.fn();
    installLongFrameReporter({ report, win: f.win });
    const scripts = Array.from({ length: 40 }, (_, i) => ({
      invoker: `s${i}`, invokerType: 'user-callback', sourceURL: '', sourceFunctionName: '', sourceCharPosition: 0,
      duration: i, forcedStyleAndLayoutDuration: 0, pauseDuration: 0,
    }));
    f.emit([frame({ scripts })]);
    const kept = report.mock.calls[0][0].scripts;
    expect(kept).toHaveLength(MAX_SCRIPTS_PER_REPORT);
    expect(kept[0].invoker).toBe('s39');
    expect(kept[MAX_SCRIPTS_PER_REPORT - 1].invoker).toBe(`s${40 - MAX_SCRIPTS_PER_REPORT}`);
  });

  it('caps reports per rolling minute so a wedged page cannot flood the log', () => {
    const f = fakeWindow();
    const report = vi.fn();
    installLongFrameReporter({ report, win: f.win, maxReportsPerMinute: 2 });
    f.emit([frame(), frame(), frame()]);
    expect(report).toHaveBeenCalledTimes(2);
    f.advance(30_000);
    f.emit([frame()]);
    expect(report).toHaveBeenCalledTimes(2);
    f.advance(31_000);
    f.emit([frame()]);
    expect(report).toHaveBeenCalledTimes(3);
  });

  it('attaches the drag in flight, seen through handlers that stop propagation', () => {
    const f = fakeWindow();
    const report = vi.fn();
    installLongFrameReporter({ report, win: f.win });
    const li = document.createElement('li');
    li.className = 'cursor-grab active:cursor-grabbing';
    li.textContent = 'evaluate agent chat capabilities and everything else it can possibly do';
    li.addEventListener('dragstart', (e) => e.stopPropagation());
    document.body.appendChild(li);

    f.advance(500); // dragstart at 10_500
    li.dispatchEvent(new Event('dragstart', { bubbles: true }));
    f.emit([frame({ startTime: 12_000 })]);
    expect(report.mock.calls[0][0].drag).toEqual({
      phase: 'dragging',
      source: 'li.cursor-grab.active:cursor-grabbing "evaluate agent chat capabilities and everything …"',
      sinceStartMs: 1500,
    });
  });

  it('attaches a drop that just landed, and forgets it once the window passes', () => {
    const f = fakeWindow();
    const report = vi.fn();
    installLongFrameReporter({ report, win: f.win, dropWindowMs: 5000 });
    const li = document.createElement('li');
    document.body.appendChild(li);
    li.dispatchEvent(new Event('dragstart', { bubbles: true }));
    f.advance(2000);
    li.dispatchEvent(new Event('drop', { bubbles: true }));
    li.dispatchEvent(new Event('dragend', { bubbles: true }));
    // The drop's own frame began before dragend fired.
    f.emit([frame({ startTime: f.now() - 100 })]);
    expect(report.mock.calls[0][0].drag).toMatchObject({ phase: 'dropped', sinceStartMs: 1900 });
    // A frame 6 s after the drop is not the drop's.
    f.emit([frame({ startTime: f.now() + 6000 })]);
    expect(report.mock.calls[1][0].drag).toBeNull();
  });

  it('uninstalls cleanly', () => {
    const f = fakeWindow();
    const report = vi.fn();
    const uninstall = installLongFrameReporter({ report, win: f.win });
    uninstall();
    expect(f.disconnected()).toBe(true);
    document.body.dispatchEvent(new Event('dragstart', { bubbles: true }));
    f.emit([frame()]);
    // Observer is disconnected in a real browser; here the fake still calls
    // back, so the only assertion is that no drag was recorded after removal.
    expect(report.mock.calls[0]?.[0].drag ?? null).toBeNull();
  });
});

describe('dragContextFor', () => {
  it('returns null for a frame that ended before the drag began', () => {
    expect(dragContextFor({ startedAt: 1000, endedAt: null, source: 'li' }, 0, 500, 5000)).toBeNull();
  });
  it('treats a frame straddling dragstart as part of the drag', () => {
    expect(dragContextFor({ startedAt: 1000, endedAt: null, source: 'li' }, 800, 500, 5000)).toEqual({ phase: 'dragging', source: 'li', sinceStartMs: 0 });
  });
});

describe('describeDragSource', () => {
  it('summarises an element without leaking its whole subtree', () => {
    const el = document.createElement('div');
    el.id = 'row';
    el.className = 'a b c d';
    el.textContent = '  lots   of\n whitespace ';
    expect(describeDragSource(el)).toBe('div#row.a.b "lots of whitespace"');
    expect(describeDragSource(null)).toBe('unknown');
    expect(describeDragSource(document.createTextNode('x'))).toBe('unknown');
  });
});
