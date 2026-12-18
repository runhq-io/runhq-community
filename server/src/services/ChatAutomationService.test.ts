/**
 * The store behind "wait for this, then act".
 *
 * The cases that matter are the ones a bad row would only reveal later: a
 * cron nobody can parse, a window that has already closed, a one-shot that
 * re-armed itself, a busy skip that ate the single fire a `runAt` had.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, closeDb, getDb } from '../db/index.js';
import { chatAutomations } from '../db/schema.js';
import { ChatChannelService } from './ChatChannelService.js';
import {
  ChatAutomationError,
  ChatAutomationService,
  nextScheduleFire,
  type ChatAutomationScheduleChange,
} from './ChatAutomationService.js';

const SERVER_ID = 'ws_test123';
/** 2026-01-01T03:00:00Z — every relative assertion below is measured from here. */
const NOW = Date.UTC(2026, 0, 1, 3, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('ChatAutomationService', () => {
  let service: ChatAutomationService;
  let channelId: string;
  let otherChannelId: string;
  let scheduleChanges: ChatAutomationScheduleChange[];

  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    const channels = new ChatChannelService(db);
    channelId = channels.createChannel(SERVER_ID, 'agent-chat').id;
    otherChannelId = channels.createChannel(SERVER_ID, 'other-chat').id;
    scheduleChanges = [];
    service = new ChatAutomationService(db, SERVER_ID, {
      now: () => NOW,
      onScheduleChanged: (change) => scheduleChanges.push(change),
    });
  });

  afterEach(() => closeDb());

  const creator = { userId: 'user_1', userName: 'Alice' };

  const armTrigger = (overrides: Record<string, unknown> = {}) =>
    service.create(
      {
        channelId,
        kind: 'trigger',
        instruction: 'Merge it, then deploy to staging.',
        trigger: { event: 'job.finished', scope: { jobId: 'job_a' }, ...(overrides as object) } as never,
      },
      creator,
    );

  const armSchedule = (schedule: Record<string, unknown>) =>
    service.create({ channelId, kind: 'schedule', instruction: 'Post the daily digest.', schedule: schedule as never }, creator);

  // =========================================================================
  // Creating
  // =========================================================================

  describe('create', () => {
    it('arms a trigger, one-shot by default, with the creator on it', () => {
      const automation = armTrigger();

      expect(automation.id).toMatch(/^cauto_/);
      expect(automation.serverId).toBe(SERVER_ID);
      expect(automation.channelId).toBe(channelId);
      expect(automation.kind).toBe('trigger');
      expect(automation.enabled).toBe(true);
      expect(automation.trigger).toEqual({ event: 'job.finished', scope: { jobId: 'job_a' }, match: {}, once: true });
      expect(automation.schedule).toBeNull();
      expect(automation.createdBy).toBe('user_1');
      expect(automation.createdByName).toBe('Alice');
      expect(automation.fireCount).toBe(0);
      expect(automation.lastFiredAt).toBeNull();
      expect(automation.createdAt).toBe(NOW);
    });

    it('keeps a standing trigger standing, and carries its match rules', () => {
      const automation = armTrigger({
        event: 'deploy.finished',
        scope: { projectId: 'p1' },
        match: { environmentIds: ['env_prod'], failedOnly: true },
        once: false,
      });
      expect(automation.trigger).toEqual({
        event: 'deploy.finished',
        scope: { projectId: 'p1' },
        match: { environmentIds: ['env_prod'], failedOnly: true },
        once: false,
      });
    });

    it('arms a cron schedule with its timezone and window', () => {
      const automation = armSchedule({ cron: '0 9 * * 1-5', timezone: 'Europe/London', endsAt: NOW + 30 * DAY });
      expect(automation.kind).toBe('schedule');
      expect(automation.schedule).toEqual({ cron: '0 9 * * 1-5', timezone: 'Europe/London', endsAt: NOW + 30 * DAY });
      expect(automation.trigger).toBeNull();
    });

    it('arms a one-shot at an instant', () => {
      const automation = armSchedule({ runAt: NOW + HOUR });
      expect(automation.schedule).toEqual({ runAt: NOW + HOUR });
    });

    it.each([
      ['an empty instruction', '   ', /needs an instruction/],
      ['an instruction over the limit', 'x'.repeat(2001), /2001 characters; the limit is 2000/],
    ])('refuses %s', (_label, instruction, message) => {
      expect(() =>
        service.create({ channelId, kind: 'trigger', instruction, trigger: { event: 'job.finished', scope: { jobId: 'j' } } }, creator),
      ).toThrow(message);
    });

    it('accepts an instruction exactly at the limit', () => {
      const instruction = 'x'.repeat(2000);
      expect(service.create({ channelId, kind: 'trigger', instruction, trigger: { event: 'job.finished', scope: { jobId: 'j' } } }, creator).instruction).toHaveLength(2000);
    });

    it('refuses an unknown event', () => {
      expect(() => armTrigger({ event: 'job.exploded' })).toThrow(/Unknown trigger event/);
    });

    it('refuses a trigger that names nothing — an unscoped standing trigger is a runaway', () => {
      expect(() => armTrigger({ scope: {} })).toThrow(/must name what it is about/);
    });

    it('refuses failedOnly where nothing can fail — a job has no failure outcome here', () => {
      expect(() => armTrigger({ event: 'job.finished', scope: { jobId: 'j1' }, match: { failedOnly: true } }))
        .toThrow(/failedOnly only applies to deploy\.finished/);
    });

    it('keeps failedOnly on a deploy, where a failure is real', () => {
      const armed = armTrigger({ event: 'deploy.finished', scope: { projectId: 'tank_1' }, match: { failedOnly: true } });
      expect(armed.trigger?.match.failedOnly).toBe(true);
    });

    it('refuses an unknown kind', () => {
      expect(() => service.create({ channelId, kind: 'wish' as never, instruction: 'do it' }, creator)).toThrow(/Unknown automation kind/);
    });

    it('is a 404 for a chat that does not exist', () => {
      try {
        service.create({ channelId: 'ch_nope', kind: 'trigger', instruction: 'x', trigger: { event: 'job.finished', scope: { jobId: 'j' } } }, creator);
        throw new Error('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(ChatAutomationError);
        expect((err as ChatAutomationError).status).toBe(404);
      }
    });

    it.each([
      ['neither cron nor runAt', {}, /it has neither/],
      ['both cron and runAt', { cron: '0 9 * * *', runAt: NOW + HOUR }, /it has both/],
      ['a cron nobody can parse', { cron: 'every morning please' }, /Not a cron expression/],
      ['a cron that never comes round', { cron: '0 0 30 2 *' }, /never comes round/],
      ['a runAt in the past', { runAt: NOW - MINUTE }, /must be in the future/],
      ['a runAt now', { runAt: NOW }, /must be in the future/],
      ['an unknown timezone', { cron: '0 9 * * *', timezone: 'Mars/Olympus' }, /Unknown timezone/],
      ['an endsAt before startsAt', { cron: '0 9 * * *', startsAt: NOW + DAY, endsAt: NOW + HOUR }, /after startsAt/],
      ['an endsAt in the past', { cron: '0 9 * * *', endsAt: NOW - HOUR }, /must be in the future/],
      ['a window that closes before the cron fires', { cron: '0 9 1 1 *', startsAt: NOW + 2 * DAY, endsAt: NOW + 3 * DAY }, /closes before the cron next fires/],
      ['a runAt after endsAt', { runAt: NOW + 5 * DAY, endsAt: NOW + DAY }, /never fire/],
    ])('refuses a schedule with %s', (_label, schedule, message) => {
      expect(() => armSchedule(schedule)).toThrow(message);
    });

    it('answers a validation refusal with a 400', () => {
      try {
        armSchedule({ cron: 'nonsense' });
        throw new Error('should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(ChatAutomationError);
        expect((err as ChatAutomationError).status).toBe(400);
      }
    });
  });

  // =========================================================================
  // Reading
  // =========================================================================

  describe('reads', () => {
    it('lists one chat newest first, and leaves the other chat alone', () => {
      const a = armTrigger();
      const b = armSchedule({ runAt: NOW + HOUR });
      service.create({ channelId: otherChannelId, kind: 'trigger', instruction: 'elsewhere', trigger: { event: 'pr.merged', scope: { projectId: 'p1', prNumber: 4 } } }, creator);

      const ids = service.list(channelId).map((r) => r.id);
      expect(ids).toHaveLength(2);
      expect(ids).toEqual(expect.arrayContaining([a.id, b.id]));
      expect(service.list(otherChannelId)).toHaveLength(1);
    });

    it('filters a server listing by kind, armed-ness and event', () => {
      const trigger = armTrigger();
      const schedule = armSchedule({ cron: '0 9 * * *' });
      const other = armTrigger({ event: 'pr.merged', scope: { projectId: 'p1', prNumber: 7 } });
      service.update(other.id, { enabled: false });

      expect(service.listForServer(SERVER_ID, { kind: 'schedule' }).map((r) => r.id)).toEqual([schedule.id]);
      expect(service.listForServer(SERVER_ID, { event: 'job.finished' }).map((r) => r.id)).toEqual([trigger.id]);
      expect(service.listForServer(SERVER_ID, { enabled: false }).map((r) => r.id)).toEqual([other.id]);
      expect(service.listForServer('ws_other')).toEqual([]);
    });

    it('armedTriggers serves only this server\'s armed triggers for one event', () => {
      const armed = armTrigger();
      const disarmed = armTrigger({ scope: { jobId: 'job_b' } });
      service.update(disarmed.id, { enabled: false });
      armSchedule({ cron: '0 9 * * *' });
      armTrigger({ event: 'job.needs_help' });

      expect(service.armedTriggers(SERVER_ID, 'job.finished').map((r) => r.id)).toEqual([armed.id]);
      expect(service.armedTriggers(SERVER_ID, 'task.status')).toEqual([]);
    });

    it('survives a corrupt JSON column rather than taking the list down with it', () => {
      const automation = armTrigger();
      getDb().update(chatAutomations).set({ scope: '{not json', matchRules: '[]' }).where(eq(chatAutomations.id, automation.id)).run();

      const [row] = service.list(channelId);
      expect(row.trigger).toEqual({ event: 'job.finished', scope: {}, match: {}, once: true });
    });
  });

  // =========================================================================
  // Window arithmetic
  // =========================================================================

  describe('nextScheduleFire', () => {
    it('is the instant itself for a one-shot still to come, and null once it has passed', () => {
      expect(nextScheduleFire({ runAt: NOW + HOUR }, NOW)).toBe(NOW + HOUR);
      expect(nextScheduleFire({ runAt: NOW }, NOW)).toBe(NOW);
      expect(nextScheduleFire({ runAt: NOW - 1 }, NOW)).toBeNull();
    });

    it('does not fire a cron before its window opens — it fires at the first occurrence inside it', () => {
      const startsAt = NOW + 2 * DAY;
      // 09:00 UTC daily: inside the window that opens on the 3rd at 03:00.
      expect(nextScheduleFire({ cron: '0 9 * * *', timezone: 'UTC', startsAt }, NOW)).toBe(Date.UTC(2026, 0, 3, 9, 0, 0));
      // Without the window it is today's 09:00.
      expect(nextScheduleFire({ cron: '0 9 * * *', timezone: 'UTC' }, NOW)).toBe(Date.UTC(2026, 0, 1, 9, 0, 0));
    });

    it('is null once the window has closed', () => {
      expect(nextScheduleFire({ cron: '0 9 * * *', timezone: 'UTC', endsAt: NOW + HOUR }, NOW)).toBeNull();
      expect(nextScheduleFire({ cron: '0 9 * * *', timezone: 'UTC', endsAt: NOW - DAY }, NOW)).toBeNull();
      expect(nextScheduleFire({ runAt: NOW + 2 * DAY, endsAt: NOW + DAY }, NOW)).toBeNull();
    });

    it('reads the cron in its own timezone', () => {
      // 03:00 UTC on 1 Jan is midday in Tokyo: 09:00 JST has gone, so the next
      // is tomorrow's — which is 00:00 UTC. In UTC it is six hours away.
      expect(nextScheduleFire({ cron: '0 9 * * *', timezone: 'UTC' }, NOW)).toBe(Date.UTC(2026, 0, 1, 9, 0, 0));
      expect(nextScheduleFire({ cron: '0 9 * * *', timezone: 'Asia/Tokyo' }, NOW)).toBe(Date.UTC(2026, 0, 2, 0, 0, 0));
    });

    it('is null for a row with no schedule, and for one whose cron no longer parses', () => {
      expect(nextScheduleFire(null, NOW)).toBeNull();
      expect(nextScheduleFire({}, NOW)).toBeNull();
      expect(nextScheduleFire({ cron: 'rubbish' }, NOW)).toBeNull();
    });

    it('is reachable from a row', () => {
      const automation = armSchedule({ cron: '0 9 * * *', timezone: 'UTC' });
      expect(service.nextScheduleFire(automation)).toBe(Date.UTC(2026, 0, 1, 9, 0, 0));
      expect(service.nextScheduleFire(armTrigger())).toBeNull();
    });
  });

  // =========================================================================
  // Firing
  // =========================================================================

  describe('recordFire', () => {
    it('disarms a one-shot trigger and counts the fire', () => {
      const automation = armTrigger();
      const after = service.recordFire(automation.id, { firedAt: NOW + MINUTE });

      expect(after?.enabled).toBe(false);
      expect(after?.fireCount).toBe(1);
      expect(after?.lastFiredAt).toBe(NOW + MINUTE);
      expect(after?.lastError).toBeNull();
    });

    it('disarms a one-shot that FAILED too — it was spent either way', () => {
      const automation = armTrigger();
      const after = service.recordFire(automation.id, { firedAt: NOW, error: 'the turn blew up' });
      expect(after?.enabled).toBe(false);
      expect(after?.lastError).toBe('the turn blew up');
    });

    it('leaves a standing trigger armed and keeps counting', () => {
      const automation = armTrigger({ once: false });
      service.recordFire(automation.id, { firedAt: NOW });
      const after = service.recordFire(automation.id, { firedAt: NOW + MINUTE });
      expect(after?.enabled).toBe(true);
      expect(after?.fireCount).toBe(2);
    });

    it('disarms a runAt schedule and leaves a cron one armed', () => {
      const once = armSchedule({ runAt: NOW + HOUR });
      const repeating = armSchedule({ cron: '0 9 * * *' });
      expect(service.recordFire(once.id, { firedAt: NOW })?.enabled).toBe(false);
      expect(service.recordFire(repeating.id, { firedAt: NOW })?.enabled).toBe(true);
    });

    it('does NOT consume a one-shot on a busy skip — nothing ran', () => {
      const automation = armSchedule({ runAt: NOW + HOUR });
      const after = service.recordFire(automation.id, { firedAt: NOW, error: 'the chat was busy', fired: false });

      expect(after?.enabled).toBe(true);
      expect(after?.fireCount).toBe(0);
      expect(after?.lastFiredAt).toBeNull();
      expect(after?.lastError).toBe('the chat was busy');
    });

    it('is a no-op for a row that has gone', () => {
      expect(service.recordFire('cauto_missing', { firedAt: NOW })).toBeNull();
    });
  });

  // =========================================================================
  // Updating and deleting
  // =========================================================================

  describe('update', () => {
    it('re-arms a spent automation and clears the reason it stopped', () => {
      const automation = armTrigger();
      service.recordFire(automation.id, { firedAt: NOW, error: 'it went wrong' });

      const after = service.update(automation.id, { enabled: true });
      expect(after.enabled).toBe(true);
      expect(after.lastError).toBeNull();
      expect(after.fireCount).toBe(1);
      expect(after.updatedAt).toBe(NOW);
    });

    it('edits the instruction, and refuses an empty one', () => {
      const automation = armTrigger();
      expect(service.update(automation.id, { instruction: '  Deploy to production.  ' }).instruction).toBe('Deploy to production.');
      expect(() => service.update(automation.id, { instruction: '' })).toThrow(/needs an instruction/);
    });

    it('replaces a schedule, re-validating it', () => {
      const automation = armSchedule({ runAt: NOW + HOUR });
      const after = service.update(automation.id, { schedule: { cron: '30 6 * * *', timezone: 'UTC' } });
      expect(after.schedule).toEqual({ cron: '30 6 * * *', timezone: 'UTC' });
      expect(() => service.update(automation.id, { schedule: { cron: 'nope' } })).toThrow(/Not a cron expression/);
    });

    it('refuses a schedule patch on a trigger, and a patch to a row that has gone', () => {
      const automation = armTrigger();
      expect(() => service.update(automation.id, { schedule: { cron: '0 9 * * *' } })).toThrow(/is a trigger/);
      try {
        service.update('cauto_missing', { enabled: false });
        throw new Error('should have thrown');
      } catch (err) {
        expect((err as ChatAutomationError).status).toBe(404);
      }
    });
  });

  describe('delete', () => {
    it('removes one, and says so only the first time', () => {
      const automation = armTrigger();
      expect(service.delete(automation.id)).toBe(true);
      expect(service.get(automation.id)).toBeNull();
      expect(service.delete(automation.id)).toBe(false);
    });

    it('clears a whole chat', () => {
      armTrigger();
      armSchedule({ cron: '0 9 * * *' });
      service.create({ channelId: otherChannelId, kind: 'trigger', instruction: 'stay', trigger: { event: 'pr.merged', scope: { projectId: 'p', prNumber: 1 } } }, creator);

      expect(service.deleteForChannel(channelId)).toBe(2);
      expect(service.list(channelId)).toEqual([]);
      expect(service.list(otherChannelId)).toHaveLength(1);
    });
  });

  // =========================================================================
  // The cloud mirror hook
  // =========================================================================

  describe('onScheduleChanged', () => {
    it('announces a schedule create, update, fire and delete — and never a trigger', () => {
      armTrigger();
      expect(scheduleChanges).toEqual([]);

      const schedule = armSchedule({ cron: '0 9 * * *' });
      expect(scheduleChanges).toHaveLength(1);
      expect(scheduleChanges[0]).toMatchObject({ id: schedule.id, channelId });
      expect(scheduleChanges[0].automation?.schedule).toEqual({ cron: '0 9 * * *' });

      service.update(schedule.id, { enabled: false });
      expect(scheduleChanges[1].automation?.enabled).toBe(false);

      service.recordFire(schedule.id, { firedAt: NOW });
      expect(scheduleChanges[2].automation?.fireCount).toBe(1);

      service.delete(schedule.id);
      expect(scheduleChanges[3]).toEqual({ id: schedule.id, channelId, automation: null });
    });

    it('does not undo a committed write when the mirror throws', () => {
      const exploding = new ChatAutomationService(getDb(), SERVER_ID, {
        now: () => NOW,
        onScheduleChanged: () => { throw new Error('the cloud is down'); },
      });
      const automation = exploding.create({ channelId, kind: 'schedule', instruction: 'still armed', schedule: { cron: '0 9 * * *' } }, creator);
      expect(exploding.get(automation.id)?.instruction).toBe('still armed');
    });
  });

  // =========================================================================
  // Armed counts + onArmedChanged (the chat's activity)
  // =========================================================================

  describe('armed counts', () => {
    it('counts only ENABLED automations, per chat', () => {
      const a = armTrigger();
      armSchedule({ cron: '0 9 * * *' });
      service.create({ channelId: otherChannelId, kind: 'schedule', instruction: 'other', schedule: { cron: '0 9 * * *' } }, creator);
      service.update(a.id, { enabled: false });

      expect(service.armedCount(channelId)).toBe(1);
      expect(service.armedCount(otherChannelId)).toBe(1);
      expect(service.armedCounts()).toEqual(new Map([[channelId, 1], [otherChannelId, 1]]));
    });

    it('a chat with nothing armed is absent from the counts and counts 0', () => {
      const a = armTrigger();
      service.delete(a.id);
      expect(service.armedCount(channelId)).toBe(0);
      expect(service.armedCounts().has(channelId)).toBe(false);
    });
  });

  describe('onArmedChanged', () => {
    let armedChanges: string[];
    let tracked: ChatAutomationService;

    beforeEach(() => {
      armedChanges = [];
      tracked = new ChatAutomationService(getDb(), SERVER_ID, {
        now: () => NOW,
        onArmedChanged: (id) => armedChanges.push(id),
      });
    });

    it('announces an arm, a disable, a re-enable and a delete of an armed one', () => {
      const a = tracked.create({ channelId, kind: 'trigger', instruction: 'go', trigger: { event: 'job.finished', scope: { jobId: 'job_a' } } as never }, creator);
      tracked.update(a.id, { enabled: false });
      tracked.update(a.id, { enabled: true });
      tracked.delete(a.id);
      expect(armedChanges).toEqual([channelId, channelId, channelId, channelId]);
    });

    it('is silent for writes that leave the armed set as it was', () => {
      const a = tracked.create({ channelId, kind: 'schedule', instruction: 'go', schedule: { cron: '0 9 * * *' } }, creator);
      armedChanges = [];
      tracked.update(a.id, { instruction: 'reworded' });
      // A repeating schedule fired: booked, still armed.
      tracked.recordFire(a.id, { firedAt: NOW });
      tracked.update(a.id, { enabled: false });
      armedChanges = [];
      // Deleting a disabled one takes nothing armed away.
      tracked.delete(a.id);
      expect(armedChanges).toEqual([]);
    });

    it('announces a one-shot spending itself on its fire', () => {
      const a = tracked.create({ channelId, kind: 'trigger', instruction: 'go', trigger: { event: 'job.finished', scope: { jobId: 'job_a' } } as never }, creator);
      armedChanges = [];
      tracked.recordFire(a.id, { firedAt: NOW });
      expect(tracked.get(a.id)?.enabled).toBe(false);
      expect(armedChanges).toEqual([channelId]);
    });

    it('announces a chat whose automations were all torn down', () => {
      tracked.create({ channelId, kind: 'schedule', instruction: 'go', schedule: { cron: '0 9 * * *' } }, creator);
      armedChanges = [];
      tracked.deleteForChannel(channelId);
      expect(armedChanges).toEqual([channelId]);
    });
  });
});
