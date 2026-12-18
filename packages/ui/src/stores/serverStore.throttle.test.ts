/**
 * The rail's server list is re-fetched after every workspace connect — a
 * 0.85 s, 71 KB cloud call (measured) for a list a switch does not change.
 * A refresh may now be skipped while the held list is young, and the dot of
 * the machine just connected to is set locally.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useServerStore } from './serverStore';

const getServers = vi.fn(async () => ({ servers: [{ id: 'a', name: 'A', status: 'online', provider: 'fly', machineState: 'stopped' }], limits: null }));
beforeEach(() => {
  getServers.mockClear();
  (globalThis as any).window = { server: { cloud: { getServers } } };
  useServerStore.setState({ cloudServers: new Map(), cloudServersFetchedAt: null });
});

describe('serverStore — list refresh throttle', () => {
  it('fetches when nothing is held, then skips a refresh younger than the threshold', async () => {
    await useServerStore.getState().fetchCloudServers({ ifOlderThanMs: 30_000 });
    await useServerStore.getState().fetchCloudServers({ ifOlderThanMs: 30_000 });
    expect(getServers).toHaveBeenCalledTimes(1);
    expect(useServerStore.getState().cloudServers.get('a')?.provider).toBe('fly');
  });

  it('an unthrottled call always fetches', async () => {
    await useServerStore.getState().fetchCloudServers();
    await useServerStore.getState().fetchCloudServers();
    expect(getServers).toHaveBeenCalledTimes(2);
  });

  it('marks the machine just connected to as running without a round trip', async () => {
    await useServerStore.getState().fetchCloudServers();
    useServerStore.getState().markMachineRunning('a');
    expect(useServerStore.getState().cloudServers.get('a')).toMatchObject({ machineState: 'running', status: 'online' });
    expect(getServers).toHaveBeenCalledTimes(1);
  });
});
