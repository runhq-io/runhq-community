/**
 * mainThreadWatchdog — the page side of the black box for a freeze the
 * long-frame reporter cannot see.
 *
 * A long-animation-frame entry is delivered when the frame ends. A hang the
 * user ends by killing the tab never ends a frame, so it never reaches the
 * log; and a page whose main thread is fine but whose display has stopped
 * (a compositor or GPU stall) has no long frame at all. Both look the same
 * from Discord: "the client froze".
 *
 * So the page heartbeats to a worker thread, and the worker reports when
 * the heartbeats stop (`hangDetector.ts`). The worker's timer and its
 * `fetch` keep running while the main thread is stuck, so the report leaves
 * during the hang — with the drag in flight — and lands whether or not the
 * page ever comes back. Read together with the long-frame log:
 *
 *   hang + long frame   → a JS stall that ended; the long frame names the script
 *   hang, no long frame → a JS stall that never ended (the tab was killed)
 *   no hang, no frame   → the main thread was fine; the freeze is elsewhere
 *
 * Install AFTER the drag tracker: both listen to `dragstart` in the capture
 * phase, and the beat sent from here must see the tracker's record of it.
 */

import { dragContextFor, type DragTracker } from './dragTracker';
import type { DiagnosticTransport } from './hangDetector';
import type { WatchdogInbound } from './mainThreadWatchdog.worker';

/** What the installer needs of a worker — the real one, or a stand-in under test. */
export interface WatchdogWorker {
  postMessage(message: WatchdogInbound): void;
  terminate(): void;
}

export interface MainThreadWatchdogOptions {
  /** Where a report goes right now; null while no workspace is connected. Read at every beat — tokens rotate. */
  transport: () => DiagnosticTransport | null;
  drag: DragTracker;
  /** Heartbeat period. Default 500. */
  heartbeatMs?: number;
  /** Silence this long is a hang. Default 2000 — long enough that no ordinary frame trips it. */
  hangThresholdMs?: number;
  /** How long after a drop a beat still counts as the drop's. Default 5000. */
  dropWindowMs?: number;
  /** The window to observe; the real one by default. A seam for tests. */
  win?: Window & typeof globalThis;
  /** How the worker is made; the real module worker by default. A seam for tests. */
  createWorker?: () => WatchdogWorker;
}

const createModuleWorker = (): WatchdogWorker =>
  new Worker(new URL('./mainThreadWatchdog.worker.ts', import.meta.url), { type: 'module', name: 'runhq-main-thread-watchdog' });

/**
 * Start the watchdog. Returns the uninstaller. A no-op (still returning an
 * uninstaller) where a worker cannot be created.
 */
export function installMainThreadWatchdog(options: MainThreadWatchdogOptions): () => void {
  const win = options.win ?? window;
  const heartbeatMs = options.heartbeatMs ?? 500;
  const hangThresholdMs = options.hangThresholdMs ?? 2000;
  const dropWindowMs = options.dropWindowMs ?? 5000;

  let worker: WatchdogWorker;
  try {
    worker = (options.createWorker ?? createModuleWorker)();
  } catch {
    return () => {};
  }

  // The worker checks several times per threshold so a hang is reported
  // close to the moment it qualifies, not up to a threshold late.
  worker.postMessage({ type: 'configure', hangThresholdMs, checkEveryMs: Math.min(250, Math.max(50, Math.floor(hangThresholdMs / 4))) });

  const beat = () => {
    worker.postMessage({
      type: 'beat',
      beat: {
        at: Date.now(),
        visibility: win.document.visibilityState,
        drag: dragContextFor(options.drag.current(), win.performance.now(), 0, dropWindowMs),
        route: win.location.pathname,
        userAgent: win.navigator.userAgent,
        transport: options.transport(),
      },
    });
  };

  beat();
  const timer = win.setInterval(beat, heartbeatMs);
  // Moments the next beat must not wait for: the drag the hang may belong
  // to, and a visibility change the worker's judgement depends on.
  win.document.addEventListener('dragstart', beat, true);
  win.document.addEventListener('drop', beat, true);
  win.document.addEventListener('dragend', beat, true);
  win.document.addEventListener('visibilitychange', beat);

  return () => {
    win.clearInterval(timer);
    win.document.removeEventListener('dragstart', beat, true);
    win.document.removeEventListener('drop', beat, true);
    win.document.removeEventListener('dragend', beat, true);
    win.document.removeEventListener('visibilitychange', beat);
    worker.terminate();
  };
}
