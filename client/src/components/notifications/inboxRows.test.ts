import { describe, expect, it } from 'vitest';
import type { NotificationWire } from '@runhq/server-protocol';
import { inboxRows } from './inboxRows';

const n = (id: string, server_id: string, read: boolean): NotificationWire =>
  ({ id, server_id, read_at: read ? '2026-11-08T00:00:00Z' : null } as NotificationWire);

describe('inboxRows', () => {
  const items = [
    n('a', 'harbor', false),
    n('b', 'runhq', false),
    n('c', 'harbor', true),
    n('d', 'harbor', true),
    n('e', 'harbor', false),
  ];

  it('shows only the server on screen', () => {
    expect(inboxRows(items, 'harbor', 50).rows.map(r => r.id)).toEqual(['a', 'c', 'd', 'e']);
  });

  it('shows every server without one', () => {
    expect(inboxRows(items, null, 50).rows).toHaveLength(5);
  });

  it('never cuts an unread row past the limit', () => {
    const { rows, hidden } = inboxRows(items, 'harbor', 1);
    expect(rows.map(r => r.id)).toEqual(['a', 'e']);
    expect(hidden).toBe(2);
  });
});
