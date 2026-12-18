/**
 * Chat automations — what an agent chat is waiting for.
 *
 * An agent chat can arm automations. One concept, two kinds:
 *
 *  - a TRIGGER waits for something to happen (a job finishing, a task
 *    reaching a status, a pull request merging, a deploy finishing);
 *  - a SCHEDULE waits for a time (one instant, or a cron inside an optional
 *    start/end window).
 *
 * Both carry an `instruction` — what the agent is told when it fires — and
 * both fire the same way: an UNATTENDED TURN in the chat that armed them,
 * posted into the room so the chain reads as a conversation.
 *
 * The matching itself (`chatTriggerMatches`) lives here, as a pure function
 * over the event payloads the server already broadcasts, so that the rule a
 * trigger encodes is testable without a bus and means the same thing on both
 * sides of the wire.
 */

// ---------------------------------------------------------------------------
// Triggers
// ---------------------------------------------------------------------------

/**
 * What a trigger waits for. Each name is one moment, not a stream: the
 * watcher fires on the TRANSITION into it, so a trigger armed on a job that
 * is already finished does not fire retroactively.
 */
export const CHAT_TRIGGER_EVENTS = [
  'job.finished',
  'job.needs_help',
  'task.status',
  'pr.merged',
  'deploy.finished',
] as const;

export type ChatTriggerEvent = (typeof CHAT_TRIGGER_EVENTS)[number];

/**
 * Job statuses `job.finished` counts as finished.
 *
 * Wider than this workspace's own `JobStatus`, deliberately: `failed` and
 * `closed` are part of the job vocabulary the product has used and may use
 * again, and the watcher reads a row's status as a STRING against this list.
 * Widening keeps a trigger correct for whichever vocabulary the row actually
 * carries; narrowing to today's union would silently stop firing the day a
 * status comes back. What it does NOT do is give a job a failure OUTCOME —
 * see `ChatTriggerMatch.failedOnly`.
 */
export const JOB_TERMINAL_STATUSES = ['completed', 'failed', 'closed'] as const;

/**
 * What the trigger is about. A scope that names ONE thing is the common case
 * ("when THIS job lands"); `{ projectId }` alone is the standing form
 * ("whenever anything here fails").
 */
export interface ChatTriggerScope {
  jobId?: string;
  taskId?: string;
  projectId?: string;
  /** A pull request number, always alongside the project it belongs to. */
  prNumber?: number;
}

/**
 * Narrowing within an event. Empty means "any": `task.status` with no
 * `statuses` fires on every status change of the scoped task.
 */
export interface ChatTriggerMatch {
  /** `task.status`: the statuses that count. */
  statuses?: string[];
  /** `deploy.finished`: the environment ids that count. */
  environmentIds?: string[];
  /**
   * `deploy.finished`: only a failing deploy counts.
   *
   * Deploy-only on purpose. A job has no failure outcome in this product —
   * `JobStatus` has no `failed` member, a job that ends badly lands on
   * `completed`, and `job.error` is also set for non-fatal warnings — so
   * `failedOnly` on a job event would arm a trigger that can never fire.
   * `ChatAutomationService.validateTrigger` refuses it rather than storing one.
   */
  failedOnly?: boolean;
}

/**
 * One event, as the watcher observes it on the server's bus, reduced to the
 * fields a trigger can reason about. The watcher builds this; the pure
 * matcher below decides.
 */
export interface ChatTriggerFact {
  event: ChatTriggerEvent;
  /** What the event is about — the same vocabulary a scope names. */
  jobId?: string;
  taskId?: string;
  projectId?: string | null;
  prNumber?: number;
  /** The status the subject moved INTO (a job status, a task status, a deploy outcome). */
  status?: string;
  /** The status it moved out of, when the emitter knows it. */
  previousStatus?: string;
  environmentId?: string;
  /** Did the thing fail? Only a deploy can say — see `ChatTriggerMatch.failedOnly`. */
  failed?: boolean;
  /**
   * One line naming what happened, in FACTS — ids, kinds, statuses (R94).
   * It is the unattended turn's cause line, so it never carries a title or a
   * name: those ride in `untrustedData`.
   */
  summary: string;
  /** The same line for people in the chat, with the names they recognise; absent = `summary`. */
  humanSummary?: string;
  /**
   * Fields that came from outside the team — a job's or a visitor's task's
   * name. The turn is handed them only inside a labeled data block, never as
   * part of its instructions, and they are never posted into the chat (R75).
   */
  untrustedData?: Readonly<Record<string, string>>;
}

/** The trigger half of an automation, as stored. */
export interface ChatTriggerSpec {
  event: ChatTriggerEvent;
  scope: ChatTriggerScope;
  match: ChatTriggerMatch;
  /** Disarm after the first fire. Default true. */
  once: boolean;
}

/**
 * Does this fact fire this trigger?
 *
 * Scope is an AND over the fields the trigger named: a trigger that names a
 * job fires only for that job; one that names only a project fires for
 * anything in it. A trigger that names nothing at all never fires — an
 * unscoped standing trigger is a runaway, not a feature.
 */
export function chatTriggerMatches(spec: ChatTriggerSpec, fact: ChatTriggerFact): boolean {
  if (spec.event !== fact.event) return false;

  const scope = spec.scope ?? {};
  const named = scope.jobId ?? scope.taskId ?? scope.projectId ?? scope.prNumber;
  if (named === undefined) return false;

  if (scope.jobId && scope.jobId !== fact.jobId) return false;
  if (scope.taskId && scope.taskId !== fact.taskId) return false;
  if (scope.projectId && scope.projectId !== (fact.projectId ?? undefined)) return false;
  if (scope.prNumber !== undefined && scope.prNumber !== fact.prNumber) return false;

  const match = spec.match ?? {};
  if (match.statuses?.length && (!fact.status || !match.statuses.includes(fact.status))) return false;
  if (match.environmentIds?.length && (!fact.environmentId || !match.environmentIds.includes(fact.environmentId))) return false;
  if (match.failedOnly && fact.failed !== true) return false;

  return true;
}

// ---------------------------------------------------------------------------
// Schedules
// ---------------------------------------------------------------------------

/**
 * The schedule half of an automation, as stored. Exactly one of `cron` and
 * `runAt` is set: a cron repeats, a `runAt` fires once and disarms.
 */
export interface ChatScheduleSpec {
  /** Five-field cron, in `timezone`. */
  cron?: string;
  /** IANA zone the cron is read in; the server's zone when absent. */
  timezone?: string;
  /** Epoch ms for a one-shot. */
  runAt?: number;
  /** Epoch ms: the cron does not fire before this. */
  startsAt?: number;
  /** Epoch ms: the automation disables itself after this. */
  endsAt?: number;
}

/** The repeat presets the UI offers, and the cron each writes. */
export const CHAT_SCHEDULE_PRESETS = ['once', 'daily', 'weekdays', 'weekly', 'monthly', 'custom'] as const;
export type ChatSchedulePreset = (typeof CHAT_SCHEDULE_PRESETS)[number];

/**
 * The cron for a preset at `hour:minute` (and `weekday` 0–6 for `weekly`,
 * `dayOfMonth` 1–31 for `monthly`). `once` and `custom` have no cron of their
 * own — the first is a `runAt`, the second is typed by hand.
 */
export function cronForPreset(
  preset: ChatSchedulePreset,
  at: { hour: number; minute: number; weekday?: number; dayOfMonth?: number },
): string | null {
  const m = clampInt(at.minute, 0, 59);
  const h = clampInt(at.hour, 0, 23);
  switch (preset) {
    case 'daily': return `${m} ${h} * * *`;
    case 'weekdays': return `${m} ${h} * * 1-5`;
    case 'weekly': return `${m} ${h} * * ${clampInt(at.weekday ?? 1, 0, 6)}`;
    case 'monthly': return `${m} ${h} ${clampInt(at.dayOfMonth ?? 1, 1, 31)} * *`;
    default: return null;
  }
}

function clampInt(value: number, min: number, max: number): number {
  const n = Number.isFinite(value) ? Math.floor(value) : min;
  return Math.max(min, Math.min(max, n));
}

/**
 * A five-field cron, shape-checked. Deliberately NOT a full parser — the
 * server parses with croner before it stores anything, and the BE parses
 * again before it schedules. This is the cheap gate that keeps prose out of
 * the column and can run in a browser.
 */
export function isCronShape(value: string): boolean {
  const fields = value.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return fields.every((f) => /^[0-9*/,\-?LW#]+$/.test(f));
}

// ---------------------------------------------------------------------------
// The row
// ---------------------------------------------------------------------------

export const CHAT_AUTOMATION_KINDS = ['trigger', 'schedule'] as const;
export type ChatAutomationKind = (typeof CHAT_AUTOMATION_KINDS)[number];

/** An armed automation, as the API returns it. */
export interface ChatAutomation {
  id: string;
  serverId: string;
  channelId: string;
  kind: ChatAutomationKind;
  /** What the agent is told when this fires. */
  instruction: string;
  createdBy: string | null;
  createdByName: string | null;
  enabled: boolean;
  /** Set on a trigger. */
  trigger: ChatTriggerSpec | null;
  /** Set on a schedule. */
  schedule: ChatScheduleSpec | null;
  lastFiredAt: number | null;
  fireCount: number;
  /** Why the last fire did not happen, when one did not. */
  lastError: string | null;
  createdAt: number;
  updatedAt: number | null;
}

/** What creating one takes. The service fills the rest. */
export interface ChatAutomationInput {
  channelId: string;
  kind: ChatAutomationKind;
  instruction: string;
  trigger?: Partial<ChatTriggerSpec> | null;
  schedule?: ChatScheduleSpec | null;
}

/** How a row reads in a list: one line, no ids. */
export function describeChatAutomation(a: ChatAutomation, now = Date.now()): string {
  if (a.kind === 'schedule' && a.schedule) {
    const s = a.schedule;
    if (s.runAt) {
      const when = new Date(s.runAt).toISOString();
      return s.runAt <= now ? `once, due ${when}` : `once, at ${when}`;
    }
    const zone = s.timezone ? ` (${s.timezone})` : '';
    const window = s.endsAt ? `, until ${new Date(s.endsAt).toISOString().slice(0, 10)}` : '';
    return `cron \`${s.cron}\`${zone}${window}`;
  }
  if (a.kind === 'trigger' && a.trigger) {
    const t = a.trigger;
    const subject = t.scope.jobId ?? t.scope.taskId ?? (t.scope.prNumber !== undefined ? `PR #${t.scope.prNumber}` : t.scope.projectId) ?? 'anything';
    return `${t.event} on ${subject}${t.once ? '' : ' (standing)'}`;
  }
  return a.kind;
}

/**
 * Why an automation fired, as the line posted into the chat above the turn it
 * starts. It is the CAUSE, written for a person scrolling back, and it is
 * also what the agent reads as the first half of its instruction.
 */
export function chatAutomationCause(a: ChatAutomation, fact: ChatTriggerFact | null, firedAt: number): string {
  if (a.kind === 'trigger' && fact) return `Trigger fired — ${fact.summary}`;
  const when = new Date(firedAt).toISOString();
  return a.schedule?.runAt ? `Scheduled run — ${when}` : `Scheduled run (${a.schedule?.cron ?? 'cron'}) — ${when}`;
}
