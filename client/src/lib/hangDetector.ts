/**
 * hangDetector — the judgement behind the main-thread watchdog, kept free of
 * worker globals so it can be driven by hand.
 *
 * The main thread sends a heartbeat every few hundred ms; this runs on a
 * worker thread and watches the gaps. A silence past the threshold from a
 * visible page is a hang, reported at once — the point of watching from
 * another thread is that the report leaves while the page is still stuck,
 * so it lands even when the user then kills the tab. The next heartbeat
 * closes the episode with a `recovered` report carrying the whole gap.
 *
 * Two silences are not hangs and are told apart here:
 *  - a hidden tab: browsers throttle its timers to once a second, then once
 *    a minute. Heartbeats carry the page's visibility; a hidden page is not
 *    watched until it says it is visible again.
 *  - a suspended process (laptop asleep, tab frozen by the browser): the
 *    watchdog's own timer skips the same stretch. A late `check` rebases the
 *    "last alive" mark to the wake-up instead of reading the sleep as a hang.
 */

import type { ClientLongFrameDragContext, ClientMainThreadHangReport } from '@runhq/server-protocol';

/** Where a report goes: the connected workspace's diagnostics route and the bearer headers for it. */
export interface DiagnosticTransport {
  url: string;
  headers: Record<string, string>;
}

/** One heartbeat from the main thread. */
export interface Heartbeat {
  /** Epoch ms (`Date.now()`) — the same clock the worker reads. */
  at: number;
  /** `document.visibilityState` when the beat was sent. */
  visibility: string;
  /** The pointer drag in flight, or just landed, when the beat was sent. */
  drag: ClientLongFrameDragContext | null;
  route: string;
  userAgent: string;
  /** null while no workspace is connected — a hang then has nowhere to go. */
  transport: DiagnosticTransport | null;
}

export interface HangDetectorOptions {
  /** Silence from a visible page this long is a hang. */
  hangThresholdMs: number;
  /** Hang reports per rolling minute before the rest are dropped. Default 6. */
  maxReportsPerMinute?: number;
  /** Epoch ms, the heartbeat's clock. */
  now: () => number;
  send: (report: ClientMainThreadHangReport, transport: DiagnosticTransport) => void;
}

export interface HangDetector {
  beat(beat: Heartbeat): void;
  /** Called on the watchdog's own timer, every fraction of the threshold. */
  check(): void;
}

export function createHangDetector(options: HangDetectorOptions): HangDetector {
  const { hangThresholdMs, now, send } = options;
  const maxPerMinute = options.maxReportsPerMinute ?? 6;

  let last: Heartbeat | null = null;
  /** The hang in progress: `reported` says whether its `hung` report went out (cap, transport). */
  let hang: { reported: boolean } | null = null;
  let lastCheckAt = now();

  const sent: number[] = [];
  const underCap = (t: number): boolean => {
    while (sent.length && t - sent[0] > 60_000) sent.shift();
    if (sent.length >= maxPerMinute) return false;
    sent.push(t);
    return true;
  };

  const reportFor = (phase: ClientMainThreadHangReport['phase'], b: Heartbeat, unresponsiveMs: number): ClientMainThreadHangReport => ({
    phase,
    unresponsiveMs: Math.round(unresponsiveMs),
    drag: b.drag,
    route: b.route,
    userAgent: b.userAgent,
    lastAliveAt: b.at,
  });

  return {
    beat(b) {
      if (last && hang?.reported && b.transport) {
        send(reportFor('recovered', last, b.at - last.at), b.transport);
      }
      hang = null;
      last = b;
    },
    check() {
      const t = now();
      const sinceCheck = t - lastCheckAt;
      lastCheckAt = t;
      if (!last) return;
      if (sinceCheck >= hangThresholdMs) {
        // This thread skipped the same stretch: the process was suspended,
        // not the main thread alone. Count any silence from now.
        last = { ...last, at: t };
        return;
      }
      if (hang || last.visibility !== 'visible') return;
      const silence = t - last.at;
      if (silence < hangThresholdMs) return;
      const reported = !!last.transport && underCap(t);
      hang = { reported };
      if (reported) send(reportFor('hung', last, silence), last.transport!);
    },
  };
}
