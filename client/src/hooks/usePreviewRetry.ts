import { useCallback, useEffect, useRef, useState } from 'react';
import { parsePreviewPort } from '../utils/previewUrl';

export type PreviewRetryStatus = 'idle' | 'starting' | 'gave-up';

/** Why the hook gave up — drives which copy/action the overlay shows. */
export type PreviewGaveUpReason = 'sessions-exited' | 'timeout';

export interface UsePreviewRetryArgs {
  iframeRef: React.RefObject<HTMLIFrameElement>;
  currentLocalUrl: () => string | null;
  /** Load `localUrl`'s preview into the frame (signed in for this browser: `loadPreviewFrame`). */
  loadFrame: (frame: HTMLIFrameElement, localUrl: string) => void;
  channelId?: string;
  enabled: boolean;
  terminalSessionsRef?: React.RefObject<Array<{ instanceId: string; commandId?: string }>>;
  /**
   * Real readiness probe — resolves `true` once the dev server's port is
   * accepting connections. Backed by the workspace server's
   * `/__preview/health?port=N` TCP probe (see serverApi.previewHealth).
   * When omitted the hook can never observe readiness and will run out the
   * 5-minute ceiling (used only by tests that don't exercise the probe).
   */
  probeReady?: (port: number) => Promise<boolean>;
}

export interface UsePreviewRetryResult {
  status: PreviewRetryStatus;
  giveUpReason: PreviewGaveUpReason | null;
  elapsedSec: number;
  retry: () => void;
  reset: () => void;
}

/**
 * Probe backoff schedule. We probe immediately on engage, then space
 * subsequent probes out so a slow cold build doesn't hammer the health
 * endpoint. Reset to the first step on any successful nav or manual retry.
 */
const BACKOFF_MS = [2000, 5000, 15000, 30000];
/** Hard ceiling — give up (with a "keep waiting" escape hatch) after this. */
const MAX_WAIT_MS = 5 * 60_000;

export function usePreviewRetry(args: UsePreviewRetryArgs): UsePreviewRetryResult {
  const { iframeRef, currentLocalUrl, loadFrame, enabled, probeReady } = args;

  const [status, setStatus] = useState<PreviewRetryStatus>('idle');
  const [giveUpReason, setGiveUpReason] = useState<PreviewGaveUpReason | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);

  // Live mirrors of render-scoped inputs so the self-rescheduling loop can be
  // a single stable callback (no inter-callback dependency cycle).
  const currentLocalUrlRef = useRef(currentLocalUrl);
  const loadFrameRef = useRef(loadFrame);
  const probeReadyRef = useRef(probeReady);
  useEffect(() => {
    currentLocalUrlRef.current = currentLocalUrl;
    loadFrameRef.current = loadFrame;
    probeReadyRef.current = probeReady;
  }, [currentLocalUrl, loadFrame, probeReady]);

  const backoffStepRef = useRef(0);
  const probeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tickTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const probeInFlightRef = useRef(false);
  // Generation counter — bumping it invalidates the in-flight loop so a
  // stale resolve or pending timer can't act after reset/disable/finish.
  const genRef = useRef(0);

  const clearTimers = useCallback(() => {
    if (probeTimerRef.current) {
      clearTimeout(probeTimerRef.current);
      probeTimerRef.current = null;
    }
    if (tickTimerRef.current) {
      clearInterval(tickTimerRef.current);
      tickTimerRef.current = null;
    }
  }, []);

  const reset = useCallback(() => {
    genRef.current += 1;
    clearTimers();
    backoffStepRef.current = 0;
    setStatus('idle');
    setGiveUpReason(null);
    setElapsedSec(0);
  }, [clearTimers]);

  const giveUp = useCallback((reason: PreviewGaveUpReason) => {
    genRef.current += 1;
    clearTimers();
    setGiveUpReason(reason);
    setStatus('gave-up');
  }, [clearTimers]);

  // Single self-rescheduling probe loop. Stable identity (refs for inputs,
  // generation guard for cancellation) so timers/effects don't churn.
  const runProbeLoop = useCallback(async () => {
    const gen = genRef.current;
    if (probeInFlightRef.current) return;

    const scheduleNext = () => {
      if (gen !== genRef.current || probeTimerRef.current) return;
      const step = Math.min(backoffStepRef.current, BACKOFF_MS.length - 1);
      const delay = BACKOFF_MS[step];
      backoffStepRef.current = step + 1;
      probeTimerRef.current = setTimeout(() => {
        probeTimerRef.current = null;
        void runProbeLoop();
      }, delay);
    };

    const rawUrl = currentLocalUrlRef.current();
    const port = rawUrl ? parsePreviewPort(rawUrl)?.port ?? null : null;
    const probe = probeReadyRef.current;
    if (!probe) {
      // Legacy path (e.g. generic URL preview with no health endpoint):
      // we cannot observe readiness, so fall back to the old behaviour —
      // blindly reload the iframe and hope it has come up.
      const url = currentLocalUrlRef.current();
      const iframe = iframeRef.current;
      if (url && iframe) loadFrameRef.current(iframe, url);
      scheduleNext();
      return;
    }
    if (port == null) {
      scheduleNext();
      return;
    }

    probeInFlightRef.current = true;
    let ready = false;
    try {
      ready = await probe(port);
    } catch {
      ready = false;
    } finally {
      probeInFlightRef.current = false;
    }
    if (gen !== genRef.current) return; // invalidated mid-probe

    if (ready) {
      const url = currentLocalUrlRef.current();
      const iframe = iframeRef.current;
      if (url && iframe) loadFrameRef.current(iframe, url);
      genRef.current += 1;
      clearTimers();
      backoffStepRef.current = 0;
      setGiveUpReason(null);
      setStatus('idle');
      setElapsedSec(0);
      return;
    }
    scheduleNext();
  }, [iframeRef, clearTimers]);

  const startTickerIfNeeded = useCallback(() => {
    if (tickTimerRef.current) return;
    tickTimerRef.current = setInterval(() => {
      setElapsedSec((s) => {
        const next = s + 1;
        if (next * 1000 >= MAX_WAIT_MS) {
          queueMicrotask(() => giveUp('timeout'));
        }
        return next;
      });
    }, 1000);
  }, [giveUp]);

  // Engage the readiness loop: overlay + immediate probe + elapsed ticker.
  const engage = useCallback(() => {
    genRef.current += 1;
    clearTimers();
    backoffStepRef.current = 0;
    probeInFlightRef.current = false;
    setGiveUpReason(null);
    setElapsedSec(0);
    setStatus('starting');
    startTickerIfNeeded();
    void runProbeLoop();
  }, [clearTimers, startTickerIfNeeded, runProbeLoop]);

  const retry = useCallback(() => {
    engage();
  }, [engage]);

  // Probe-first on mount: as soon as the pane is enabled, show the overlay
  // and probe until ready BEFORE trusting the iframe. In production the
  // first failure is a gateway 302 (no proxy-error postMessage ever
  // arrives), so engagement cannot depend on that message.
  //
  // Only when a readiness probe is available. Without one (generic URL
  // preview) we keep the legacy behaviour: stay idle and engage reactively
  // on a 502, so a perfectly healthy preview is never overlay-blocked.
  // Keyed off probe *presence*, not identity — an unstable probeReady
  // (consumer forgot useCallback) must not re-engage on every render.
  const hasProbe = !!probeReady;
  useEffect(() => {
    if (!enabled || !hasProbe) return;
    engage();
    return () => {
      genRef.current += 1;
      clearTimers();
    };
  }, [enabled, hasProbe, engage, clearTimers]);

  // Reactive engage trigger: a 502 proxy-error. For the probe-first path
  // this only matters after the app had come up and then crashed (status
  // back to idle). For the legacy no-probe path it is the sole trigger.
  useEffect(() => {
    if (!enabled) return;
    const onMessage = (e: MessageEvent) => {
      if (!e.data || e.data.type !== 'runhq:proxy-error' || e.data.status !== 502) return;
      if (e.source !== iframeRef.current?.contentWindow) return;
      setStatus((prev) => {
        if (prev === 'idle') {
          queueMicrotask(() => engage());
        }
        return prev;
      });
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [enabled, iframeRef, engage]);

  // Give up the moment every preview-tagged terminal session has exited —
  // the dev process is gone, so no amount of waiting will help.
  useEffect(() => {
    if (!enabled) return;
    const sessionsRef = args.terminalSessionsRef;
    const channelId = args.channelId;
    if (!sessionsRef) return;

    const exited = new Set<string>();
    const isPreviewSession = (instanceId: string): boolean =>
      (sessionsRef.current ?? []).some(
        (s) => s.instanceId === instanceId && s.commandId !== undefined,
      );
    const checkAllExited = () => {
      const current = (sessionsRef.current ?? []).filter((s) => s.commandId !== undefined);
      if (current.length === 0) return;
      for (const s of current) {
        if (!exited.has(s.instanceId)) return;
      }
      giveUp('sessions-exited');
    };

    const srv = (window as any).server;
    const unsubClosed = srv?.instance?.onClosed?.((data: { agentId: string; instanceId: string }) => {
      if (channelId && data.agentId !== channelId) return;
      if (isPreviewSession(data.instanceId)) {
        exited.add(data.instanceId);
        checkAllExited();
      }
    });
    const unsubExit = srv?.terminal?.onExit?.((data: { sessionId: string; code: number }) => {
      if (isPreviewSession(data.sessionId)) {
        exited.add(data.sessionId);
        checkAllExited();
      }
    });

    return () => {
      unsubClosed?.();
      unsubExit?.();
    };
  }, [enabled, args.channelId, args.terminalSessionsRef, giveUp]);

  // Clean up timers on unmount / disable.
  useEffect(() => {
    if (!enabled) {
      genRef.current += 1;
      clearTimers();
      setStatus('idle');
      setGiveUpReason(null);
      setElapsedSec(0);
    }
    return () => clearTimers();
  }, [enabled, clearTimers]);

  return { status, giveUpReason, elapsedSec, retry, reset };
}
