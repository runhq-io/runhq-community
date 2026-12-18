import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../../../db/index.js';
import { localCronSchedules } from '../../../db/schema.js';
import {
  LocalScheduler,
  resolveSchedule,
  fireThrough,
  ScheduleValidationError,
  type SchedulerClock,
  type ScheduleFireHandler,
} from './LocalScheduler.js';
import type { ScheduledFire } from '../../contracts.js';
import type { CronFireOutcome, CronFireRequest } from '../../../workflow/cronFire.js';

/** A deterministic clock: timers run only when the test advances time. */
class FakeClock implements SchedulerClock {
  private timers: Array<{ id: number; at: number; fn: () => void }> = [];
  private seq = 0;
  constructor(public t: number) {}
  now(): number { return this.t; }
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + ms, fn });
    return id;
  }
  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((x) => x.id !== handle);
  }
  pending(): number { return this.timers.length; }
  /** Move time forward, running every timer that comes due on the way (and letting its tick settle). */
  async advanceTo(target: number, schedulers: LocalScheduler[]): Promise<void> {
    for (;;) {
      await Promise.all(schedulers.map((s) => s.flush()));
      this.timers.sort((a, b) => a.at - b.at);
      const next = this.timers[0];
      if (!next || next.at > target) break;
      this.timers.shift();
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = target;
    await Promise.all(schedulers.map((s) => s.flush()));
  }
}

const T0 = Date.parse('2026-01-05T08:00:00.000Z'); // a Monday
const MIN = 60_000;
const HOUR = 60 * MIN;

function recorder(outcome: CronFireOutcome = { status: 'accepted' }) {
  const fires: ScheduledFire[] = [];
  const handler: ScheduleFireHandler = async (f) => { fires.push(f); return outcome; };
  return { fires, handler };
}

describe('LocalScheduler', () => {
  let clock: FakeClock;
  const live: LocalScheduler[] = [];
  const make = (c: SchedulerClock = clock) => {
    const s = new LocalScheduler({ db: getDb(), clock: c });
    live.push(s);
    return s;
  };

  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
    clock = new FakeClock(T0);
  });
  afterEach(async () => {
    for (const s of live.splice(0)) await s.stop();
    closeDb();
  });

  it('fires a repeating cron at each occurrence and advances next_fire_at', async () => {
    const s = make();
    const { fires, handler } = recorder();
    s.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 3, [{ triggerNodeId: 'tc', schedule: '0 * * * *' }]);
    expect(s.list()[0].nextFireAt).toBe(T0 + HOUR);
    s.start(handler);

    await clock.advanceTo(T0 + HOUR - 1, [s]);
    expect(fires).toHaveLength(0);

    await clock.advanceTo(T0 + 3 * HOUR, [s]);
    expect(fires.map((f) => f.scheduledFor)).toEqual([
      new Date(T0 + HOUR).toISOString(),
      new Date(T0 + 2 * HOUR).toISOString(),
      new Date(T0 + 3 * HOUR).toISOString(),
    ]);
    expect(fires[0]).toMatchObject({ owner: { kind: 'agent', agentId: 'ag_1' }, triggerNodeId: 'tc', workflowVersion: 3 });
    const row = s.list()[0];
    expect(row.nextFireAt).toBe(T0 + 4 * HOUR);
    expect(row.lastFiredAt).toBe(T0 + 3 * HOUR);
    expect(row.lastOutcome).toBe('accepted');
  });

  it('reads the cron in its timezone', () => {
    const s = make();
    // 09:00 in New York in January is 14:00 UTC.
    s.scheduleSync({ kind: 'job', jobId: 'job_1' }, 0, [{ triggerNodeId: 'tc', schedule: '0 9 * * *', timezone: 'America/New_York' }]);
    expect(new Date(s.list()[0].nextFireAt).toISOString()).toBe('2026-01-05T14:00:00.000Z');
  });

  it('fires a one-shot once, disables it, and an identical re-sync does not re-arm it', async () => {
    const s = make();
    const { fires, handler } = recorder();
    const owner = { kind: 'chat', channelId: 'ch_1' } as const;
    const once = [{ triggerNodeId: 'auto_1', runAt: new Date(T0 + 30 * MIN).toISOString(), oneShot: true as const }];
    s.scheduleSync(owner, 0, once);
    s.start(handler);

    await clock.advanceTo(T0 + 2 * HOUR, [s]);
    expect(fires).toHaveLength(1);
    expect(fires[0].scheduledFor).toBe(new Date(T0 + 30 * MIN).toISOString());
    expect(s.list()[0].enabled).toBe(false);

    s.scheduleSync(owner, 0, once);
    await clock.advanceTo(T0 + 4 * HOUR, [s]);
    expect(fires).toHaveLength(1);

    // A one-shot at a NEW instant is a new schedule.
    s.scheduleSync(owner, 0, [{ triggerNodeId: 'auto_1', runAt: new Date(T0 + 5 * HOUR).toISOString(), oneShot: true }]);
    await clock.advanceTo(T0 + 6 * HOUR, [s]);
    expect(fires).toHaveLength(2);
  });

  it('honours the window: nothing before startsAt (inclusive opening), disabled without a fire after endsAt', async () => {
    const s = make();
    const { fires, handler } = recorder();
    const startsAt = T0 + 2 * HOUR; // exactly on an occurrence
    const endsAt = T0 + 4 * HOUR + 30 * MIN;
    s.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 1, [{
      triggerNodeId: 'tc', schedule: '0 * * * *',
      startsAt: new Date(startsAt).toISOString(), endsAt: new Date(endsAt).toISOString(),
    }]);
    expect(s.list()[0].nextFireAt).toBe(startsAt);
    s.start(handler);

    await clock.advanceTo(T0 + 10 * HOUR, [s]);
    expect(fires.map((f) => Date.parse(f.scheduledFor))).toEqual([startsAt, T0 + 3 * HOUR, T0 + 4 * HOUR]);
    const row = s.list()[0];
    expect(row.enabled).toBe(false);
    expect(row.lastOutcome).toBe('window_closed');
  });

  it('catches up ONCE for occurrences missed while the server was down', async () => {
    const before = make();
    const { handler: h1 } = recorder();
    before.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 1, [{ triggerNodeId: 'tc', schedule: '0 * * * *' }]);
    before.scheduleSync({ kind: 'chat', channelId: 'ch_1' }, 0, [
      { triggerNodeId: 'remind', runAt: new Date(T0 + 90 * MIN).toISOString(), oneShot: true },
    ]);
    before.start(h1);
    await before.stop(); // the server goes down

    // Ten hours later, a new process boots on the same database.
    clock.t = T0 + 10 * HOUR + 5 * MIN;
    const after = make();
    const { fires, handler } = recorder();
    after.start(handler);
    await after.flush();

    expect(fires).toHaveLength(2);
    const cron = fires.find((f) => f.triggerNodeId === 'tc')!;
    expect(cron.scheduledFor).toBe(new Date(T0 + HOUR).toISOString()); // the first missed occurrence
    const oneShot = fires.find((f) => f.triggerNodeId === 'remind')!;
    expect(oneShot.scheduledFor).toBe(new Date(T0 + 90 * MIN).toISOString());
    // Next occurrence from NOW, not from the missed one.
    expect(after.list({ kind: 'agent', agentId: 'ag_1' })[0].nextFireAt).toBe(T0 + 11 * HOUR);

    await clock.advanceTo(T0 + 11 * HOUR, [after]);
    expect(fires).toHaveLength(3);
  });

  it('a boot-time re-sync of an unchanged schedule keeps its pending catch-up', async () => {
    const first = make();
    first.scheduleSync({ kind: 'chat', channelId: 'ch_1' }, 0, [{ triggerNodeId: 'daily', schedule: '0 9 * * *' }]);
    const due = first.list()[0].nextFireAt; // 09:00Z on T0's day

    clock.t = due + 3 * HOUR; // down over the fire
    const after = make();
    // The boot mirror re-syncs every chat before the scheduler starts.
    after.scheduleSync({ kind: 'chat', channelId: 'ch_1' }, 0, [{ triggerNodeId: 'daily', schedule: '0 9 * * *' }]);
    expect(after.list()[0].nextFireAt).toBe(due);

    const { fires, handler } = recorder();
    after.start(handler);
    await after.flush();
    expect(fires.map((f) => Date.parse(f.scheduledFor))).toEqual([due]);
  });

  it('a changed definition starts over from its own first fire', () => {
    const s = make();
    s.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 1, [{ triggerNodeId: 'tc', schedule: '0 * * * *' }]);
    s.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 2, [{ triggerNodeId: 'tc', schedule: '30 * * * *' }]);
    const [row] = s.list();
    expect(row.nextFireAt).toBe(T0 + 30 * MIN);
    expect(row.workflowVersion).toBe(2);
  });

  it('never fires one occurrence twice when a restart lands between claim and dispatch', async () => {
    // Not tracked for stop(): process A "dies" with its dispatch still pending.
    const a = new LocalScheduler({ db: getDb(), clock });
    a.scheduleSync({ kind: 'job', jobId: 'job_1' }, 0, [{ triggerNodeId: 'tc', schedule: '0 * * * *' }]);
    const fired: string[] = [];
    // Process A claims the fire, then dies before its handler finishes.
    a.start(async (f) => { fired.push(`a@${f.scheduledFor}`); return new Promise<CronFireOutcome>(() => {}); });
    clock.t = T0 + HOUR;
    void a.tick();
    await Promise.resolve();
    expect(fired).toEqual([`a@${new Date(T0 + HOUR).toISOString()}`]);

    // Process B boots on the same database at the same instant.
    const b = new LocalScheduler({ db: getDb(), clock });
    const { fires, handler } = recorder();
    b.start(handler);
    await b.flush();
    expect(fires).toHaveLength(0);
    expect(b.list()[0].nextFireAt).toBe(T0 + 2 * HOUR);
    await b.stop();
  });

  it('two schedulers on one database claim each occurrence exactly once', async () => {
    const a = make();
    const b = make();
    a.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 0, [{ triggerNodeId: 'tc', schedule: '*/5 * * * *' }]);
    const ra = recorder();
    const rb = recorder();
    a.start(ra.handler);
    b.start(rb.handler);
    await clock.advanceTo(T0 + HOUR, [a, b]);
    const all = [...ra.fires, ...rb.fires].map((f) => f.scheduledFor).sort();
    expect(all).toHaveLength(12);
    expect(new Set(all).size).toBe(12);
  });

  it('replaces an owner\'s whole set, and leaves other owners alone', () => {
    const s = make();
    s.scheduleSync({ kind: 'chat', channelId: 'ch_1' }, 0, [
      { triggerNodeId: 'a', schedule: '0 * * * *' },
      { triggerNodeId: 'b', schedule: '0 * * * *' },
    ]);
    s.scheduleSync({ kind: 'chat', channelId: 'ch_2' }, 0, [{ triggerNodeId: 'a', schedule: '0 * * * *' }]);
    s.scheduleSync({ kind: 'chat', channelId: 'ch_1' }, 0, [{ triggerNodeId: 'b', schedule: '0 * * * *' }]);
    expect(s.list({ kind: 'chat', channelId: 'ch_1' }).map((r) => r.triggerNodeId)).toEqual(['b']);
    expect(s.list({ kind: 'chat', channelId: 'ch_2' })).toHaveLength(1);
    s.scheduleSync({ kind: 'chat', channelId: 'ch_1' }, 0, []);
    expect(s.list({ kind: 'chat', channelId: 'ch_1' })).toHaveLength(0);
  });

  it('rejects an unschedulable payload whole, keeping the owner\'s previous schedules', () => {
    const s = make();
    const owner = { kind: 'agent', agentId: 'ag_1' } as const;
    s.scheduleSync(owner, 1, [{ triggerNodeId: 'tc', schedule: '0 * * * *' }]);
    s.scheduleSync(owner, 2, [
      { triggerNodeId: 'ok', schedule: '0 * * * *' },
      { triggerNodeId: 'bad', schedule: 'not a cron' },
    ]);
    expect(s.list(owner).map((r) => [r.triggerNodeId, r.workflowVersion])).toEqual([['tc', 1]]);
  });

  it('disables a schedule whose owner no longer exists; a skip keeps it armed', async () => {
    const s = make();
    s.scheduleSync({ kind: 'job', jobId: 'gone' }, 0, [{ triggerNodeId: 'tc', schedule: '0 * * * *' }]);
    s.scheduleSync({ kind: 'job', jobId: 'busy' }, 0, [{ triggerNodeId: 'tc', schedule: '0 * * * *' }]);
    s.start(async (f) => (f.owner.kind === 'job' && f.owner.jobId === 'gone'
      ? { status: 'not_found', message: 'job not found' }
      : { status: 'skipped', reason: 'active_run' }));
    await clock.advanceTo(T0 + HOUR, [s]);
    const gone = s.list({ kind: 'job', jobId: 'gone' })[0];
    const busy = s.list({ kind: 'job', jobId: 'busy' })[0];
    expect(gone.enabled).toBe(false);
    expect(gone.lastOutcome).toBe('not_found: job not found');
    expect(busy.enabled).toBe(true);
    expect(busy.lastOutcome).toBe('skipped: active_run');
  });

  it('a handler that throws is recorded and does not stop the scheduler', async () => {
    const s = make();
    s.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 0, [{ triggerNodeId: 'tc', schedule: '0 * * * *' }]);
    let n = 0;
    s.start(async () => { n++; throw new Error('boom'); });
    await clock.advanceTo(T0 + 2 * HOUR, [s]);
    expect(n).toBe(2);
    expect(s.list()[0].lastOutcome).toBe('error: boom');
  });

  it('never sleeps longer than maxSleepMs, so a wall-clock jump is noticed', async () => {
    const s = make();
    s.start(recorder().handler);
    await s.flush();
    expect(clock.pending()).toBe(1);
    const { fires, handler } = recorder();
    await s.stop();
    const s2 = make();
    s2.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 0, [{ triggerNodeId: 'tc', schedule: '0 0 1 1 *' }]);
    s2.start(handler);
    await s2.flush();
    // The clock jumps a year forward; the capped timer wakes within a minute.
    clock.t = Date.parse('2027-01-01T00:00:30.000Z');
    await clock.advanceTo(clock.t + MIN, [s2]);
    expect(fires).toHaveLength(1);
  });

  it('fireThrough delivers into the shared cron-fire handler with the occurrence as fireTime', async () => {
    const seen: CronFireRequest[] = [];
    const h = fireThrough(async (r) => { seen.push(r); return { status: 'accepted' }; });
    await h({ owner: { kind: 'project', projectId: 'p1' }, triggerNodeId: 'scheduled-deploy', scheduledFor: '2026-01-01T00:00:00.000Z', workflowVersion: 0 });
    expect(seen).toEqual([{ owner: { kind: 'project', projectId: 'p1' }, triggerNodeId: 'scheduled-deploy', fireTime: '2026-01-01T00:00:00.000Z' }]);
  });

  it('stores one row per (owner, trigger) — the table enforces it', () => {
    const s = make();
    s.scheduleSync({ kind: 'agent', agentId: 'ag_1' }, 0, [{ triggerNodeId: 'tc', schedule: '0 * * * *' }]);
    const [row] = getDb().select().from(localCronSchedules).all();
    expect(() => getDb().insert(localCronSchedules).values({ ...row, id: 'other' }).run()).toThrow(/UNIQUE/);
  });
});

describe('resolveSchedule', () => {
  const now = T0;
  it('rejects malformed schedules', () => {
    expect(() => resolveSchedule({ triggerNodeId: 'a', schedule: 'nope' }, now)).toThrow(ScheduleValidationError);
    expect(() => resolveSchedule({ triggerNodeId: 'a', schedule: '0 * * * *', timezone: 'Mars/Olympus' }, now)).toThrow(ScheduleValidationError);
    expect(() => resolveSchedule({ triggerNodeId: 'a', schedule: '0 * * * *', startsAt: '2026-02-01T00:00:00Z', endsAt: '2026-01-01T00:00:00Z' }, now)).toThrow(/endsAt precedes startsAt/);
    expect(() => resolveSchedule({ triggerNodeId: 'a', runAt: 'tomorrow', oneShot: true }, now)).toThrow(/not an ISO-8601 instant/);
    expect(() => resolveSchedule({ triggerNodeId: 'a', schedule: '0 0 31 2 *' }, now)).toThrow(ScheduleValidationError);
  });
  it('combines day-of-month and day-of-week with OR, as classic cron does', () => {
    // The 10th, or any Friday: Friday 2026-01-09 comes first.
    const d = resolveSchedule({ triggerNodeId: 'a', schedule: '0 0 10 * 5' }, now);
    expect(new Date(d.firstFireAt).toISOString()).toBe('2026-01-09T00:00:00.000Z');
  });
});
