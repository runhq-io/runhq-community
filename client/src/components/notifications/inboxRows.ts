import type { NotificationWire } from '@runhq/server-protocol';

/**
 * The rows an inbox shows: the notifications of `serverId` (every server's
 * when null), newest first as the store keeps them, at most `limit` — except
 * that an unread one is never cut off. A count on the bell or a rail square
 * with no row to account for it is the very thing nobody can trace.
 */
export function inboxRows(
  items: readonly NotificationWire[],
  serverId: string | null,
  limit: number,
): { rows: NotificationWire[]; hidden: number } {
  const scoped = serverId ? items.filter(n => n.server_id === serverId) : items;
  const rows = scoped.filter((n, i) => i < limit || !n.read_at);
  return { rows, hidden: scoped.length - rows.length };
}
