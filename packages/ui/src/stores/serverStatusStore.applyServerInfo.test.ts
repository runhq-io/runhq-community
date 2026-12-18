import { describe, it, expect, beforeEach } from 'vitest';
import { useServerStatusStore } from './serverStatusStore';

/**
 * Folding a `/info` probe into the store.
 *
 * The probe returns `null` for every failure it can have — no server URL yet, a
 * non-2xx, a dropped connection. Treating that as "this server has no features"
 * makes a live feature blink out of the UI on any transient failure and stay
 * gone, because the effect that fetches only re-runs on connect/server change.
 * That is exactly how the Claude Code menu item vanished from a job.
 */
describe('serverStatusStore.applyServerInfo', () => {
  beforeEach(() => useServerStatusStore.getState().reset());

  it('takes the version and features from a good probe', () => {
    useServerStatusStore.getState().applyServerInfo({
      version: '8c4643c3',
      features: { claudeCodeTab: true },
    });
    expect(useServerStatusStore.getState().serverVersion).toBe('8c4643c3');
    expect(useServerStatusStore.getState().features.claudeCodeTab).toBe(true);
  });

  it('leaves known-good flags alone when the probe FAILS', () => {
    useServerStatusStore.getState().applyServerInfo({ version: 'v1', features: { claudeCodeTab: true } });
    useServerStatusStore.getState().applyServerInfo(null);
    expect(useServerStatusStore.getState().features.claudeCodeTab).toBe(true);
    expect(useServerStatusStore.getState().serverVersion).toBe('v1');
  });

  it('believes a server that genuinely reports no features', () => {
    // An older server omits the key entirely — that IS information, unlike a
    // failed probe, so the flags clear.
    useServerStatusStore.getState().applyServerInfo({ version: 'v1', features: { claudeCodeTab: true } });
    useServerStatusStore.getState().applyServerInfo({ version: 'v2' });
    expect(useServerStatusStore.getState().features.claudeCodeTab).toBeUndefined();
    expect(useServerStatusStore.getState().serverVersion).toBe('v2');
  });

  it('keeps the last known version when a probe omits it', () => {
    useServerStatusStore.getState().applyServerInfo({ version: 'v1', features: {} });
    useServerStatusStore.getState().applyServerInfo({ features: { claudeCodeTab: true } });
    expect(useServerStatusStore.getState().serverVersion).toBe('v1');
    expect(useServerStatusStore.getState().features.claudeCodeTab).toBe(true);
  });

  it('survives a reconnect storm: one failed probe among many does not lose the feature', () => {
    const store = useServerStatusStore.getState();
    store.applyServerInfo({ version: 'v1', features: { claudeCodeTab: true } });
    for (const probe of [null, null, { version: 'v1', features: { claudeCodeTab: true } }, null]) {
      useServerStatusStore.getState().applyServerInfo(probe);
    }
    expect(useServerStatusStore.getState().features.claudeCodeTab).toBe(true);
  });
});
