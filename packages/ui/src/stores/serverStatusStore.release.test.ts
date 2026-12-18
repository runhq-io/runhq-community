import { describe, it, expect, beforeEach } from 'vitest';
import { selectServerVersionLabel, useServerStatusStore } from './serverStatusStore';

/**
 * The server's version reads as its release (v0.2.57); the build SHA stays the
 * identity update detection compares, and is the label only when no release
 * is known (local builds, servers from before releases were baked in).
 */
describe('serverStatusStore release label', () => {
  beforeEach(() => useServerStatusStore.getState().reset());
  const label = () => selectServerVersionLabel(useServerStatusStore.getState());

  it('reads as the release, keeping the SHA as the version', () => {
    useServerStatusStore.getState().applyServerInfo({ version: '6259e9a9c', release: 'v0.2.57' });
    expect(label()).toBe('v0.2.57');
    expect(useServerStatusStore.getState().serverVersion).toBe('6259e9a9c');
  });

  it('falls back to the SHA when the server reports no release', () => {
    useServerStatusStore.getState().applyServerInfo({ version: '6259e9a9c', release: null });
    expect(label()).toBe('6259e9a9c');
    useServerStatusStore.getState().applyServerInfo({ version: 'abc1234' });
    expect(label()).toBe('abc1234');
  });

  it('forgets the release when a different build is set without /info', () => {
    useServerStatusStore.getState().applyServerInfo({ version: '6259e9a9c', release: 'v0.2.57' });
    useServerStatusStore.getState().setServerVersion('6259e9a9c');
    expect(label()).toBe('v0.2.57');
    useServerStatusStore.getState().setServerVersion('dc9980f63');
    expect(label()).toBe('dc9980f63');
  });

  it('keeps the release when a probe omits the version', () => {
    useServerStatusStore.getState().applyServerInfo({ version: '6259e9a9c', release: 'v0.2.57' });
    useServerStatusStore.getState().applyServerInfo({ features: {} });
    expect(label()).toBe('v0.2.57');
  });
});
