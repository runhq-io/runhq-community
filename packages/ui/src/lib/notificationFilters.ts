import type { NotificationEventType, NotificationWire } from '@runhq/server-protocol';

/**
 * What the inbox can be narrowed to. `unread` cuts across kinds; every other
 * filter is a kind — a family of event types a person reads the same way.
 */
export type NotificationFilter = 'all' | 'unread' | NotificationKind;
export type NotificationKind = 'needs_you' | 'done' | 'deploys' | 'mentions' | 'tickets' | 'other';

/** Total over the event types, so a new type fails the build until it has a kind. */
const KIND_OF: Record<NotificationEventType, NotificationKind> = {
  need_help: 'needs_you',
  job_needs_you: 'needs_you',
  browser_needs_you: 'needs_you',
  preview_waiting: 'needs_you',
  preview_taken: 'needs_you',
  completed: 'done',
  deploy_succeeded: 'deploys',
  deploy_failed: 'deploys',
  chat_mention: 'mentions',
  widget_ticket: 'tickets',
  preview_freed: 'other',
  marketing_post_scheduled: 'other',
  support_agent_down: 'other',
};

/** Label per filter, in the order the inbox shows them. */
export const NOTIFICATION_FILTERS: ReadonlyArray<{ id: NotificationFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'unread', label: 'Unread' },
  { id: 'needs_you', label: 'Needs you' },
  { id: 'done', label: 'Done' },
  { id: 'deploys', label: 'Deploys' },
  { id: 'mentions', label: 'Mentions' },
  { id: 'tickets', label: 'Tickets' },
  { id: 'other', label: 'Other' },
];

/** The kind of one notification; a type from a newer server than this client is `other`. */
export function notificationKind(eventType: NotificationEventType): NotificationKind {
  return KIND_OF[eventType] ?? 'other';
}

export function matchesNotificationFilter(n: NotificationWire, filter: NotificationFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'unread') return !n.read_at;
  return notificationKind(n.event_type) === filter;
}

/**
 * The filters worth offering for these notifications: All always, the rest
 * only when something matches — plus `keep`, the one selected, so clearing its
 * last notification does not make the selection vanish under the person.
 */
export function availableNotificationFilters(
  items: readonly NotificationWire[],
  keep: NotificationFilter,
): Array<{ id: NotificationFilter; label: string }> {
  return NOTIFICATION_FILTERS.filter(f =>
    f.id === 'all' || f.id === keep || items.some(n => matchesNotificationFilter(n, f.id)));
}

/**
 * The event types a kind filter covers, for the server to clear by: every
 * known type of that kind, plus the types of `held` notifications filed under
 * it — a type this client predates reaches Other, and must be cleared with it.
 */
export function eventTypesOfFilter(
  filter: NotificationKind,
  held: readonly NotificationWire[],
): NotificationEventType[] {
  const types = new Set<NotificationEventType>();
  for (const [type, kind] of Object.entries(KIND_OF)) if (kind === filter) types.add(type as NotificationEventType);
  for (const n of held) if (notificationKind(n.event_type) === filter) types.add(n.event_type);
  return [...types];
}
