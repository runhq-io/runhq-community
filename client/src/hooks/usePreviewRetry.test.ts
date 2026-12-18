// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { usePreviewRetry } from './usePreviewRetry';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as any).server;
});

function makeIframe(): { iframe: HTMLIFrameElement; ref: { current: HTMLIFrameElement } } {
  const iframe = document.createElement('iframe');
  document.body.appendChild(iframe);
  return { iframe, ref: { current: iframe } };
}

function postProxyError(source: Window | null) {
  const event = new MessageEvent('message', {
    data: { type: 'runhq:proxy-error', status: 502, title: 'Bad gateway', detail: 'ECONNREFUSED' },
    source: source as Window,
  });
  window.dispatchEvent(event);
}

describe('usePreviewRetry', () => {
  it('engages probe-first on mount when enabled — no proxy-error needed', async () => {
    vi.useFakeTimers();
    const { ref } = makeIframe();
    const probeReady = vi.fn().mockResolvedValue(false);
    const { result } = renderHook(() =>
      usePreviewRetry({
        iframeRef: ref,
        currentLocalUrl: () => 'http://localhost:3000',
        loadFrame: (f, u) => { f.src = u; },
        enabled: true,
        probeReady,
      }),
    );

    // Engaged synchronously on mount — no message dispatched.
    expect(result.current.status).toBe('starting');
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(probeReady).toHaveBeenCalledWith(3000);
  });

  it('does not engage when disabled', async () => {
    vi.useFakeTimers();
    const { ref } = makeIframe();
    const probeReady = vi.fn().mockResolvedValue(false);
    const { result } = renderHook(() =>
      usePreviewRetry({
        iframeRef: ref,
        currentLocalUrl: () => 'http://localhost:3000',
        loadFrame: (f, u) => { f.src = u; },
        enabled: false,
        probeReady,
      }),
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(result.current.status).toBe('idle');
    expect(probeReady).not.toHaveBeenCalled();
  });

  it('probes on the 2s→5s→15s→30s backoff while not ready, leaving the iframe untouched', async () => {
    vi.useFakeTimers();
    const { iframe, ref } = makeIframe();
    const initialSrc = iframe.src;
    const probeReady = vi.fn().mockResolvedValue(false);
    renderHook(() =>
      usePreviewRetry({
        iframeRef: ref,
        currentLocalUrl: () => 'http://localhost:3000',
        loadFrame: (f, u) => { f.src = `proxied:${u}`; },
        enabled: true,
        probeReady,
      }),
    );

    // Immediate probe on engage.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(probeReady).toHaveBeenCalledTimes(1);
    // +2000 → probe 2
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(probeReady).toHaveBeenCalledTimes(2);
    // +5000 → probe 3
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(probeReady).toHaveBeenCalledTimes(3);
    // +15000 → probe 4
    await act(async () => { await vi.advanceTimersByTimeAsync(15000); });
    expect(probeReady).toHaveBeenCalledTimes(4);
    // +30000 → probe 5 (cap)
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(probeReady).toHaveBeenCalledTimes(5);
    // +30000 → probe 6 (still capped at 30s)
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(probeReady).toHaveBeenCalledTimes(6);

    // Never touched the iframe while not ready.
    expect(iframe.src).toBe(initialSrc);
  });

  it('points the iframe at the app and goes idle once the probe is ready', async () => {
    vi.useFakeTimers();
    const { iframe, ref } = makeIframe();
    const probeReady = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    const { result } = renderHook(() =>
      usePreviewRetry({
        iframeRef: ref,
        currentLocalUrl: () => 'http://localhost:3000',
        loadFrame: (f, u) => { f.src = `proxied:${u}`; },
        enabled: true,
        probeReady,
      }),
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });   // probe 1 → false
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); }); // probe 2 → false
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); }); // probe 3 → true
    expect(iframe.src).toBe('proxied:http://localhost:3000');
    expect(result.current.status).toBe('idle');
    expect(result.current.elapsedSec).toBe(0);

    // No further probing after ready.
    const callsAfterReady = probeReady.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
    expect(probeReady).toHaveBeenCalledTimes(callsAfterReady);
  });

  it('treats a thrown probe as not-ready and keeps looping', async () => {
    vi.useFakeTimers();
    const { iframe, ref } = makeIframe();
    const initialSrc = iframe.src;
    const probeReady = vi.fn().mockRejectedValue(new Error('network'));
    const { result } = renderHook(() =>
      usePreviewRetry({
        iframeRef: ref,
        currentLocalUrl: () => 'http://localhost:3000',
        loadFrame: (f, u) => { f.src = `proxied:${u}`; },
        enabled: true,
        probeReady,
      }),
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(probeReady).toHaveBeenCalledTimes(2);
    expect(result.current.status).toBe('starting');
    expect(iframe.src).toBe(initialSrc);
  });

  it('gives up with reason "timeout" once the 5-minute ceiling is hit', async () => {
    vi.useFakeTimers();
    const { ref } = makeIframe();
    const probeReady = vi.fn().mockResolvedValue(false);
    const { result } = renderHook(() =>
      usePreviewRetry({
        iframeRef: ref,
        currentLocalUrl: () => 'http://localhost:3000',
        loadFrame: (f, u) => { f.src = u; },
        enabled: true,
        probeReady,
      }),
    );

    expect(result.current.status).toBe('starting');
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    expect(result.current.status).toBe('gave-up');
    expect(result.current.giveUpReason).toBe('timeout');
  });

  it('gives up with reason "sessions-exited" when all preview sessions exit', async () => {
    vi.useFakeTimers();
    let closedCb: ((e: { agentId: string; instanceId: string }) => void) | undefined;
    (window as any).server = {
      instance: { onClosed: (cb: typeof closedCb) => { closedCb = cb; return () => undefined; } },
      terminal: { onExit: () => () => undefined },
    };
    const { ref } = makeIframe();
    const sessionsRef = { current: [{ instanceId: 'sess1', commandId: 'cmd1' }] };
    const probeReady = vi.fn().mockResolvedValue(false);
    const { result } = renderHook(() =>
      usePreviewRetry({
        iframeRef: ref,
        currentLocalUrl: () => 'http://localhost:3000',
        loadFrame: (f, u) => { f.src = u; },
        enabled: true,
        channelId: 'ch1',
        terminalSessionsRef: sessionsRef,
        probeReady,
      }),
    );

    expect(result.current.status).toBe('starting');
    await act(async () => { closedCb?.({ agentId: 'ch1', instanceId: 'sess1' }); });
    expect(result.current.status).toBe('gave-up');
    expect(result.current.giveUpReason).toBe('sessions-exited');
  });

  it('retry() from a gave-up state re-engages starting with the clock reset', async () => {
    vi.useFakeTimers();
    const { ref } = makeIframe();
    const probeReady = vi.fn().mockResolvedValue(false);
    const { result } = renderHook(() =>
      usePreviewRetry({
        iframeRef: ref,
        currentLocalUrl: () => 'http://localhost:3000',
        loadFrame: (f, u) => { f.src = u; },
        enabled: true,
        probeReady,
      }),
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(5 * 60_000); });
    expect(result.current.status).toBe('gave-up');
    expect(result.current.giveUpReason).toBe('timeout');

    act(() => { result.current.retry(); });
    expect(result.current.status).toBe('starting');
    expect(result.current.giveUpReason).toBe(null);
    expect(result.current.elapsedSec).toBe(0);
  });

  it('re-engages on a 502 proxy-error after it had gone idle', async () => {
    vi.useFakeTimers();
    const { iframe, ref } = makeIframe();
    // Ready on first probe (→ idle), then the app crashes and stays down.
    const probeReady = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
    const { result } = renderHook(() =>
      usePreviewRetry({
        iframeRef: ref,
        currentLocalUrl: () => 'http://localhost:3000',
        loadFrame: (f, u) => { f.src = u; },
        enabled: true,
        probeReady,
      }),
    );

    // First probe is ready → idle.
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.status).toBe('idle');

    // App later crashes → 502 from the iframe re-engages.
    await act(async () => {
      postProxyError(iframe.contentWindow);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status).toBe('starting');
  });

  it('ignores a 502 proxy-error from a different source window', async () => {
    vi.useFakeTimers();
    const { ref } = makeIframe();
    const other = document.createElement('iframe');
    document.body.appendChild(other);
    const probeReady = vi.fn().mockResolvedValue(true);
    const { result } = renderHook(() =>
      usePreviewRetry({
        iframeRef: ref,
        currentLocalUrl: () => 'http://localhost:3000',
        loadFrame: (f, u) => { f.src = u; },
        enabled: true,
        probeReady,
      }),
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.status).toBe('idle');
    await act(async () => {
      postProxyError(other.contentWindow);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status).toBe('idle');
  });

  it('reset() clears timers and returns to idle', async () => {
    vi.useFakeTimers();
    const { ref } = makeIframe();
    const probeReady = vi.fn().mockResolvedValue(false);
    const { result } = renderHook(() =>
      usePreviewRetry({
        iframeRef: ref,
        currentLocalUrl: () => 'http://localhost:3000',
        loadFrame: (f, u) => { f.src = u; },
        enabled: true,
        probeReady,
      }),
    );

    expect(result.current.status).toBe('starting');
    act(() => { result.current.reset(); });
    expect(result.current.status).toBe('idle');
    expect(result.current.elapsedSec).toBe(0);
    const calls = probeReady.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    // No further probes after reset.
    expect(probeReady).toHaveBeenCalledTimes(calls);
  });
});
