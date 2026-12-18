/**
 * The watchdog's worker thread: receives heartbeats from the page, runs the
 * detector on its own timer, and posts hang reports itself — a `fetch` from
 * here leaves while the main thread is still stuck. All judgement is in
 * `hangDetector.ts`; this file is only the wiring.
 */

import { createHangDetector, type DiagnosticTransport, type Heartbeat } from './hangDetector';
import type { ClientDiagnosticReport, ClientMainThreadHangReport } from '@runhq/server-protocol';

export type WatchdogInbound =
  | { type: 'configure'; hangThresholdMs: number; checkEveryMs: number }
  | { type: 'beat'; beat: Heartbeat };

const send = (report: ClientMainThreadHangReport, transport: DiagnosticTransport): void => {
  const body: ClientDiagnosticReport = { kind: 'main-thread-hang', report };
  fetch(transport.url, { method: 'POST', headers: transport.headers, body: JSON.stringify(body) })
    .catch(() => { /* diagnostics are best-effort */ });
};

let detector: ReturnType<typeof createHangDetector> | null = null;
let timer: ReturnType<typeof setInterval> | null = null;

self.addEventListener('message', (e: MessageEvent<WatchdogInbound>) => {
  const msg = e.data;
  if (msg.type === 'configure') {
    if (timer !== null) clearInterval(timer);
    detector = createHangDetector({ hangThresholdMs: msg.hangThresholdMs, now: Date.now, send });
    timer = setInterval(() => detector?.check(), msg.checkEveryMs);
    return;
  }
  if (msg.type === 'beat') detector?.beat(msg.beat);
});
