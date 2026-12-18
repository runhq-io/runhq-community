import { describe, it, expect, vi } from 'vitest';
import { selectNewlySurfaced, useNotificationsStore } from './notificationsStore';
import type { NotificationWire } from '@runhq/server-protocol';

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

describe('selectNewlySurfaced', () => {
  it('returns nothing on a baseline pass but records every id', () => {
    const seen = new Set<string>();
    const out = selectNewlySurfaced([notif('a'), notif('b')], seen, { baseline: true });
    expect(out).toEqual([]);
    expect(seen.has('a')).toBe(true);
    expect(seen.has('b')).toBe(true);
  });

  it('surfaces a genuinely-new unread notification (non-baseline)', () => {
    const seen = new Set<string>(['a']);
    const out = selectNewlySurfaced([notif('a'), notif('b')], seen, { baseline: false });
    expect(out.map(n => n.id)).toEqual(['b']);
  });

  it('never surfaces the same id twice across calls', () => {
    const seen = new Set<string>();
    selectNewlySurfaced([notif('a')], seen, { baseline: false }); // surfaces a, records it
    const out = selectNewlySurfaced([notif('a')], seen, { baseline: false });
    expect(out).toEqual([]);
  });

  it('does not surface already-read or archived notifications', () => {
    const seen = new Set<string>();
    const out = selectNewlySurfaced(
      [notif('r', { read_at: '2026-05-27T01:00:00.000Z' }), notif('x', { archived_at: '2026-05-27T01:00:00.000Z' })],
      seen,
      { baseline: false },
    );
    expect(out).toEqual([]);
    // still recorded, so they won't surface later if they flip unread in a refetch
    expect(seen.has('r')).toBe(true);
    expect(seen.has('x')).toBe(true);
  });
});

describe('useNotificationsStore.onNewNotification (live WS path)', () => {
  it('invokes listeners once per genuinely-new notification and dedupes', () => {
    const store = useNotificationsStore.getState();
    store.clearAll(); // reset module-level surfacing baseline
    const seen: string[] = [];
    const unsub = store.onNewNotification((n) => seen.push(n.id));

    store.applyExternal({ type: 'notification:new', notification: notif('n1') });
    store.applyExternal({ type: 'notification:new', notification: notif('n1') }); // duplicate id
    store.applyExternal({ type: 'notification:new', notification: notif('n2', { read_at: '2026-05-27T02:00:00.000Z' }) });

    expect(seen).toEqual(['n1']); // n1 once, duplicate ignored, read n2 not surfaced
    unsub();
  });

  it('stops invoking a listener after it unsubscribes', () => {
    const store = useNotificationsStore.getState();
    store.clearAll();
    const cb = vi.fn();
    const unsub = store.onNewNotification(cb);
    unsub();
    store.applyExternal({ type: 'notification:new', notification: notif('n3') });
    expect(cb).not.toHaveBeenCalled();
  });
});
