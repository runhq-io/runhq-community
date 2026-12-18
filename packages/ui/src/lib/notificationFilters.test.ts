import { describe, expect, it } from 'vitest';
import type { NotificationWire } from '@runhq/server-protocol';
import { availableNotificationFilters, matchesNotificationFilter, notificationKind } from './notificationFilters';

const n = (over: Partial<NotificationWire>): NotificationWire => ({
  id: 'x', user_id: 'u', server_id: 's', server_name: 'S', project_id: 'p', project_name: 'P',
  task_id: null, task_title: 't', channel_id: null, job_id: null, event_type: 'completed',
  read_at: null, archived_at: null, created_at: '2026-12-09T00:00:00.000Z', ...over,
});

describe('notification filters', () => {
  it('groups event types into kinds', () => {
    expect(notificationKind('need_help')).toBe('needs_you');
    expect(notificationKind('deploy_failed')).toBe('deploys');
    expect(notificationKind('widget_ticket')).toBe('tickets');
  });

  it('files a type from a newer server under Other', () => {
    expect(notificationKind('from_the_future' as NotificationWire['event_type'])).toBe('other');
  });

  it('Unread matches only unread ones, of any kind', () => {
    expect(matchesNotificationFilter(n({ event_type: 'deploy_succeeded' }), 'unread')).toBe(true);
    expect(matchesNotificationFilter(n({ read_at: '2026-12-09T00:00:00.000Z' }), 'unread')).toBe(false);
  });

  it('offers only the filters something matches, and keeps the selected one', () => {
    const items = [n({ event_type: 'deploy_failed', read_at: '2026-12-09T00:00:00.000Z' })];
    expect(availableNotificationFilters(items, 'all').map(f => f.id)).toEqual(['all', 'deploys']);
    expect(availableNotificationFilters(items, 'mentions').map(f => f.id)).toEqual(['all', 'deploys', 'mentions']);
  });
});

describe('eventTypesOfFilter', () => {
  it('covers every known type of the kind, plus held types filed under it', async () => {
    const { eventTypesOfFilter } = await import('./notificationFilters');
    expect(eventTypesOfFilter('deploys', []).sort()).toEqual(['deploy_failed', 'deploy_succeeded']);
    const future = n({ event_type: 'from_the_future' as NotificationWire['event_type'] });
    expect(eventTypesOfFilter('other', [future])).toContain('from_the_future');
  });
});
