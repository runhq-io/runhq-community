/**
 * Chat automations — the store behind "wait for this, then act".
 *
 * An agent chat can arm automations: a TRIGGER that waits for something to
 * happen (a job finishing, a task reaching a status, a PR merging, a deploy
 * finishing) or a SCHEDULE that waits for a time (one instant, or a cron
 * inside an optional window). Both carry the instruction the agent is given
 * when they fire, and both fire the same way — an unattended turn in the chat
 * that armed them (see `ChatAutomationRunner`).
 *
 * This service is the ONLY writer of `chat_automations`, and it is where the
 * shape is enforced. SQLite CHECK constraints across a discriminated union
 * age badly, and the cron string has to be parsed (croner) before it is
 * stored anyway: an expression nobody can parse must be a 400 at the moment
 * it is armed, not a silent row that never fires.
 *
 * Schedules are NOT fired from here. A workspace machine suspends when idle,
 * so an in-process timer cannot fire a 9am post; the cloud mirrors the row and
 * wakes the machine. `onScheduleChanged` is the hook the wiring layer uses to
 * push that mirror — this file deliberately knows nothing about the cron sync
 * client.
 */

import { Cron } from 'croner';
import { and, count, eq } from 'drizzle-orm';
import { generateId } from '@runhq/server-shared';
import {
  CHAT_AUTOMATION_KINDS,
  CHAT_TRIGGER_EVENTS,
  type ChatAutomation,
  type ChatAutomationInput,
  type ChatAutomationKind,
  type ChatScheduleSpec,
  type ChatTriggerEvent,
  type ChatTriggerMatch,
  type ChatTriggerScope,
  type ChatTriggerSpec,
} from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import { chatAutomations, chatChannels, type ChatAutomationRow } from '../db/schema.js';

/** An instruction longer than this is a document, not a standing order. */
export const MAX_INSTRUCTION_CHARS = 2000;

/**
 * A refusal with the HTTP status the routes should answer with — the same
 * shape `DeployService` signals with, so a route can `catch` one thing and
 * return `err.status` without a table of its own.
 */
export class ChatAutomationError extends Error {
  constructor(message: string, readonly status: number = 400) {
    super(message);
    this.name = 'ChatAutomationError';
  }
}

/** Who armed it. Both fields may be null when the server runs without auth. */
export interface ChatAutomationCreator {
  userId: string | null;
  userName: string | null;
}

/**
 * A schedule row changed. `automation` is the row as it now stands, or null
 * when it was deleted — enough for the cloud mirror to be created, updated or
 * removed without a second read.
 */
export interface ChatAutomationScheduleChange {
  id: string;
  channelId: string;
  automation: ChatAutomation | null;
}

export interface ChatAutomationServiceOptions {
  /**
   * Fired after any create/update/delete of a SCHEDULE row, so the cloud cron
   * mirror can be pushed by the wiring layer. It runs AFTER the write is
   * committed: a mirror push that throws must not roll back a row the user
   * was told was saved, so the throw is logged and swallowed here.
   */
  onScheduleChanged?: (change: ChatAutomationScheduleChange) => void;
  /**
   * Fired after any write that may have changed how many automations a chat
   * has ARMED — an arm, an enable/disable, a delete, a one-shot spent — so
   * the chat's activity (`ChatActivityHub`) can be re-read and announced.
   * After the commit, and a throw is logged and swallowed, as above.
   */
  onArmedChanged?: (channelId: string) => void;
  /** Injectable clock — the tests drive the window arithmetic with it. */
  now?: () => number;
}

/** Filters for `listForServer`. Absent means "any". */
export interface ChatAutomationFilter {
  kind?: ChatAutomationKind;
  enabled?: boolean;
  event?: ChatTriggerEvent;
}

/** What `update` may change: the row's armed-ness, its words, and a schedule's timing. */
export interface ChatAutomationPatch {
  enabled?: boolean;
  instruction?: string;
  /** A whole new schedule, re-validated. Only meaningful on a schedule row. */
  schedule?: ChatScheduleSpec;
}

/** How a fire went. `fired: false` records the attempt WITHOUT consuming a one-shot. */
export interface ChatAutomationFireRecord {
  firedAt: number;
  /** Why it did not work, or null/absent when it did. */
  error?: string | null;
  /**
   * Did the automation actually take its turn? Default true. False is the
   * busy skip: the room was already running a turn, nothing ran, so the row
   * keeps its count and stays armed — only `lastError` records the miss.
   */
  fired?: boolean;
}

// ---------------------------------------------------------------------------
// Pure validation + window arithmetic (exported: tested directly)
// ---------------------------------------------------------------------------

/** A cron only needs to be parsed once to know whether it is a cron at all. */
function parseCron(expression: string, timezone: string | undefined): Cron {
  try {
    return new Cron(expression, timezone ? { timezone } : {});
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ChatAutomationError(`Not a cron expression: ${expression} (${detail})`);
  }
}

/** A zone croner cannot resolve is a zone the BE scheduler cannot resolve either. */
function assertTimezone(timezone: string): void {
  try {
    // Any valid pattern will do — this is the zone that is under test.
    new Cron('0 0 * * *', { timezone }).nextRun();
  } catch {
    throw new ChatAutomationError(`Unknown timezone: ${timezone}`);
  }
}

function finiteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ChatAutomationError(`${field} must be a number of epoch milliseconds`);
  }
  return Math.floor(value);
}

/**
 * The next instant this schedule fires at or after `from`, or null when there
 * is none left — the one-shot has passed, the window has closed, or the cron
 * has no occurrence inside it.
 *
 * Pure: the service method delegates here, and so do the tests.
 */
export function nextScheduleFire(schedule: ChatScheduleSpec | null | undefined, from: number): number | null {
  if (!schedule) return null;
  const { endsAt, startsAt } = schedule;

  if (schedule.runAt !== undefined && schedule.runAt !== null) {
    const at = schedule.runAt;
    if (at < from) return null;                       // already gone by
    if (endsAt !== undefined && at > endsAt) return null;   // outside its window
    if (startsAt !== undefined && at < startsAt) return null;
    return at;
  }

  if (!schedule.cron) return null;
  // The window opens at `startsAt`; before it, the cron does not fire at all.
  const base = Math.max(from, startsAt ?? from);
  if (endsAt !== undefined && base > endsAt) return null;

  let cron: Cron;
  try {
    cron = new Cron(schedule.cron, schedule.timezone ? { timezone: schedule.timezone } : {});
  } catch {
    // A row whose cron no longer parses (hand-edited, or a croner upgrade)
    // has no next fire — the caller disables it rather than crashing a tick.
    return null;
  }
  // croner's nextRun is STRICTLY after the date it is given; step back a
  // millisecond so an occurrence exactly at `base` counts.
  const next = cron.nextRun(new Date(base - 1));
  if (!next) return null;
  const at = next.getTime();
  if (endsAt !== undefined && at > endsAt) return null;
  return at;
}

/** The trigger half of an input, validated into the spec that gets stored. */
export function validateTrigger(raw: Partial<ChatTriggerSpec> | null | undefined): ChatTriggerSpec {
  if (!raw || typeof raw !== 'object') {
    throw new ChatAutomationError('A trigger needs an event and something to watch');
  }
  const event = raw.event;
  if (!event || !(CHAT_TRIGGER_EVENTS as readonly string[]).includes(event)) {
    throw new ChatAutomationError(`Unknown trigger event: ${String(event)}. One of: ${CHAT_TRIGGER_EVENTS.join(', ')}`);
  }

  const rawScope = (raw.scope ?? {}) as ChatTriggerScope;
  const scope: ChatTriggerScope = {};
  if (typeof rawScope.jobId === 'string' && rawScope.jobId) scope.jobId = rawScope.jobId;
  if (typeof rawScope.taskId === 'string' && rawScope.taskId) scope.taskId = rawScope.taskId;
  if (typeof rawScope.projectId === 'string' && rawScope.projectId) scope.projectId = rawScope.projectId;
  if (rawScope.prNumber !== undefined && rawScope.prNumber !== null) {
    const n = finiteNumber(rawScope.prNumber, 'prNumber');
    if (n <= 0) throw new ChatAutomationError('prNumber must be a positive pull request number');
    scope.prNumber = n;
  }
  // An unscoped standing trigger is a runaway, not a feature — `chatTriggerMatches`
  // refuses one, so arming one would store a row that can never fire.
  if (Object.keys(scope).length === 0) {
    throw new ChatAutomationError('A trigger must name what it is about: a jobId, taskId, projectId or prNumber');
  }

  const rawMatch = (raw.match ?? {}) as ChatTriggerMatch;
  const match: ChatTriggerMatch = {};
  const statuses = toStringArray(rawMatch.statuses);
  if (statuses.length) match.statuses = statuses;
  const environmentIds = toStringArray(rawMatch.environmentIds);
  if (environmentIds.length) match.environmentIds = environmentIds;
  if (rawMatch.failedOnly === true) {
    // `failedOnly` only means something where a FAILURE is part of the
    // vocabulary. A deploy record carries a real outcome; a job in this
    // workspace does not — `JobStatus` has no `failed` member, a job that ends
    // badly still lands on `completed`, and `job.error` is also set for
    // non-fatal warnings. So `failedOnly` on anything but a deploy would arm a
    // row that can never fire, which is refused here for the same reason an
    // unscoped trigger and a cron that never runs are.
    if (event !== 'deploy.finished') {
      throw new ChatAutomationError(
        `failedOnly only applies to deploy.finished — ${event} has no failure outcome to match, ` +
        'so the trigger could never fire. Drop failedOnly, or watch deploy.finished instead.',
      );
    }
    match.failedOnly = true;
  }

  return { event: event as ChatTriggerEvent, scope, match, once: raw.once !== false };
}

/** The schedule half of an input, validated into the spec that gets stored. */
export function validateSchedule(raw: ChatScheduleSpec | null | undefined, now: number): ChatScheduleSpec {
  if (!raw || typeof raw !== 'object') {
    throw new ChatAutomationError('A schedule needs a `cron` or a `runAt`');
  }

  const cron = typeof raw.cron === 'string' && raw.cron.trim() ? raw.cron.trim() : undefined;
  const hasRunAt = raw.runAt !== undefined && raw.runAt !== null;
  if (!cron && !hasRunAt) throw new ChatAutomationError('A schedule needs exactly one of `cron` or `runAt` — it has neither');
  if (cron && hasRunAt) throw new ChatAutomationError('A schedule needs exactly one of `cron` or `runAt` — it has both');

  const spec: ChatScheduleSpec = {};

  if (raw.timezone !== undefined && raw.timezone !== null) {
    if (typeof raw.timezone !== 'string' || !raw.timezone.trim()) {
      throw new ChatAutomationError('timezone must be an IANA zone name, e.g. Europe/London');
    }
    assertTimezone(raw.timezone.trim());
    spec.timezone = raw.timezone.trim();
  }

  if (raw.startsAt !== undefined && raw.startsAt !== null) spec.startsAt = finiteNumber(raw.startsAt, 'startsAt');
  if (raw.endsAt !== undefined && raw.endsAt !== null) spec.endsAt = finiteNumber(raw.endsAt, 'endsAt');
  if (spec.endsAt !== undefined) {
    const floor = spec.startsAt ?? now;
    if (spec.endsAt <= floor) {
      throw new ChatAutomationError(
        spec.startsAt !== undefined ? 'endsAt must be after startsAt' : 'endsAt must be in the future',
      );
    }
  }

  if (hasRunAt) {
    const runAt = finiteNumber(raw.runAt, 'runAt');
    if (runAt <= now) throw new ChatAutomationError('runAt must be in the future');
    if (spec.endsAt !== undefined && runAt > spec.endsAt) throw new ChatAutomationError('runAt is after endsAt — it would never fire');
    spec.runAt = runAt;
    return spec;
  }

  const parsed = parseCron(cron!, spec.timezone);
  if (!parsed.nextRun()) {
    throw new ChatAutomationError(`That cron never comes round: ${cron}`);
  }
  spec.cron = cron!;
  // A window that closes before the cron's first occurrence stores an
  // automation that can only ever be disabled — refuse it while the user is
  // still looking at the form.
  if (nextScheduleFire(spec, now) === null) {
    throw new ChatAutomationError('That window closes before the cron next fires');
  }
  return spec;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

/** A JSON column, parsed defensively: a corrupt blob is an empty object, never a throw. */
function parseObject<T extends object>(raw: string | null): T {
  if (!raw) return {} as T;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as T;
  } catch {
    // A row nobody can parse must not take out the list it appears in.
  }
  return {} as T;
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

export class ChatAutomationService {
  private readonly now: () => number;

  constructor(
    private readonly db: DrizzleDb,
    private readonly serverId: string,
    private readonly options: ChatAutomationServiceOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now());
  }

  // -- reads ---------------------------------------------------------------

  get(id: string): ChatAutomation | null {
    const row = this.db.select().from(chatAutomations).where(eq(chatAutomations.id, id)).get();
    return row ? toAutomation(row) : null;
  }

  /** Every automation armed on one chat, newest first. */
  list(channelId: string): ChatAutomation[] {
    return this.db
      .select()
      .from(chatAutomations)
      .where(eq(chatAutomations.channelId, channelId))
      .all()
      .map(toAutomation)
      .sort(newestFirst);
  }

  listForServer(serverId: string, filter: ChatAutomationFilter = {}): ChatAutomation[] {
    const conditions = [eq(chatAutomations.serverId, serverId)];
    if (filter.kind) conditions.push(eq(chatAutomations.kind, filter.kind));
    if (filter.enabled !== undefined) conditions.push(eq(chatAutomations.enabled, filter.enabled));
    if (filter.event) conditions.push(eq(chatAutomations.event, filter.event));
    return this.db
      .select()
      .from(chatAutomations)
      .where(and(...conditions))
      .all()
      .map(toAutomation)
      .sort(newestFirst);
  }

  /**
   * The watcher's hot read: every armed trigger of this server for one event.
   * Served by `idx_chat_automations_event` — the column order of that index
   * (server_id, kind, enabled, event) is exactly this predicate.
   */
  armedTriggers(serverId: string, event: ChatTriggerEvent): ChatAutomation[] {
    return this.db
      .select()
      .from(chatAutomations)
      .where(and(
        eq(chatAutomations.serverId, serverId),
        eq(chatAutomations.kind, 'trigger'),
        eq(chatAutomations.enabled, true),
        eq(chatAutomations.event, event),
      ))
      .all()
      .map(toAutomation);
  }

  /** How many automations this chat has armed (enabled). */
  armedCount(channelId: string): number {
    const row = this.db
      .select({ n: count() })
      .from(chatAutomations)
      .where(and(eq(chatAutomations.serverId, this.serverId), eq(chatAutomations.channelId, channelId), eq(chatAutomations.enabled, true)))
      .get();
    return row?.n ?? 0;
  }

  /** Every chat of this server with automations armed, with how many. A chat with none is absent. */
  armedCounts(): Map<string, number> {
    const rows = this.db
      .select({ channelId: chatAutomations.channelId, n: count() })
      .from(chatAutomations)
      .where(and(eq(chatAutomations.serverId, this.serverId), eq(chatAutomations.enabled, true)))
      .groupBy(chatAutomations.channelId)
      .all();
    return new Map(rows.map((row) => [row.channelId, row.n]));
  }

  /** The next instant this automation's schedule fires, or null when its window has closed. */
  nextScheduleFire(automation: Pick<ChatAutomation, 'schedule'>, from: number = this.now()): number | null {
    return nextScheduleFire(automation.schedule, from);
  }

  // -- writes --------------------------------------------------------------

  create(input: ChatAutomationInput, creator: ChatAutomationCreator): ChatAutomation {
    const now = this.now();
    const kind = input?.kind;
    if (!kind || !(CHAT_AUTOMATION_KINDS as readonly string[]).includes(kind)) {
      throw new ChatAutomationError(`Unknown automation kind: ${String(kind)}. One of: ${CHAT_AUTOMATION_KINDS.join(', ')}`);
    }
    const channelId = typeof input.channelId === 'string' ? input.channelId.trim() : '';
    if (!channelId) throw new ChatAutomationError('channelId is required');
    if (!this.channelExists(channelId)) throw new ChatAutomationError('Chat not found', 404);

    const instruction = requireInstruction(input.instruction);
    const trigger = kind === 'trigger' ? validateTrigger(input.trigger) : null;
    const schedule = kind === 'schedule' ? validateSchedule(input.schedule, now) : null;

    const id = generateId('cauto');
    this.db.insert(chatAutomations).values({
      id,
      serverId: this.serverId,
      channelId,
      kind,
      instruction,
      createdBy: creator.userId ?? null,
      createdByName: creator.userName ?? null,
      enabled: true,
      event: trigger?.event ?? null,
      scope: trigger ? JSON.stringify(trigger.scope) : null,
      matchRules: trigger ? JSON.stringify(trigger.match) : null,
      once: trigger ? trigger.once : true,
      cron: schedule?.cron ?? null,
      timezone: schedule?.timezone ?? null,
      runAt: schedule?.runAt ?? null,
      startsAt: schedule?.startsAt ?? null,
      endsAt: schedule?.endsAt ?? null,
      lastFiredAt: null,
      fireCount: 0,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    }).run();

    const created = this.get(id);
    if (!created) throw new ChatAutomationError('Failed to arm the automation', 500);
    if (created.kind === 'schedule') this.announceSchedule(created.id, created.channelId, created);
    this.announceArmed(created.channelId);
    return created;
  }

  update(id: string, patch: ChatAutomationPatch): ChatAutomation {
    const existing = this.get(id);
    if (!existing) throw new ChatAutomationError('Automation not found', 404);

    const now = this.now();
    const updates: Partial<ChatAutomationRow> = { updatedAt: now };

    if (patch.instruction !== undefined) updates.instruction = requireInstruction(patch.instruction);
    if (patch.enabled !== undefined) {
      if (typeof patch.enabled !== 'boolean') throw new ChatAutomationError('enabled must be true or false');
      updates.enabled = patch.enabled;
      // Re-arming clears the reason the last run did not happen; leaving it
      // would read as a failure that has not been retried.
      if (patch.enabled) updates.lastError = null;
    }
    if (patch.schedule !== undefined) {
      if (existing.kind !== 'schedule') throw new ChatAutomationError('That automation is a trigger — it has no schedule');
      const schedule = validateSchedule(patch.schedule, now);
      updates.cron = schedule.cron ?? null;
      updates.timezone = schedule.timezone ?? null;
      updates.runAt = schedule.runAt ?? null;
      updates.startsAt = schedule.startsAt ?? null;
      updates.endsAt = schedule.endsAt ?? null;
    }

    this.db.update(chatAutomations).set(updates).where(eq(chatAutomations.id, id)).run();
    const updated = this.get(id);
    if (!updated) throw new ChatAutomationError('Automation not found', 404);
    if (updated.kind === 'schedule') this.announceSchedule(updated.id, updated.channelId, updated);
    if (updated.enabled !== existing.enabled) this.announceArmed(updated.channelId);
    return updated;
  }

  /** Remove one. Returns false when it was already gone (a double-cancel is not an error). */
  delete(id: string): boolean {
    const existing = this.get(id);
    if (!existing) return false;
    this.db.delete(chatAutomations).where(eq(chatAutomations.id, id)).run();
    if (existing.kind === 'schedule') this.announceSchedule(existing.id, existing.channelId, null);
    if (existing.enabled) this.announceArmed(existing.channelId);
    return true;
  }

  /** Every automation on a chat, gone — the teardown a deleted chat needs. */
  deleteForChannel(channelId: string): number {
    const rows = this.list(channelId);
    if (rows.length === 0) return 0;
    this.db.delete(chatAutomations).where(eq(chatAutomations.channelId, channelId)).run();
    for (const row of rows) {
      if (row.kind === 'schedule') this.announceSchedule(row.id, row.channelId, null);
    }
    this.announceArmed(channelId);
    return rows.length;
  }

  /**
   * Book a fire. A one-shot — a `once` trigger or a `runAt` schedule — DISARMS
   * itself here, whether the turn succeeded or failed: it was spent either
   * way, and a failing automation that re-armed itself would loop.
   *
   * A record with `fired: false` is the busy skip: nothing ran, so the count
   * and the armed-ness are left alone and only `lastError` says what was
   * missed.
   */
  recordFire(id: string, record: ChatAutomationFireRecord): ChatAutomation | null {
    const existing = this.get(id);
    if (!existing) return null;

    const fired = record.fired !== false;
    const updates: Partial<ChatAutomationRow> = {
      lastError: record.error ?? null,
      updatedAt: this.now(),
    };
    if (fired) {
      updates.lastFiredAt = record.firedAt;
      updates.fireCount = existing.fireCount + 1;
      if (isOneShot(existing)) updates.enabled = false;
    }

    this.db.update(chatAutomations).set(updates).where(eq(chatAutomations.id, id)).run();
    const updated = this.get(id);
    // A spent schedule stops being mirrored in the cloud; a repeating one just
    // moved its last-fired stamp, which the mirror also carries.
    if (updated && updated.kind === 'schedule') this.announceSchedule(updated.id, updated.channelId, updated);
    if (updated && updated.enabled !== existing.enabled) this.announceArmed(updated.channelId);
    return updated;
  }

  // -- internals -----------------------------------------------------------

  private channelExists(channelId: string): boolean {
    return this.db.select({ id: chatChannels.id }).from(chatChannels).where(eq(chatChannels.id, channelId)).get() !== undefined;
  }

  private announceArmed(channelId: string): void {
    const notify = this.options.onArmedChanged;
    if (!notify) return;
    try {
      notify(channelId);
    } catch (err) {
      console.error(`[ChatAutomations] onArmedChanged failed for ${channelId}:`, err);
    }
  }

  private announceSchedule(id: string, channelId: string, automation: ChatAutomation | null): void {
    const notify = this.options.onScheduleChanged;
    if (!notify) return;
    try {
      notify({ id, channelId, automation });
    } catch (err) {
      // The row is already committed. A mirror push that throws is a mirror
      // problem — it is logged loudly and the write stands.
      console.error(`[ChatAutomations] onScheduleChanged failed for ${id}:`, err);
    }
  }
}

/** A `once` trigger or a `runAt` schedule is spent the moment it fires. */
export function isOneShot(automation: Pick<ChatAutomation, 'kind' | 'trigger' | 'schedule'>): boolean {
  if (automation.kind === 'trigger') return automation.trigger?.once !== false;
  return automation.schedule?.runAt !== undefined && automation.schedule?.runAt !== null;
}

function requireInstruction(raw: unknown): string {
  const instruction = typeof raw === 'string' ? raw.trim() : '';
  if (!instruction) throw new ChatAutomationError('An automation needs an instruction — what should the agent do when it fires?');
  if (instruction.length > MAX_INSTRUCTION_CHARS) {
    throw new ChatAutomationError(`The instruction is ${instruction.length} characters; the limit is ${MAX_INSTRUCTION_CHARS}`);
  }
  return instruction;
}

function newestFirst(a: ChatAutomation, b: ChatAutomation): number {
  return b.createdAt - a.createdAt;
}

/** Row → domain. Defensive about the JSON columns; nothing here may throw on a list. */
export function toAutomation(row: ChatAutomationRow): ChatAutomation {
  const kind: ChatAutomationKind = row.kind === 'schedule' ? 'schedule' : 'trigger';

  let trigger: ChatTriggerSpec | null = null;
  if (kind === 'trigger' && row.event) {
    trigger = {
      event: row.event as ChatTriggerEvent,
      scope: parseObject<ChatTriggerScope>(row.scope),
      match: parseObject<ChatTriggerMatch>(row.matchRules),
      once: row.once !== false,
    };
  }

  let schedule: ChatScheduleSpec | null = null;
  if (kind === 'schedule') {
    schedule = {};
    if (row.cron) schedule.cron = row.cron;
    if (row.timezone) schedule.timezone = row.timezone;
    if (row.runAt !== null && row.runAt !== undefined) schedule.runAt = row.runAt;
    if (row.startsAt !== null && row.startsAt !== undefined) schedule.startsAt = row.startsAt;
    if (row.endsAt !== null && row.endsAt !== undefined) schedule.endsAt = row.endsAt;
  }

  return {
    id: row.id,
    serverId: row.serverId,
    channelId: row.channelId,
    kind,
    instruction: row.instruction,
    createdBy: row.createdBy ?? null,
    createdByName: row.createdByName ?? null,
    enabled: row.enabled !== false,
    trigger,
    schedule,
    lastFiredAt: row.lastFiredAt ?? null,
    fireCount: row.fireCount ?? 0,
    lastError: row.lastError ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt ?? null,
  };
}
