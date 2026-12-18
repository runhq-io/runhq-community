import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { NotificationWire } from '@runhq/server-protocol';

vi.mock('../platform', () => ({
  platform: () => ({
    env: { consoleUrl: 'https://console.example.test', apiUrl: 'https://console.example.test', isDev: false },
  }),
}));

import { mergeRefreshedPage, useNotificationsStore } from './notificationsStore';

function notif(id: string, sec: number, over: Partial<NotificationWire> = {}): NotificationWire {
  return {
    id, user_id: 'u1', server_id: 's1', server_name: 'RunHQ', project_id: 'p1', project_name: 'Platform',
    task_id: null, task_title: id, channel_id: null, job_id: null, event_type: 'completed',
    read_at: null, archived_at: null, created_at: `2026-12-09T10:00:${String(sec).padStart(2, '0')}.000Z`, ...over,
  };
}

const page = (items: NotificationWire[], has_more: boolean) =>
  ({ ok: true, json: async () => ({ notifications: items, has_more }) });

describe('the inbox', () => {
  const fetchMock = vi.fn();
  const store = () => useNotificationsStore.getState();
  const ids = () => store().items.map(i => i.id);
  const call = (n: number) => ({ url: fetchMock.mock.calls[n][0] as string, body: JSON.parse(fetchMock.mock.calls[n][1].body ?? 'null') });

  beforeEach(() => {
    store().clearAll();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  describe('paging', () => {
    it('loads older pages after the oldest one held until none remain', async () => {
      fetchMock.mockResolvedValueOnce(page([notif('c', 3), notif('b', 2)], true));
      await store().fetchInitial();
      expect(store().hasOlder).toBe(true);
      fetchMock.mockResolvedValueOnce(page([notif('a', 1)], false));
      await store().loadOlder();
      expect(call(1).url).toBe('https://console.example.test/api/notifications?limit=200&before=b');
      expect(ids()).toEqual(['c', 'b', 'a']);
      expect(store().hasOlder).toBe(false);
      await store().loadOlder();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it('a refresh keeps the older pages scrolled to, and drops ones cleared elsewhere', async () => {
      fetchMock.mockResolvedValueOnce(page([notif('c', 3), notif('b', 2)], true));
      await store().fetchInitial();
      fetchMock.mockResolvedValueOnce(page([notif('a', 1), notif('z', 0)], true));
      await store().loadOlder();
      // A new one arrived and 'b' was cleared on another device; 'z' is past the page.
      fetchMock.mockResolvedValueOnce(page([notif('d', 4), notif('c', 3), notif('a', 1)], true));
      await store().refresh();
      expect(ids()).toEqual(['d', 'c', 'a', 'z']);
      expect(store().hasOlder).toBe(true);
    });

    it('treats an API from before paging as possibly having more after a full page', async () => {
      fetchMock.mockResolvedValueOnce({ ok: true, json: async () => ({ notifications: [notif('a', 1)] }) });
      await store().fetchInitial();
      expect(store().hasOlder).toBe(false);
    });
  });

  describe('clearing', () => {
    const seed = (items: NotificationWire[], hasOlder = true) =>
      useNotificationsStore.setState({ items, loaded: true, hasOlder });

    it('Clear all clears through the newest one held, older unloaded ones included', async () => {
      seed([notif('b', 2), notif('c', 3), notif('a', 1)]);  // an out-of-order live push
      fetchMock.mockResolvedValue({ ok: true });
      await store().clearInbox();
      expect(ids()).toEqual([]);
      expect(store().hasOlder).toBe(false);
      expect(call(0)).toEqual({ url: 'https://console.example.test/api/notifications/archive', body: { through: 'c' } });
    });

    it('a filter clears its kind on the server, through its newest', async () => {
      seed([notif('d', 4), notif('x', 3, { event_type: 'deploy_failed' }), notif('y', 2, { event_type: 'deploy_succeeded' })]);
      fetchMock.mockResolvedValue({ ok: true });
      await store().clearInbox({ filter: 'deploys' });
      expect(ids()).toEqual(['d']);
      expect(store().hasOlder).toBe(true);  // older non-deploys remain
      expect(call(0).body.through).toBe('x');
      expect(call(0).body.event_types.sort()).toEqual(['deploy_failed', 'deploy_succeeded']);
    });

    it('Unread and a server scope go as unread_only and server_id', async () => {
      seed([notif('r', 3, { read_at: '2026-12-09T11:00:00.000Z' }), notif('u', 2), notif('o', 1, { server_id: 's2' })]);
      fetchMock.mockResolvedValue({ ok: true });
      await store().clearInbox({ serverId: 's1', filter: 'unread' });
      expect(ids()).toEqual(['r', 'o']);
      expect(call(0).body).toEqual({ through: 'u', server_id: 's1', unread_only: true });
    });

    it('a failure brings back the cleared ones in order, keeping what arrived meanwhile', async () => {
      seed([notif('b', 2), notif('a', 1)]);
      let answer!: (r: { ok: boolean }) => void;
      fetchMock.mockReturnValue(new Promise(r => { answer = r; }));
      const pending = store().clearInbox();
      expect(ids()).toEqual([]);
      store().applyExternal({ type: 'notification:new', notification: notif('c', 3) });
      answer({ ok: false });
      await pending;
      expect(ids()).toEqual(['c', 'b', 'a']);
      expect(store().unreadCount).toBe(3);
      expect(store().hasOlder).toBe(true);
    });

    it('sends nothing when nothing is in scope', async () => {
      seed([notif('a', 1)]);
      await store().clearInbox({ filter: 'mentions' });
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});

describe('mergeRefreshedPage', () => {
  it('an empty page empties the inbox', () => {
    expect(mergeRefreshedPage([notif('a', 1)], [], false)).toEqual({ items: [], keptTail: false });
  });

  it('a page with nothing after it is the whole inbox', () => {
    expect(mergeRefreshedPage([notif('b', 2), notif('a', 1)], [notif('b', 2)], false).items.map(i => i.id)).toEqual(['b']);
  });
});

describe('a failed older page', () => {
  const fetchMock = vi.fn();
  const store = () => useNotificationsStore.getState();
  beforeEach(() => {
    store().clearAll();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('is recorded, and the next successful refresh clears it', async () => {
    useNotificationsStore.setState({ items: [notif('a', 1)], loaded: true, hasOlder: true });
    fetchMock.mockResolvedValueOnce({ ok: false, status: 503 });
    await store().loadOlder();
    expect(store()).toMatchObject({ olderFailed: true, loadingOlder: false, hasOlder: true });
    fetchMock.mockResolvedValueOnce(page([notif('a', 1)], true));
    await store().refresh();
    expect(store().olderFailed).toBe(false);
  });

  it('a retry that works clears it', async () => {
    useNotificationsStore.setState({ items: [notif('b', 2)], loaded: true, hasOlder: true, olderFailed: true });
    fetchMock.mockResolvedValueOnce(page([notif('a', 1)], false));
    await store().loadOlder();
    expect(store()).toMatchObject({ olderFailed: false, hasOlder: false });
    expect(store().items.map(i => i.id)).toEqual(['b', 'a']);
  });
});
