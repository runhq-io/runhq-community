/**
 * Tests for the auto-heal state machine.
 *
 * Covers the reviewer-flagged correctness properties:
 *   - healing exits on terminal attempt status (succeeded / failed)
 *   - healing exits on absolute watchdog timeout if polling silently fails
 *   - flapping / missing / forbidden responses route to the correct UI state
 *   - no_op returns to idle (BE confirmed workspace was actually healthy)
 *   - 60s auto-fire reaches reportUnreachable; 15s intermediate state triggers
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useAutoHealStore } from './autoHealStore';
import { useConnectionStore } from './connectionStore';

type CloudApi = {
  reportUnreachable?: (id: string) => Promise<any>;
  getHealAttemptStatus?: (sid: string, aid: string) => Promise<any>;
};

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace NodeJS {
    interface Global {
      window: { server: { cloud: CloudApi } };
    }
  }
}

function installCloudApi(api: CloudApi) {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.server = { cloud: api };
}

describe('autoHealStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useAutoHealStore.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    useConnectionStore.setState({ connected: false } as any);
    delete (globalThis as any).window;
  });

  it('handleDisconnect arms taking_longer at 15s', () => {
    useAutoHealStore.getState().handleDisconnect('svr1');
    expect(useAutoHealStore.getState().state).toBe('idle');
    vi.advanceTimersByTime(15_001);
    expect(useAutoHealStore.getState().state).toBe('taking_longer');
  });

  it('auto-fires reportUnreachable at 60s', async () => {
    const reportUnreachable = vi.fn().mockResolvedValue({
      httpStatus: 202, action: 'restart', attemptId: 'att-1',
    });
    installCloudApi({
      reportUnreachable,
      getHealAttemptStatus: vi.fn().mockResolvedValue({ httpStatus: 200, status: 'in_progress' }),
    });

    useAutoHealStore.getState().handleDisconnect('svr1');
    // Crossing 60s triggers the auto-fire timer. The timer callback awaits
    // the reportUnreachable promise, so we need to let microtasks drain
    // before checking state. Advancing 1ms more is enough.
    await vi.advanceTimersByTimeAsync(60_100);
    expect(reportUnreachable).toHaveBeenCalledWith('svr1');
    expect(useAutoHealStore.getState().state).toBe('healing');
    expect(useAutoHealStore.getState().attemptId).toBe('att-1');
    expect(useAutoHealStore.getState().action).toBe('restart');
  });

  it('no_op response returns to idle when the socket is back (BE saw workspace as healthy)', async () => {
    installCloudApi({
      reportUnreachable: vi.fn().mockResolvedValue({ httpStatus: 200, action: 'no_op' }),
    });
    useConnectionStore.setState({ connected: true } as any);
    await useAutoHealStore.getState().triggerReport('svr1');
    expect(useAutoHealStore.getState().state).toBe('idle');
  });

  describe("the problem is the viewer's own network, not the workspace", () => {
    it('a disconnect while the browser is offline says offline at once — never "taking longer", never a workspace check', async () => {
      const reportUnreachable = vi.fn();
      installCloudApi({ reportUnreachable });
      vi.stubGlobal('navigator', { onLine: false });

      useAutoHealStore.getState().handleDisconnect('svr1');
      expect(useAutoHealStore.getState().state).toBe('offline');

      await vi.advanceTimersByTimeAsync(120_000);
      expect(useAutoHealStore.getState().state).toBe('offline');
      expect(reportUnreachable).not.toHaveBeenCalled();
    });

    it('going offline mid-outage replaces "taking longer"; coming back re-arms the normal timeline', async () => {
      const reportUnreachable = vi.fn().mockResolvedValue({ httpStatus: 200, action: 'no_op' });
      installCloudApi({ reportUnreachable });

      useAutoHealStore.getState().handleDisconnect('svr1');
      vi.advanceTimersByTime(15_001);
      expect(useAutoHealStore.getState().state).toBe('taking_longer');

      vi.stubGlobal('navigator', { onLine: false });
      useAutoHealStore.getState().handleNetworkChange();
      expect(useAutoHealStore.getState().state).toBe('offline');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(reportUnreachable).not.toHaveBeenCalled();

      vi.stubGlobal('navigator', { onLine: true });
      useAutoHealStore.getState().handleNetworkChange();
      expect(useAutoHealStore.getState().state).toBe('idle');
      vi.advanceTimersByTime(15_001);
      expect(useAutoHealStore.getState().state).toBe('taking_longer');
    });

    it('network events while connected change nothing', () => {
      useConnectionStore.setState({ connected: true } as any);
      vi.stubGlobal('navigator', { onLine: false });
      useAutoHealStore.getState().handleNetworkChange();
      expect(useAutoHealStore.getState().state).toBe('idle');
    });

    it('a report that cannot reach RunHQ at all is NOT "unable to restart" — it says RunHQ is unreachable, and re-checks', async () => {
      const reportUnreachable = vi.fn().mockResolvedValue({ httpStatus: 0, action: 'unreachable' });
      installCloudApi({ reportUnreachable });

      await useAutoHealStore.getState().triggerReport('svr1');
      expect(useAutoHealStore.getState().state).toBe('cloud_unreachable');

      reportUnreachable.mockResolvedValue({ httpStatus: 202, action: 'restart', attemptId: 'att-9' });
      await vi.advanceTimersByTimeAsync(60_100);
      expect(reportUnreachable).toHaveBeenCalledTimes(2);
      expect(useAutoHealStore.getState().state).toBe('healing');
    });

    it('an unreachable report while the browser is offline says offline', async () => {
      installCloudApi({ reportUnreachable: vi.fn().mockImplementation(async () => {
        vi.stubGlobal('navigator', { onLine: false });
        return { httpStatus: 0, action: 'unreachable' };
      }) });
      await useAutoHealStore.getState().triggerReport('svr1');
      expect(useAutoHealStore.getState().state).toBe('offline');
    });

    it('no_op while still disconnected = the workspace is up but this connection to it is not; stays visible and re-checks quietly', async () => {
      const reportUnreachable = vi.fn().mockResolvedValue({ httpStatus: 200, action: 'no_op' });
      installCloudApi({ reportUnreachable });

      await useAutoHealStore.getState().triggerReport('svr1');
      expect(useAutoHealStore.getState().state).toBe('connection_unstable');

      // The background re-check does not flash a "checking" banner.
      const seen: string[] = [];
      const unsub = useAutoHealStore.subscribe((s) => { seen.push(s.state); });
      await vi.advanceTimersByTimeAsync(60_100);
      unsub();
      expect(reportUnreachable).toHaveBeenCalledTimes(2);
      expect(seen.every((s) => s === 'connection_unstable')).toBe(true);

      useAutoHealStore.getState().handleReconnect();
      expect(useAutoHealStore.getState().state).toBe('idle');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(reportUnreachable).toHaveBeenCalledTimes(2);
    });

    it('asking BE is "checking", not "restarting", until BE commits to an action', async () => {
      let resolve!: (v: unknown) => void;
      installCloudApi({ reportUnreachable: vi.fn().mockReturnValue(new Promise((r) => { resolve = r; })) });
      const pending = useAutoHealStore.getState().triggerReport('svr1');
      expect(useAutoHealStore.getState().state).toBe('checking');
      resolve({ httpStatus: 202, action: 'wake', attemptId: 'att-1' });
      await pending;
      expect(useAutoHealStore.getState().state).toBe('healing');
      expect(useAutoHealStore.getState().action).toBe('wake');
    });
  });

  it('flapping response routes to flapping state', async () => {
    installCloudApi({
      reportUnreachable: vi.fn().mockResolvedValue({ httpStatus: 409, action: 'flapping' }),
    });
    await useAutoHealStore.getState().triggerReport('svr1');
    expect(useAutoHealStore.getState().state).toBe('flapping');
  });

  it('missing response routes to workspace_missing state', async () => {
    installCloudApi({
      reportUnreachable: vi.fn().mockResolvedValue({ httpStatus: 410, action: 'missing' }),
    });
    await useAutoHealStore.getState().triggerReport('svr1');
    expect(useAutoHealStore.getState().state).toBe('workspace_missing');
  });

  it('credit_suspended response routes to credit_suspended — NOT heal_failed — and carries graceEndedAt', async () => {
    // BE refused to wake/restart because the owner is past the credit grace
    // period. Funnelling this into heal_failed showed "Unable to restart" with
    // a Retry that can never work; the UI needs the reason to say "fund it".
    installCloudApi({
      reportUnreachable: vi.fn().mockResolvedValue({
        httpStatus: 402, action: 'credit_suspended', graceEndedAt: '2026-09-08T10:00:00.000Z',
      }),
    });
    await useAutoHealStore.getState().triggerReport('svr1');
    expect(useAutoHealStore.getState().state).toBe('credit_suspended');
    expect(useAutoHealStore.getState().graceEndedAt).toBe('2026-09-08T10:00:00.000Z');
    expect(useAutoHealStore.getState().attemptId).toBeNull();
  });

  it('credit_suspended is terminal for the disconnect timers (no 60s auto-fire hammering a refusing BE) and clears on reconnect', async () => {
    const reportUnreachable = vi.fn().mockResolvedValue({
      httpStatus: 402, action: 'credit_suspended', graceEndedAt: '2026-09-08T10:00:00.000Z',
    });
    installCloudApi({ reportUnreachable });
    await useAutoHealStore.getState().triggerReport('svr1');

    useAutoHealStore.getState().handleDisconnect('svr1');
    await vi.advanceTimersByTimeAsync(60_100);
    expect(reportUnreachable).toHaveBeenCalledTimes(1);
    expect(useAutoHealStore.getState().state).toBe('credit_suspended');

    useAutoHealStore.getState().handleReconnect();
    expect(useAutoHealStore.getState().state).toBe('idle');
    expect(useAutoHealStore.getState().graceEndedAt).toBeNull();
  });

  it('machine_offline (a BYOD host that stopped heartbeating) routes to machine_offline — nothing to restart, the user starts it', async () => {
    installCloudApi({
      reportUnreachable: vi.fn().mockResolvedValue({ httpStatus: 200, action: 'machine_offline', heartbeatFresh: false }),
    });
    await useAutoHealStore.getState().triggerReport('svr1');
    expect(useAutoHealStore.getState().state).toBe('machine_offline');
    expect(useAutoHealStore.getState().attemptId).toBeNull();
  });

  it('machine_offline does not re-ask the BE every minute, and clears the moment the machine is back', async () => {
    const reportUnreachable = vi.fn().mockResolvedValue({ httpStatus: 200, action: 'machine_offline' });
    installCloudApi({ reportUnreachable });
    await useAutoHealStore.getState().triggerReport('svr1');

    useAutoHealStore.getState().handleDisconnect('svr1');
    await vi.advanceTimersByTimeAsync(60_100);
    expect(reportUnreachable).toHaveBeenCalledTimes(1);
    expect(useAutoHealStore.getState().state).toBe('machine_offline');

    useAutoHealStore.getState().handleReconnect();
    expect(useAutoHealStore.getState().state).toBe('idle');
  });

  it('forbidden response routes to heal_failed (no raw restart for non-members)', async () => {
    installCloudApi({
      reportUnreachable: vi.fn().mockResolvedValue({ httpStatus: 403, action: 'forbidden' }),
    });
    await useAutoHealStore.getState().triggerReport('svr1');
    expect(useAutoHealStore.getState().state).toBe('heal_failed');
  });

  it('polling: transitions healing → idle when BE marks attempt succeeded', async () => {
    let callCount = 0;
    installCloudApi({
      reportUnreachable: vi.fn().mockResolvedValue({
        httpStatus: 202, action: 'restart', attemptId: 'att-2',
      }),
      getHealAttemptStatus: vi.fn().mockImplementation(() => {
        callCount++;
        return Promise.resolve({ httpStatus: 200, status: callCount > 1 ? 'succeeded' : 'in_progress' });
      }),
    });

    await useAutoHealStore.getState().triggerReport('svr1');
    expect(useAutoHealStore.getState().state).toBe('healing');

    // First poll tick — still in_progress
    await vi.advanceTimersByTimeAsync(3_100);
    expect(useAutoHealStore.getState().state).toBe('healing');

    // Second poll tick — succeeded → transition to idle
    await vi.advanceTimersByTimeAsync(3_100);
    expect(useAutoHealStore.getState().state).toBe('idle');
  });

  it('polling: transitions healing → heal_failed when BE marks attempt failed', async () => {
    installCloudApi({
      reportUnreachable: vi.fn().mockResolvedValue({
        httpStatus: 202, action: 'restart', attemptId: 'att-3',
      }),
      getHealAttemptStatus: vi.fn().mockResolvedValue({ httpStatus: 200, status: 'failed' }),
    });

    await useAutoHealStore.getState().triggerReport('svr1');
    expect(useAutoHealStore.getState().state).toBe('healing');

    await vi.advanceTimersByTimeAsync(3_100);
    expect(useAutoHealStore.getState().state).toBe('heal_failed');
  });

  it('absolute watchdog fires heal_failed if polling silently stays in_progress', async () => {
    installCloudApi({
      reportUnreachable: vi.fn().mockResolvedValue({
        httpStatus: 202, action: 'restart', attemptId: 'att-4',
      }),
      // Poll always returns in_progress — simulates a server that never completes the row.
      getHealAttemptStatus: vi.fn().mockResolvedValue({ httpStatus: 200, status: 'in_progress' }),
    });

    await useAutoHealStore.getState().triggerReport('svr1');
    expect(useAutoHealStore.getState().state).toBe('healing');

    // Fast-forward past the 150s watchdog.
    await vi.advanceTimersByTimeAsync(151_000);
    expect(useAutoHealStore.getState().state).toBe('heal_failed');
  });

  it('reconnect cancels all pending timers + resets state', async () => {
    installCloudApi({
      reportUnreachable: vi.fn().mockResolvedValue({
        httpStatus: 202, action: 'restart', attemptId: 'att-5',
      }),
      getHealAttemptStatus: vi.fn().mockResolvedValue({ httpStatus: 200, status: 'in_progress' }),
    });

    useAutoHealStore.getState().handleDisconnect('svr1');
    vi.advanceTimersByTime(15_001);
    expect(useAutoHealStore.getState().state).toBe('taking_longer');

    useAutoHealStore.getState().handleReconnect();
    expect(useAutoHealStore.getState().state).toBe('idle');
    expect(useAutoHealStore.getState().attemptId).toBeNull();

    // Advance past when auto-trigger would have fired — must not fire.
    const reportMock = (globalThis as any).window.server.cloud.reportUnreachable;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reportMock).not.toHaveBeenCalled();
  });
});
