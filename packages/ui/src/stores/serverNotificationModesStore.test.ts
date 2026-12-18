import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.fn();
vi.mock('../lib/authedFetch', () => ({ authedFetch: (...a: unknown[]) => fetchMock(...a) }));
vi.mock('../platform', () => ({ platform: () => ({ env: { apiUrl: 'http://api' } }) }));

import { useServerNotificationModesStore as store } from './serverNotificationModesStore';
import { useNotificationMutesStore as mutes } from './notificationMutesStore';

const ok = (body: unknown = { ok: true }) => ({ ok: true, json: async () => body });

beforeEach(() => {
  fetchMock.mockReset();
  store.setState({ modes: {}, loaded: false });
  mutes.setState({ mutes: new Map(), loaded: false });
});

describe('serverNotificationModesStore', () => {
  it('reads each override as one mode', async () => {
    fetchMock.mockResolvedValue(ok({ servers: [
      { server_id: 'a', only_needs_me: true, only_my_jobs: true },
      { server_id: 'b', only_needs_me: false, only_my_jobs: false },
      { server_id: 'c', only_needs_me: false, only_my_jobs: true },
    ] }));
    await store.getState().fetchInitial();
    expect(store.getState().modes).toEqual({ a: 'my_jobs_needs_me', b: 'all', c: 'my_jobs' });
  });

  it('saves a mode as its two choices, and following the account as nulls', async () => {
    fetchMock.mockResolvedValue(ok());
    await store.getState().setMode('a', 'needs_me');
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ only_needs_me: true, only_my_jobs: false });
    await store.getState().setMode('a', 'account');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ only_needs_me: null, only_my_jobs: null });
  });

  it('muted is the server mute, and choosing anything else lifts it', async () => {
    fetchMock.mockResolvedValue(ok());
    await store.getState().setMode('a', 'muted');
    expect(mutes.getState().isMuted('server', 'a')).toBe(true);
    await store.getState().setMode('a', 'all');
    expect(mutes.getState().isMuted('server', 'a')).toBe(false);
  });

  it('rolls back and reports a failed save', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500 });
    await expect(store.getState().setMode('a', 'all')).rejects.toThrow();
    expect(store.getState().modes).toEqual({});
  });

  it('a mute with no end, from another device, shows as muted', () => {
    mutes.getState().applyExternal({ type: 'notification:mute-updated', scope_type: 'server', scope_id: 'x', expires_at: null });
    expect(mutes.getState().isMuted('server', 'x')).toBe(true);
  });
});
