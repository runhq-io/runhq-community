// @vitest-environment jsdom
//
// The page side of the main-thread watchdog: what it tells the worker, and
// when. The worker's judgement is tested in hangDetector.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { installMainThreadWatchdog, type WatchdogWorker } from './mainThreadWatchdog';
import { installDragTracker } from './dragTracker';
import type { WatchdogInbound } from './mainThreadWatchdog.worker';

function fakeWorker() {
  const messages: WatchdogInbound[] = [];
  const worker: WatchdogWorker = {
    postMessage: (m: WatchdogInbound) => { messages.push(m); },
    terminate: vi.fn(),
  };
  const beats = () => messages.filter((m): m is Extract<WatchdogInbound, { type: 'beat' }> => m.type === 'beat').map((m) => m.beat);
  return { worker, messages, beats };
}

const transport = { url: 'https://ws.example/api/logs/client', headers: { Authorization: 'Bearer t' } };

describe('installMainThreadWatchdog', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
  });
  afterEach(() => { vi.useRealTimers(); });

  it('configures the worker, then heartbeats on the interval with the page state and transport', () => {
    const f = fakeWorker();
    const uninstall = installMainThreadWatchdog({
      transport: () => transport,
      drag: installDragTracker(),
      heartbeatMs: 500,
      hangThresholdMs: 2000,
      createWorker: () => f.worker,
    });
    expect(f.messages[0]).toEqual({ type: 'configure', hangThresholdMs: 2000, checkEveryMs: 250 });
    expect(f.beats()).toHaveLength(1); // one on install: the worker must not wait a beat to know the page is alive
    expect(f.beats()[0]).toMatchObject({ at: 1_700_000_000_000, visibility: 'visible', drag: null, transport });
    vi.advanceTimersByTime(1500);
    expect(f.beats()).toHaveLength(4);
    expect(f.beats()[3].at).toBe(1_700_000_001_500);
    uninstall();
  });

  it('beats at once on dragstart and drop, carrying the drag — the hang that matters starts there', () => {
    const f = fakeWorker();
    const uninstall = installMainThreadWatchdog({ transport: () => transport, drag: installDragTracker(), createWorker: () => f.worker });
    const li = document.createElement('li');
    li.className = 'cursor-grab';
    li.textContent = 'evaluate agent chat capabilities';
    li.addEventListener('dragstart', (e) => e.stopPropagation());
    document.body.appendChild(li);
    li.dispatchEvent(new Event('dragstart', { bubbles: true }));
    expect(f.beats().at(-1)?.drag).toEqual({ phase: 'dragging', source: 'li.cursor-grab "evaluate agent chat capabilities"', sinceStartMs: 0 });
    li.dispatchEvent(new Event('drop', { bubbles: true }));
    expect(f.beats().at(-1)?.drag).toMatchObject({ phase: 'dropped' });
    uninstall();
  });

  it('beats at once when visibility changes so a hidden tab is never watched on stale information', () => {
    const f = fakeWorker();
    const uninstall = installMainThreadWatchdog({ transport: () => transport, drag: installDragTracker(), createWorker: () => f.worker });
    const before = f.beats().length;
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(f.beats()).toHaveLength(before + 1);
    expect(f.beats().at(-1)?.visibility).toBe('hidden');
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    uninstall();
  });

  it('sends a null transport while no workspace is connected', () => {
    const f = fakeWorker();
    const uninstall = installMainThreadWatchdog({ transport: () => null, drag: installDragTracker(), createWorker: () => f.worker });
    expect(f.beats()[0].transport).toBeNull();
    uninstall();
  });

  it('is a no-op where a worker cannot be created', () => {
    const uninstall = installMainThreadWatchdog({
      transport: () => transport,
      drag: installDragTracker(),
      createWorker: () => { throw new Error('no workers here'); },
    });
    expect(() => { vi.advanceTimersByTime(5000); uninstall(); }).not.toThrow();
  });

  it('uninstalls: terminates the worker and stops beating', () => {
    const f = fakeWorker();
    const uninstall = installMainThreadWatchdog({ transport: () => transport, drag: installDragTracker(), heartbeatMs: 500, createWorker: () => f.worker });
    uninstall();
    const n = f.beats().length;
    vi.advanceTimersByTime(5000);
    document.body.dispatchEvent(new Event('dragstart', { bubbles: true }));
    expect(f.beats()).toHaveLength(n);
    expect(f.worker.terminate).toHaveBeenCalled();
  });
});
