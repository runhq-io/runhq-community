/**
 * LocalNotificationSink: the workspace-minted events (cloud: POST
 * /api/server/notifications), real-time relay, dedupe, and the inbox's
 * paging / read / archive rules — always the caller's own rows only.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NotificationWire } from '@runhq/server-protocol';
import { setBeOutboundPrivacy } from '../../../services/beOutboundPrivacy.js';
import { LocalNotificationSink } from './LocalNotificationSink.js';
import { NotAMemberError, TaskStoreValidationError } from './errors.js';

let sqlite: Database.Database;
let clock: number;
let sink: LocalNotificationSink;
let relayed: NotificationWire[];

beforeEach(() => {
  sqlite = new Database(':memory:');
  clock = Date.parse('2026-12-01T09:00:00.000Z');
  relayed = [];
  sink = new LocalNotificationSink({
    sqlite,
    server: { serverId: 'srv-1', serverName: () => 'Studio' },
    members: { isMember: (id) => id === 'ada' || id === 'bea', memberIds: () => ['ada', 'bea'] },
    projectName: (id) => (id === 'proj-a' ? 'Website' : null),
    now: () => clock,
  });
  sink.onNotificationEmitted((n) => relayed.push(n));
});
afterEach(() => {
  setBeOutboundPrivacy(null);
  sqlite.close();
});

const mention = (userId = 'ada', title = 'Bea mentioned you in #general') =>
  sink.emitChatMentionNotification({ userId, title, projectId: 'proj-a', projectName: 'proj-a', channelId: 'chan-1' });

describe('workspace-minted notifications', () => {
  it('records and relays each event in the NotificationWire shape', async () => {
    await mention();
    await sink.emitJobNeedsYouNotification({ userId: 'ada', title: 'Fix redirect', projectId: 'proj-b', projectName: 'Docs', jobId: 'job-1' });
    await sink.emitBrowserNeedsYouNotification({ userId: 'ada', title: 'Sign in to the bank', projectId: '', projectName: '', jobId: 'job-2' });
    await sink.emitPreviewNotification({ userId: 'bea', eventType: 'preview_freed', title: 'The preview slot is free', projectId: 'proj-a', projectName: '', jobId: null });
    expect(relayed.map((n) => n.event_type)).toEqual(['chat_mention', 'job_needs_you', 'browser_needs_you', 'preview_freed']);
    expect(relayed[0]).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), user_id: 'ada', server_id: 'srv-1', server_name: 'Studio',
      // The project's current name wins; a project id is never shown as its name.
      project_id: 'proj-a', project_name: 'Website',
      task_id: null, task_title: 'Bea mentioned you in #general', channel_id: 'chan-1', job_id: null,
      event_type: 'chat_mention', read_at: null, archived_at: null, created_at: '2026-12-01T09:00:00.000Z',
    });
    expect(relayed[1]).toMatchObject({ project_name: 'Docs', job_id: 'job-1', channel_id: null });
    expect(relayed[2].project_name).toBe('');
    expect(sink.list('ada').notifications).toHaveLength(3);
  });

  it('refuses a stranger, a blank title, and an event without its deep-link target', async () => {
    await expect(mention('stranger')).rejects.toBeInstanceOf(NotAMemberError);
    await expect(mention('ada', '   ')).rejects.toBeInstanceOf(TaskStoreValidationError);
    await expect(sink.emitChatMentionNotification({ userId: 'ada', title: 'x', projectId: '', projectName: '', channelId: '' })).rejects.toBeInstanceOf(TaskStoreValidationError);
    await expect(sink.emitJobNeedsYouNotification({ userId: 'ada', title: 'x', projectId: '', projectName: '', jobId: '' })).rejects.toBeInstanceOf(TaskStoreValidationError);
    expect(relayed).toEqual([]);
  });

  it('trims and caps the title', async () => {
    await mention('ada', `  ${'x'.repeat(400)}  `);
    expect(relayed[0].task_title).toHaveLength(300);
  });

  it('tells a teammate about a private browser job without its name or a link to it', async () => {
    setBeOutboundPrivacy({ privateJobOf: (id) => (id === 'job-p' ? 'job-p' : null), holderOfJob: () => 'ada' });
    const ev = { eventType: 'preview_taken' as const, title: 'Your preview was taken by “log in to my bank”', projectId: 'proj-a', projectName: '', jobId: 'job-p' };
    await sink.emitPreviewNotification({ ...ev, userId: 'bea' });
    await sink.emitPreviewNotification({ ...ev, userId: 'ada' });
    expect(relayed.map((n) => [n.user_id, n.task_title, n.job_id])).toEqual([
      ['bea', 'A private browser job', null],
      ['ada', ev.title, 'job-p'],
    ]);
  });

  it('records a replayed event once', () => {
    const content = { userId: 'ada', eventType: 'deploy_succeeded' as const, projectId: '', projectName: '', taskId: null, taskTitle: 'Deploy succeeded', channelId: null, jobId: null, eventId: 'deploy:d1:ada' };
    expect(sink.record(content)).not.toBeNull();
    expect(sink.record(content)).toBeNull();
    expect(relayed).toHaveLength(1);
  });

  it('a throwing subscriber does not stop the others, and unsubscribing works', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const off = sink.onNotificationEmitted(() => { throw new Error('socket gone'); });
    await mention();
    expect(relayed).toHaveLength(1);
    off();
    await mention();
    expect(relayed).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });
});

describe('the inbox', () => {
  async function seed(n: number, userId = 'ada'): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      await mention(userId, `m${i}`);
      ids.push(relayed[relayed.length - 1].id);
      if (i % 2 === 1) clock += 1000; // some share a millisecond: order is still the order written
    }
    return ids;
  }

  it('pages newest first from the oldest one held, with the unread count', async () => {
    const ids = await seed(5);
    const first = sink.list('ada', { limit: 2 });
    expect(first.notifications.map((n) => n.task_title)).toEqual(['m4', 'm3']);
    expect(first).toMatchObject({ has_more: true, unread_count: 5 });
    const second = sink.list('ada', { limit: 2, before: first.notifications[1].id });
    expect(second.notifications.map((n) => n.task_title)).toEqual(['m2', 'm1']);
    const last = sink.list('ada', { limit: 2, before: second.notifications[1].id });
    expect(last.notifications.map((n) => n.id)).toEqual([ids[0]]);
    expect(last.has_more).toBe(false);
  });

  it('never shows or pages by another person’s notifications', async () => {
    await seed(2, 'ada');
    const [beaId] = await seed(1, 'bea');
    expect(sink.list('bea').notifications).toHaveLength(1);
    expect(sink.list('ada', { before: beaId }).notifications).toEqual([]);
  });

  it('marks read (one, some, all) and archives — only the caller’s own', async () => {
    const ids = await seed(4);
    const [beaId] = await seed(1, 'bea');
    clock += 5000;
    expect(sink.setState('ada', ids[0], { read: true })).toBe(true);
    expect(sink.setState('ada', beaId, { read: true })).toBe(false);
    expect(sink.list('ada').unread_count).toBe(3);
    sink.markRead('ada', [ids[1], beaId]);
    expect(sink.list('ada').unread_count).toBe(2);
    expect(sink.list('bea').unread_count).toBe(1);
    sink.markAllRead('ada');
    expect(sink.list('ada').unread_count).toBe(0);
    expect(sink.list('ada').notifications[0].read_at).toBe(new Date(clock).toISOString());
    expect(sink.setState('ada', ids[0], { read: false, archived: true })).toBe(true);
    expect(sink.list('ada').notifications.map((n) => n.id)).not.toContain(ids[0]);
    expect(() => sink.setState('ada', ids[1], {})).toThrow(TaskStoreValidationError);
  });

  it('archives everything up to and including the newest seen, within the scope asked', async () => {
    const ids = await seed(3);
    await sink.emitJobNeedsYouNotification({ userId: 'ada', title: 'job', projectId: '', projectName: '', jobId: 'j' });
    const jobNote = relayed[relayed.length - 1].id;
    await mention('ada', 'arrived after the click');
    sink.markRead('ada', [ids[0]]);

    sink.archive('ada', { through: jobNote, eventTypes: ['chat_mention'], unreadOnly: true });
    expect(sink.list('ada').notifications.map((n) => n.task_title)).toEqual(['arrived after the click', 'job', 'm0']);
    sink.archive('ada', { through: jobNote, serverId: 'another-server' });
    expect(sink.list('ada').notifications).toHaveLength(3);
    sink.archive('ada', { through: jobNote });
    expect(sink.list('ada').notifications.map((n) => n.task_title)).toEqual(['arrived after the click']);
    sink.archive('bea', { through: relayed[relayed.length - 1].id });
    expect(sink.list('ada').notifications).toHaveLength(1);
  });
});
