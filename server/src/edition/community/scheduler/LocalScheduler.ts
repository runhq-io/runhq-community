/**
 * LocalScheduler — Community's `Scheduler`: cron triggers, chat schedules and
 * scheduled deploys held and fired in this process, persisted in the server's
 * SQLite database (`local_cron_schedules`).
 *
 * It is the in-process twin of the cloud scheduler (/be's
 * `WorkflowCronScheduler` + `/api/internal/cron-sync`), with the same row
 * semantics, and fires into the same handler the cloud's
 * `/api/internal/cron-fire` route uses (`workflow/cronFire.ts`):
 *
 *  - SYNC replaces an owner's whole set of schedules, atomically. A payload
 *    with one unschedulable row is rejected whole and leaves the owner's
 *    existing schedules as they were.
 *  - REPEATING rows carry a 5- (or 6-) field cron, an optional IANA timezone
 *    and an optional `startsAt`/`endsAt` window. Before the window opens a row
 *    is not due and is NOT advanced; once `endsAt` has passed it is disabled.
 *  - ONE-SHOT rows have no cron: `next_fire_at` is the instant, and the claim
 *    that fires the row disables it.
 *
 * ## Exactly-once claims
 *
 * A fire is CLAIMED before it is dispatched: one conditional UPDATE
 * (`WHERE id = ? AND enabled = 1 AND next_fire_at = <the due instant read>`)
 * advances the row to its next occurrence — or disables a one-shot — and only
 * a claim that changed the row is dispatched. So two ticks (or two processes
 * on one database) can never both fire one occurrence, and a restart between
 * claim and dispatch LOSES that fire rather than repeating it: for a scheduled
 * job, "it ran twice" is the worse failure.
 *
 * ## Catch-up policy (fires missed while the server was down)
 *
 * On `start()` the scheduler ticks at once. Every row whose fire came due
 * while nothing was running fires exactly ONCE, carrying its first missed due
 * time as `scheduledFor`; its next occurrence is then computed from now. A
 * server that was down over ten occurrences of an hourly schedule runs it
 * once, not ten times: N back-to-back runs of the same workflow are never what
 * a schedule meant, and every fire handler already treats a fire as "do the
 * thing now" (a busy owner skips). A one-shot that came due while down fires
 * once on boot. A window that closed while down disables its row without a
 * fire. This is also exactly what the cloud scheduler does after an outage.
 *
 * An unchanged schedule survives a re-sync with its timing intact: syncing a
 * definition identical to a stored row keeps that row's `next_fire_at` (so a
 * boot-time re-sync cannot erase a pending catch-up) and keeps a fired
 * one-shot fired.
 *
 * ## Timing
 *
 * One timer, armed for the earliest due row and never longer than
 * `maxSleepMs` (default 60 s), so a wall-clock jump or a laptop sleep is
 * noticed within a minute of waking.
 */
import { and, asc, eq, isNull, lte, or, sql } from 'drizzle-orm';
import { Cron } from 'croner';
import type { DrizzleDb } from '../../../db/index.js';
import { localCronSchedules, type LocalCronScheduleRow } from '../../../db/schema.js';
import type {
  ScheduledFire,
  Scheduler,
  ScheduleOwnerRef,
  WorkflowSchedule,
} from '../../contracts.js';
import type { CronFireHandler, CronFireOutcome } from '../../../workflow/cronFire.js';

/** Fire one claimed schedule. Resolves once the work has started or been declined. */
export type ScheduleFireHandler = (fire: ScheduledFire) => Promise<CronFireOutcome>;

/** Time, injectable so tests can drive the scheduler with a fake clock. */
export interface SchedulerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const systemClock: SchedulerClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    // Never keep the process alive just to wait for a schedule.
    (t as { unref?: () => void }).unref?.();
    return t;
  },
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface LocalSchedulerOptions {
  db: DrizzleDb;
  clock?: SchedulerClock;
  /** Longest the scheduler sleeps between looks at its table. Default 60 s. */
  maxSleepMs?: number;
  /** Most rows claimed per tick; a full batch ticks again at once. Default 100. */
  batchSize?: number;
}

export class ScheduleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScheduleValidationError';
  }
}

const DEFAULT_MAX_SLEEP_MS = 60_000;
const DEFAULT_BATCH_SIZE = 100;

type OwnerKind = ScheduleOwnerRef['kind'];

function ownerParts(owner: ScheduleOwnerRef): { kind: OwnerKind; id: string } {
  switch (owner.kind) {
    case 'agent': return { kind: 'agent', id: owner.agentId };
    case 'job': return { kind: 'job', id: owner.jobId };
    case 'chat': return { kind: 'chat', id: owner.channelId };
    case 'project': return { kind: 'project', id: owner.projectId };
  }
}

function ownerOf(kind: OwnerKind, id: string): ScheduleOwnerRef {
  switch (kind) {
    case 'agent': return { kind: 'agent', agentId: id };
    case 'job': return { kind: 'job', jobId: id };
    case 'chat': return { kind: 'chat', channelId: id };
    case 'project': return { kind: 'project', projectId: id };
  }
}

function rowId(kind: OwnerKind, id: string, triggerNodeId: string): string {
  return `lcron_${kind}_${id}_${triggerNodeId}`;
}

function parseInstant(value: string, field: string, triggerNodeId: string): number {
  const at = Date.parse(value);
  if (!Number.isFinite(at)) {
    throw new ScheduleValidationError(`schedule "${triggerNodeId}": ${field} "${value}" is not an ISO-8601 instant`);
  }
  return at;
}

function parseCron(schedule: string, timezone: string | null): Cron {
  // 5 fields, or 6 with seconds — what the cloud's cron-parser accepts.
  // Day-of-month and day-of-week combine with OR, as in every classic cron.
  return new Cron(schedule, { mode: '5-or-6-parts', ...(timezone ? { timezone } : {}) });
}

/** The first occurrence strictly after `after`, or null when the cron has none left. */
function nextOccurrence(schedule: string, timezone: string | null, after: number): number | null {
  const next = parseCron(schedule, timezone).nextRun(new Date(after));
  return next ? next.getTime() : null;
}

/** A schedule as it is stored: the definition half of a row. */
interface ScheduleDefinition {
  triggerNodeId: string;
  schedule: string | null;
  timezone: string | null;
  startsAt: number | null;
  endsAt: number | null;
  oneShot: boolean;
  /** For a one-shot, the instant; for a repeating row, its first occurrence. */
  firstFireAt: number;
}

/**
 * Validate one schedule and resolve its first fire — the same arithmetic as
 * the cloud's cron-sync: a one-shot's first fire is its instant; a repeating
 * row's is the first occurrence at or after the later of now and `startsAt`
 * (inclusive of the opening instant itself).
 */
export function resolveSchedule(s: WorkflowSchedule, now: number): ScheduleDefinition {
  if (!s.triggerNodeId) throw new ScheduleValidationError('a schedule needs a triggerNodeId');
  if (s.oneShot === true) {
    return {
      triggerNodeId: s.triggerNodeId,
      schedule: null,
      timezone: null,
      startsAt: null,
      endsAt: null,
      oneShot: true,
      firstFireAt: parseInstant(s.runAt, 'runAt', s.triggerNodeId),
    };
  }
  if (typeof s.schedule !== 'string' || !s.schedule.trim()) {
    throw new ScheduleValidationError(`schedule "${s.triggerNodeId}": a repeating schedule needs a cron expression`);
  }
  const startsAt = s.startsAt ? parseInstant(s.startsAt, 'startsAt', s.triggerNodeId) : null;
  const endsAt = s.endsAt ? parseInstant(s.endsAt, 'endsAt', s.triggerNodeId) : null;
  if (startsAt !== null && endsAt !== null && startsAt > endsAt) {
    throw new ScheduleValidationError(`schedule "${s.triggerNodeId}": endsAt precedes startsAt`);
  }
  const timezone = s.timezone ?? null;
  const from = startsAt !== null && startsAt > now ? startsAt - 1 : now;
  let first: number | null;
  try {
    first = nextOccurrence(s.schedule, timezone, from);
  } catch (err) {
    throw new ScheduleValidationError(
      `schedule "${s.triggerNodeId}": invalid cron "${s.schedule}"${timezone ? ` in ${timezone}` : ''}: ${(err as Error).message}`,
    );
  }
  if (first === null) {
    throw new ScheduleValidationError(`schedule "${s.triggerNodeId}": cron "${s.schedule}" never fires`);
  }
  return { triggerNodeId: s.triggerNodeId, schedule: s.schedule, timezone, startsAt, endsAt, oneShot: false, firstFireAt: first };
}

function sameDefinition(row: LocalCronScheduleRow, def: ScheduleDefinition): boolean {
  if (row.oneShot !== def.oneShot) return false;
  if (def.oneShot) {
    // A one-shot's instant is its definition. A fired one is disabled with its
    // instant still in next_fire_at.
    return row.nextFireAt === def.firstFireAt;
  }
  return row.schedule === def.schedule
    && (row.timezone ?? null) === def.timezone
    && (row.startsAt ?? null) === def.startsAt
    && (row.endsAt ?? null) === def.endsAt;
}

interface ClaimedFire {
  id: string;
  /** updated_at written by the claim — lets the outcome write tell the row was not re-synced since. */
  claimStamp: number;
  fire: ScheduledFire;
}

export class LocalScheduler implements Scheduler {
  private readonly db: DrizzleDb;
  private readonly clock: SchedulerClock;
  private readonly maxSleepMs: number;
  private readonly batchSize: number;

  private fireHandler: ScheduleFireHandler | null = null;
  private timer: unknown = null;
  private running: Promise<void> | null = null;
  private tickAgain = false;
  private stopped = false;
  /** Strictly increasing stamp for updated_at, so two writes in one millisecond still differ. */
  private lastStamp = 0;

  constructor(opts: LocalSchedulerOptions) {
    this.db = opts.db;
    this.clock = opts.clock ?? systemClock;
    this.maxSleepMs = opts.maxSleepMs ?? DEFAULT_MAX_SLEEP_MS;
    this.batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
  }

  // -------------------------------------------------------------------------
  // Scheduler
  // -------------------------------------------------------------------------

  scheduleSync(owner: ScheduleOwnerRef, workflowVersion: number, schedules: WorkflowSchedule[]): void {
    const { kind, id: ownerId } = ownerParts(owner);
    try {
      this.replace(kind, ownerId, workflowVersion, schedules);
    } catch (err) {
      // The contract: never throw into the owner's save path. The owner's
      // previous schedules stand, exactly as a rejected cloud sync leaves them.
      console.error(`[LocalScheduler] sync of ${kind}:${ownerId} rejected — its schedules were left as they were:`, err);
      return;
    }
    this.rearm();
  }

  /** Settles in-flight ticks (and their dispatches). Writes are synchronous, so nothing else is pending. */
  async flush(): Promise<void> {
    while (this.running) await this.running;
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  /**
   * Begin firing into `handler`. Ticks at once — that tick is the boot
   * catch-up (see the module comment) — and keeps a timer armed after it.
   */
  start(handler: ScheduleFireHandler): void {
    if (this.fireHandler) throw new Error('LocalScheduler already started');
    this.fireHandler = handler;
    this.stopped = false;
    void this.runTick();
  }

  /** Stop firing; resolves once an in-flight tick has finished. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.disarm();
    await this.flush();
    this.fireHandler = null;
  }

  /** Every stored schedule, optionally of one owner (for status surfaces and tests). */
  list(owner?: ScheduleOwnerRef): LocalCronScheduleRow[] {
    const q = this.db.select().from(localCronSchedules);
    if (!owner) return q.orderBy(asc(localCronSchedules.nextFireAt)).all();
    const { kind, id } = ownerParts(owner);
    return q
      .where(and(eq(localCronSchedules.ownerKind, kind), eq(localCronSchedules.ownerId, id)))
      .orderBy(asc(localCronSchedules.nextFireAt))
      .all();
  }

  /**
   * One pass: claim every due row, then dispatch the claims. Public for
   * tests; concurrent calls coalesce into the running pass plus one more.
   */
  tick(): Promise<void> {
    return this.runTick();
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private stamp(): number {
    this.lastStamp = Math.max(this.clock.now(), this.lastStamp + 1);
    return this.lastStamp;
  }

  private replace(kind: OwnerKind, ownerId: string, workflowVersion: number, schedules: WorkflowSchedule[]): void {
    if (!Number.isInteger(workflowVersion) || workflowVersion < 0) {
      throw new ScheduleValidationError(`workflowVersion must be a non-negative integer, got ${workflowVersion}`);
    }
    // Resolve (and reject) everything BEFORE touching the table: all or nothing.
    const now = this.clock.now();
    const defs = schedules.map((s) => resolveSchedule(s, now));
    const seen = new Set<string>();
    for (const d of defs) {
      if (seen.has(d.triggerNodeId)) throw new ScheduleValidationError(`schedule "${d.triggerNodeId}" appears twice`);
      seen.add(d.triggerNodeId);
    }

    const ownerWhere = and(eq(localCronSchedules.ownerKind, kind), eq(localCronSchedules.ownerId, ownerId));
    this.db.transaction((tx) => {
      const existing = new Map(
        tx.select().from(localCronSchedules).where(ownerWhere).all().map((r) => [r.triggerNodeId, r]),
      );
      tx.delete(localCronSchedules).where(ownerWhere).run();
      const stamp = this.stamp();
      for (const d of defs) {
        const prev = existing.get(d.triggerNodeId);
        const keep = prev && sameDefinition(prev, d) ? prev : null;
        tx.insert(localCronSchedules).values({
          id: rowId(kind, ownerId, d.triggerNodeId),
          ownerKind: kind,
          ownerId,
          triggerNodeId: d.triggerNodeId,
          workflowVersion,
          schedule: d.schedule,
          timezone: d.timezone,
          startsAt: d.startsAt,
          endsAt: d.endsAt,
          oneShot: d.oneShot,
          // An unchanged definition keeps its timing (a pending catch-up, a
          // fired one-shot); a new or changed one starts from its first fire.
          nextFireAt: keep ? keep.nextFireAt : d.firstFireAt,
          lastFiredAt: keep ? keep.lastFiredAt : null,
          lastOutcome: keep ? keep.lastOutcome : null,
          enabled: keep && d.oneShot ? keep.enabled : true,
          createdAt: prev ? prev.createdAt : stamp,
          updatedAt: stamp,
        }).run();
      }
    });
  }

  private runTick(): Promise<void> {
    if (this.running) {
      this.tickAgain = true;
      return this.running;
    }
    this.disarm();
    const pass = (async () => {
      try {
        do {
          this.tickAgain = false;
          if (!this.fireHandler || this.stopped) break;
          const claimed = this.claimDue(this.clock.now());
          await this.dispatchAll(claimed);
          if (claimed.length >= this.batchSize) this.tickAgain = true;
        } while (this.tickAgain && !this.stopped);
      } catch (err) {
        console.error('[LocalScheduler] tick failed:', err);
      } finally {
        this.running = null;
        this.rearm();
      }
    })();
    this.running = pass;
    return pass;
  }

  /**
   * Claim every due row, in one transaction. Settles each row's future in the
   * same statement that claims it: advanced to its next occurrence, or
   * disabled (a one-shot, a closed window, a cron that no longer parses).
   */
  private claimDue(now: number): ClaimedFire[] {
    const s = localCronSchedules;
    return this.db.transaction((tx) => {
      const due = tx.select().from(s).where(and(
        eq(s.enabled, true),
        or(
          // Window closed: claimed only to be switched off.
          lte(s.endsAt, now),
          // Due, and the window has opened (or there is none).
          and(lte(s.nextFireAt, now), or(isNull(s.startsAt), lte(s.startsAt, now))),
        ),
      )).orderBy(asc(s.nextFireAt)).limit(this.batchSize).all();

      const claimed: ClaimedFire[] = [];
      for (const row of due) {
        const stamp = this.stamp();
        // The compare-and-set every transition goes through: only the state we
        // read may be moved on. Zero changes = someone else already claimed it.
        const cas = and(eq(s.id, row.id), eq(s.enabled, true), eq(s.nextFireAt, row.nextFireAt));

        if (row.endsAt !== null && row.endsAt <= now) {
          tx.update(s).set({ enabled: false, lastOutcome: 'window_closed', updatedAt: stamp }).where(cas).run();
          continue;
        }

        let next: number | null = null;
        if (!row.oneShot) {
          try {
            next = nextOccurrence(row.schedule ?? '', row.timezone, now);
          } catch (err) {
            // Malformed (a hand-edited row, a croner upgrade): disable, so it
            // never blocks the queue, and do not fire it.
            console.error(`[LocalScheduler] disabling malformed schedule ${row.id}:`, err);
            tx.update(s).set({ enabled: false, lastOutcome: `invalid: ${(err as Error).message}`, updatedAt: stamp }).where(cas).run();
            continue;
          }
        }

        const set = row.oneShot || next === null
          // A one-shot disables in the claim itself; so does a cron with no
          // occurrence left (it has fired its last).
          ? { enabled: false, lastFiredAt: now, updatedAt: stamp }
          : { nextFireAt: next, lastFiredAt: now, updatedAt: stamp };
        const { changes } = tx.update(s).set(set).where(cas).run();
        if (changes !== 1) continue;

        claimed.push({
          id: row.id,
          claimStamp: stamp,
          fire: {
            owner: ownerOf(row.ownerKind, row.ownerId),
            triggerNodeId: row.triggerNodeId,
            // The occurrence this fire is FOR — on a catch-up, the first one
            // that was missed, not the moment the server came back.
            scheduledFor: new Date(row.nextFireAt).toISOString(),
            workflowVersion: row.workflowVersion,
          },
        });
      }
      return claimed;
    });
  }

  private async dispatchAll(claimed: ClaimedFire[]): Promise<void> {
    const handler = this.fireHandler;
    if (!handler || claimed.length === 0) return;
    // In parallel: a handler that is slow to answer must not hold the others.
    await Promise.allSettled(claimed.map(async (c) => {
      let outcome: CronFireOutcome;
      try {
        outcome = await handler(c.fire);
      } catch (err) {
        console.error(`[LocalScheduler] fire ${c.id} failed:`, err);
        this.recordOutcome(c, `error: ${(err as Error)?.message ?? String(err)}`, false);
        return;
      }
      switch (outcome.status) {
        case 'accepted':
          this.recordOutcome(c, 'accepted', false);
          break;
        case 'skipped':
          this.recordOutcome(c, `skipped: ${outcome.reason}`, false);
          break;
        case 'not_found':
          // The owner is gone from this server: the schedule can never fire
          // anything again. Disabled, not deleted — a re-sync by an owner that
          // does exist re-arms it.
          console.warn(`[LocalScheduler] disabling ${c.id}: ${outcome.message}`);
          this.recordOutcome(c, `not_found: ${outcome.message}`, true);
          break;
        case 'not_enabled':
          // This process lacks the subsystem; the schedule itself is sound.
          console.warn(`[LocalScheduler] ${c.id} could not fire: ${outcome.message}`);
          this.recordOutcome(c, `not_enabled: ${outcome.message}`, false);
          break;
      }
    }));
  }

  private recordOutcome(c: ClaimedFire, outcome: string, disable: boolean): void {
    const s = localCronSchedules;
    try {
      this.db.update(s)
        .set({ lastOutcome: outcome, ...(disable ? { enabled: false } : {}), updatedAt: this.stamp() })
        // Only the row as the claim left it: a re-sync since then replaced it.
        .where(and(eq(s.id, c.id), eq(s.updatedAt, c.claimStamp)))
        .run();
    } catch (err) {
      console.error(`[LocalScheduler] could not record the outcome of ${c.id}:`, err);
    }
  }

  private disarm(): void {
    if (this.timer !== null) {
      this.clock.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Arm the one timer for the earliest due row, capped at maxSleepMs. */
  private rearm(): void {
    if (!this.fireHandler || this.stopped || this.running) return;
    this.disarm();
    const s = localCronSchedules;
    const row = this.db
      .select({ next: sql<number | null>`min(max(${s.nextFireAt}, coalesce(${s.startsAt}, 0)))` })
      .from(s)
      .where(eq(s.enabled, true))
      .get();
    const now = this.clock.now();
    const next = row?.next ?? null;
    const delay = next === null ? this.maxSleepMs : Math.min(Math.max(next - now, 0), this.maxSleepMs);
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      void this.runTick();
    }, delay);
  }
}

/**
 * Fire a LocalScheduler into the shared cron-fire handler — the one the cloud's
 * `/api/internal/cron-fire` route runs — so a local fire and a cloud fire are
 * the same thing. The fire's `fireTime` is the occurrence it is for.
 */
export function fireThrough(handler: CronFireHandler): ScheduleFireHandler {
  return (fire) => handler({ owner: fire.owner, triggerNodeId: fire.triggerNodeId, fireTime: fire.scheduledFor });
}
