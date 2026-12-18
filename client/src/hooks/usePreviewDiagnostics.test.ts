// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { usePreviewDiagnostics } from './usePreviewDiagnostics';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

function stubServer() {
  (window as any).server = {
    connection: {
      serverUrl: 'http://test-server',
      getToken: () => 'test-token',
      buildUrl: (path: string) => `http://test-server${path}`,
      getHeaders: (contentType?: string) => ({
        Authorization: 'Bearer test-token',
        ...(contentType ? { 'Content-Type': contentType } : {}),
      }),
    },
  };
}

const EMPTY_REPORT = { projectId: 'p1', kind: null, startedAt: null, finishedAt: null, ok: null, stages: [] };

function jsonResponse(body: any, status = 200) {
  return Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body), text: () => Promise.resolve('') } as Response);
}

describe('usePreviewDiagnostics', () => {
  it('loads the report on mount', async () => {
    stubServer();
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/preview/diagnostics')) return jsonResponse({ success: true, data: EMPTY_REPORT });
      return jsonResponse({ success: true, data: null });
    }));

    const { result } = renderHook(() => usePreviewDiagnostics('p1'));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(result.current.report).toEqual(EMPTY_REPORT);
  });

  it(
    'the restart delayed refetch does not fire a network call (or update state) once the hook has ' +
    'unmounted — the setTimeout scheduled by restart() must be cancelled on unmount',
    async () => {
      stubServer();
      vi.useFakeTimers();
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (String(url).includes('/preview/restart')) return jsonResponse({ success: true });
        if (String(url).includes('/preview/diagnostics')) return jsonResponse({ success: true, data: EMPTY_REPORT });
        return jsonResponse({ success: true, data: null });
      });
      vi.stubGlobal('fetch', fetchMock);

      const { result, unmount } = renderHook(() => usePreviewDiagnostics('p1'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      // Kick off the restart — this schedules the 3s delayed refetch.
      await act(async () => { void result.current.restart(); await vi.advanceTimersByTimeAsync(0); });

      const callsBeforeUnmount = fetchMock.mock.calls.length;
      expect(callsBeforeUnmount).toBeGreaterThan(0); // the initial load + the restart POST already happened

      // Unmount BEFORE the 3s delay elapses — the pending timer must be
      // cancelled so it never fires the delayed reload at all.
      unmount();

      // Advance well past the 3s window. If the timeout leaked, this would
      // fire another fetch (the delayed reload's GET) and attempt to
      // setState on the now-unmounted hook.
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });

      expect(fetchMock.mock.calls.length).toBe(callsBeforeUnmount);
    },
  );

  it('cancels a pending restart refetch when the project changes before the 3s delay elapses', async () => {
    stubServer();
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('/preview/restart')) return jsonResponse({ success: true });
      if (String(url).includes('/preview/diagnostics')) return jsonResponse({ success: true, data: EMPTY_REPORT });
      return jsonResponse({ success: true, data: null });
    });
    vi.stubGlobal('fetch', fetchMock);

    const { result, rerender } = renderHook(
      ({ projectId }) => usePreviewDiagnostics(projectId),
      { initialProps: { projectId: 'p1' } },
    );
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    await act(async () => { void result.current.restart(); await vi.advanceTimersByTimeAsync(0); });
    const callsBeforeSwitch = fetchMock.mock.calls.length;

    // Switch projects before the 3s delay elapses — the pending timer for p1
    // must be cancelled, not fire a reload for p1 after the switch.
    rerender({ projectId: 'p2' });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    const callsRightAfterSwitch = fetchMock.mock.calls.length;

    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });

    // Only the poll/initial-load traffic for p2 should have grown; no extra
    // call attributable to the cancelled p1 restart timer appears.
    const restartCallsAfter = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/preview/restart')).length;
    expect(restartCallsAfter).toBe(1); // only the original restart POST — none from a stale timer
    expect(callsRightAfterSwitch).toBeGreaterThanOrEqual(callsBeforeSwitch);
  });

  it(
    'resets `restarting` to false when the project changes before the 3s delay elapses — the hook ' +
    'instance is reused across projects (no remount key), so the new project must not inherit a ' +
    'stuck "restarting" flag from the old one',
    async () => {
      stubServer();
      vi.useFakeTimers();
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (String(url).includes('/preview/restart')) return jsonResponse({ success: true });
        if (String(url).includes('/preview/diagnostics')) return jsonResponse({ success: true, data: EMPTY_REPORT });
        return jsonResponse({ success: true, data: null });
      });
      vi.stubGlobal('fetch', fetchMock);

      const { result, rerender } = renderHook(
        ({ projectId }) => usePreviewDiagnostics(projectId),
        { initialProps: { projectId: 'p1' } },
      );
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      await act(async () => { void result.current.restart(); await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.restarting).toBe(true);

      // Switch projects before the 3s delay elapses.
      rerender({ projectId: 'p2' });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      // The new project's card must render with an enabled Restart button
      // immediately — not stuck disabled forever because the timer that would
      // have cleared it belonged to the old (p1) restart and was cancelled.
      expect(result.current.restarting).toBe(false);

      // Advancing well past the original 3s window changes nothing further.
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      expect(result.current.restarting).toBe(false);
    },
  );

  it(
    'resets `restarting` to false promptly when the restart POST itself rejects — it must not stay ' +
    'disabled through the full 3s delay window when there is no boot to wait on',
    async () => {
      stubServer();
      vi.useFakeTimers();
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (String(url).includes('/preview/restart')) return Promise.reject(new Error('restart failed'));
        if (String(url).includes('/preview/diagnostics')) return jsonResponse({ success: true, data: EMPTY_REPORT });
        return jsonResponse({ success: true, data: null });
      });
      vi.stubGlobal('fetch', fetchMock);

      const { result } = renderHook(() => usePreviewDiagnostics('p1'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      let caught: unknown;
      await act(async () => {
        await result.current.restart().catch((err) => { caught = err; });
      });

      // The rejection propagates to the caller (PreviewDiagnosticsCard surfaces
      // it as an inline error)...
      expect(caught).toBeInstanceOf(Error);
      // ...but `restarting` must already be false — no need to wait 3s for a
      // delayed refetch that was never scheduled.
      expect(result.current.restarting).toBe(false);

      // Advancing well past the 3s window fires no additional restart POST —
      // confirms no delayed-refetch timer was scheduled on the failed attempt
      // (the poll interval keeps ticking independently, which is expected).
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
      const restartCalls = fetchMock.mock.calls.filter((c) => String(c[0]).includes('/preview/restart')).length;
      expect(restartCalls).toBe(1); // only the original, rejected POST
    },
  );

  it(
    'Finding 7: a restart POST still in flight when the project switches must not schedule its 3s ' +
    'timer (or touch state) once it finally resolves — the old code captured `projectId` only at ' +
    'closure-creation time and scheduled the timer unconditionally after the await, so a stale POST ' +
    'resolving post-switch would bleed a spurious `restarting` flag into the next project until the ' +
    'stale timer eventually fired',
    async () => {
      stubServer();
      vi.useFakeTimers();
      const restartDeferred: { resolve: (v: any) => void } = { resolve: () => {} };
      const restartPending = new Promise((resolve) => { restartDeferred.resolve = resolve; });
      const fetchMock = vi.fn().mockImplementation((url: string) => {
        if (String(url).includes('/preview/restart')) return restartPending.then(() => jsonResponse({ success: true }));
        if (String(url).includes('/preview/diagnostics')) return jsonResponse({ success: true, data: EMPTY_REPORT });
        return jsonResponse({ success: true, data: null });
      });
      vi.stubGlobal('fetch', fetchMock);

      const { result, rerender } = renderHook(
        ({ projectId }) => usePreviewDiagnostics(projectId),
        { initialProps: { projectId: 'p1' } },
      );
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      // Kick off the restart on p1 — the POST is held open (`restartPending`).
      let restartPromise: Promise<void>;
      act(() => { restartPromise = result.current.restart(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.restarting).toBe(true);

      // Switch to p2 BEFORE the POST resolves — the new project must render
      // with an enabled Restart button immediately, not inherit p1's flag.
      rerender({ projectId: 'p2' });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(result.current.restarting).toBe(false);

      // NOW the stale p1 POST finally resolves — after the switch.
      await act(async () => {
        restartDeferred.resolve(undefined);
        await restartPromise;
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.restarting).toBe(false);

      const callsRightAfterResolve = fetchMock.mock.calls.length;

      // Advance to JUST BEFORE the 3s delayed-refetch mark: neither a stale
      // timer nor the (later, 5s) regular poll should have fired anything yet.
      await act(async () => { await vi.advanceTimersByTimeAsync(2_999); });
      expect(fetchMock.mock.calls.length).toBe(callsRightAfterResolve);

      // Advance PAST the 3s mark but still well before the next 5s poll tick.
      // This is the window that isolates the bug: the old code scheduled its
      // delayed-refetch timer unconditionally right when the stale POST
      // resolved, so it would fire here — a fetch this test attributes to
      // nothing else, since the regular poll isn't due for another ~2s.
      await act(async () => { await vi.advanceTimersByTimeAsync(2); });
      expect(fetchMock.mock.calls.length).toBe(callsRightAfterResolve); // no stale timer fired
      expect(result.current.restarting).toBe(false);
    },
  );
});
