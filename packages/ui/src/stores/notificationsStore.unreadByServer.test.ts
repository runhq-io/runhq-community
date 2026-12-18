import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NotificationWire } from '@runhq/server-protocol';

// The store reads its API base from the platform adapters, which only the app
// entry configures; the fetch itself is stubbed per test below.
vi.mock('../platform', () => ({
  platform: () => ({
    env: { consoleUrl: 'https://console.example.test', apiUrl: 'https://console.example.test', isDev: false },
  }),
}));

import { countUnreadByServer, useNotificationsStore } from './notificationsStore';

function notif(id: string, over: Partial<NotificationWire> = {}): NotificationWire {
  return {
    id,
    user_id: 'u1',
    server_id: 's1',
    server_name: 'RunHQ',
    project_id: 'p1',
    project_name: 'Platform',
    task_id: 't1',
    task_title: `task ${id}`,
    channel_id: null,
    job_id: null,
    event_type: 'need_help',
    read_at: null,
    archived_at: null,
    created_at: '2026-05-27T00:00:00.000Z',
    ...over,
  };
}

const READ = '2026-05-27T01:00:00.000Z';

describe('countUnreadByServer', () => {
  it('groups unread notifications by server_id', () => {
    const map = countUnreadByServer([
      notif('a', { server_id: 's1' }),
      notif('b', { server_id: 's1' }),
      notif('c', { server_id: 's2' }),
    ]);
    expect(map.get('s1')).toBe(2);
    expect(map.get('s2')).toBe(1);
  });

  it('omits servers whose notifications are all read or archived — no zero entries', () => {
    const map = countUnreadByServer([
      notif('a', { server_id: 's1', read_at: READ }),
      notif('b', { server_id: 's2', archived_at: READ }),
      notif('c', { server_id: 's3' }),
    ]);
    expect(map.has('s1')).toBe(false);
    expect(map.has('s2')).toBe(false);
    expect(Array.from(map.keys())).toEqual(['s3']);
  });
});

/**
 * The bell shows `unreadCount`; the server rail shows `unreadByServer`. They
 * are two views of the same items, so after EVERY store transition the
 * per-server counts must sum to the bell — that is the whole point of the
 * projection (the rail used to count something else entirely and drifted to
 * "99+" on every server while the bell said 13).
 */
function expectRailSumsToBell(): void {
  const { unreadCount, unreadByServer } = useNotificationsStore.getState();
  let sum = 0;
  for (const n of unreadByServer.values()) sum += n;
  expect(sum).toBe(unreadCount);
}

describe('useNotificationsStore.unreadByServer', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    useNotificationsStore.getState().clearAll();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function seed(...items: NotificationWire[]): void {
    for (const n of items) {
      useNotificationsStore.getState().applyExternal({ type: 'notification:new', notification: n });
    }
  }

  it('starts empty', () => {
    expect(useNotificationsStore.getState().unreadByServer.size).toBe(0);
    expectRailSumsToBell();
  });

  it('a live push grows that server’s count', () => {
    seed(notif('a', { server_id: 's1' }), notif('b', { server_id: 's2' }), notif('c', { server_id: 's2' }));
    const { unreadByServer, unreadCount } = useNotificationsStore.getState();
    expect(unreadByServer.get('s1')).toBe(1);
    expect(unreadByServer.get('s2')).toBe(2);
    expect(unreadCount).toBe(3);
    expectRailSumsToBell();
  });

  it('a live push of an already-read notification does not count', () => {
    seed(notif('a', { server_id: 's1', read_at: READ }));
    expect(useNotificationsStore.getState().unreadByServer.has('s1')).toBe(false);
    expectRailSumsToBell();
  });

  it('markRead decrements only the notification’s server', async () => {
    seed(notif('a', { server_id: 's1' }), notif('b', { server_id: 's1' }), notif('c', { server_id: 's2' }));
    fetchMock.mockResolvedValue({ ok: true });

    await useNotificationsStore.getState().markRead('a');

    const { unreadByServer } = useNotificationsStore.getState();
    expect(unreadByServer.get('s1')).toBe(1);
    expect(unreadByServer.get('s2')).toBe(1);
    expectRailSumsToBell();
  });

  it('markRead rolls the server count back when the PATCH fails', async () => {
    seed(notif('a', { server_id: 's1' }));
    fetchMock.mockResolvedValue({ ok: false });

    await useNotificationsStore.getState().markRead('a');

    expect(useNotificationsStore.getState().unreadByServer.get('s1')).toBe(1);
    expectRailSumsToBell();
  });

  it('markManyRead clears the named ones in one request', async () => {
    seed(notif('a', { server_id: 's1' }), notif('b', { server_id: 's1' }), notif('c', { server_id: 's2' }));
    fetchMock.mockResolvedValue({ ok: true });

    await useNotificationsStore.getState().markManyRead(['a', 'b']);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).ids.sort()).toEqual(['a', 'b']);
    const { unreadByServer } = useNotificationsStore.getState();
    expect(unreadByServer.has('s1')).toBe(false);
    expect(unreadByServer.get('s2')).toBe(1);
    expectRailSumsToBell();
  });

  it('markManyRead sends nothing when they are already read', async () => {
    seed(notif('a', { read_at: READ }));
    await useNotificationsStore.getState().markManyRead(['a']);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a failed markManyRead unmarks only its own, keeping what arrived meanwhile', async () => {
    seed(notif('a', { server_id: 's1' }));
    let answer: (r: { ok: boolean }) => void = () => {};
    fetchMock.mockReturnValue(new Promise((r) => { answer = r; }));

    const pending = useNotificationsStore.getState().markManyRead(['a']);
    seed(notif('late', { server_id: 's2' }));
    answer({ ok: false });
    await pending;

    const { unreadByServer } = useNotificationsStore.getState();
    expect(unreadByServer.get('s1')).toBe(1);
    expect(unreadByServer.get('s2')).toBe(1);
    expectRailSumsToBell();
  });

  it('markAllRead clears every server', async () => {
    seed(notif('a', { server_id: 's1' }), notif('b', { server_id: 's2' }));
    fetchMock.mockResolvedValue({ ok: true });

    await useNotificationsStore.getState().markAllRead();

    expect(useNotificationsStore.getState().unreadByServer.size).toBe(0);
    expectRailSumsToBell();
  });

  it('markAllRead rolls every server back when the POST fails', async () => {
    seed(notif('a', { server_id: 's1' }), notif('b', { server_id: 's2' }));
    fetchMock.mockRejectedValue(new Error('offline'));

    await useNotificationsStore.getState().markAllRead();

    const { unreadByServer } = useNotificationsStore.getState();
    expect(unreadByServer.get('s1')).toBe(1);
    expect(unreadByServer.get('s2')).toBe(1);
    expectRailSumsToBell();
  });

  it('archive of an unread notification decrements its server', async () => {
    seed(notif('a', { server_id: 's1' }), notif('b', { server_id: 's1' }));
    fetchMock.mockResolvedValue({ ok: true });

    await useNotificationsStore.getState().archive('a');

    expect(useNotificationsStore.getState().unreadByServer.get('s1')).toBe(1);
    expectRailSumsToBell();
  });

  it('an external read/archive (another tab or device) is reflected', () => {
    seed(notif('a', { server_id: 's1' }), notif('b', { server_id: 's1' }));
    const store = useNotificationsStore.getState();

    store.applyExternal({ type: 'notification:read', id: 'a', read_at: READ });
    expect(useNotificationsStore.getState().unreadByServer.get('s1')).toBe(1);
    expectRailSumsToBell();

    store.applyExternal({ type: 'notification:archived', id: 'b' });
    expect(useNotificationsStore.getState().unreadByServer.has('s1')).toBe(false);
    expectRailSumsToBell();
  });

  it('fetchInitial and refresh derive the projection from the fetched list', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ notifications: [
        notif('a', { server_id: 's1' }),
        notif('b', { server_id: 's1', read_at: READ }),
        notif('c', { server_id: 's2' }),
      ] }),
    });

    await useNotificationsStore.getState().fetchInitial();
    expect(useNotificationsStore.getState().unreadByServer.get('s1')).toBe(1);
    expect(useNotificationsStore.getState().unreadByServer.get('s2')).toBe(1);
    expectRailSumsToBell();

    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ notifications: [notif('c', { server_id: 's2', read_at: READ })] }),
    });
    await useNotificationsStore.getState().refresh();
    expect(useNotificationsStore.getState().unreadByServer.size).toBe(0);
    expectRailSumsToBell();
  });

  it('clearAll empties the projection', () => {
    seed(notif('a', { server_id: 's1' }));
    useNotificationsStore.getState().clearAll();
    expect(useNotificationsStore.getState().unreadByServer.size).toBe(0);
    expectRailSumsToBell();
  });
});
