/**
 * A Claude Code `/goal` — "keep working until <condition> holds" — as the chat
 * shows it: the condition, how many times the CLI's check has found it not
 * yet met, what the last check said, and how it ended.
 *
 * Where the state comes from (verified on claude 2.1.337, stream-json):
 *
 *  - The CLI's own record of the goal is the `goal_status` attachment it files
 *    in the conversation's transcript, one per change:
 *      set      { met:false, sentinel:true, condition }
 *      checked  { met:false, condition, reason }            (not met yet; the turn goes on)
 *      met      { met:true, condition, reason, iterations }
 *      cleared  { met:true, sentinel:true, condition }       (`/goal clear`)
 *      failed   { met:false, failed:true, condition, reason } (judged impossible)
 *    The goal outlives the process: a resumed conversation reports it active
 *    again ("Goal active: … (not yet evaluated)").
 *  - The SDK declares an `active_goal` stream event for the same changes, but
 *    2.1.337 does not write it to a stream-json consumer's stdout (it is one
 *    of the CLI's internal UI events). It is still read here, so a CLI that
 *    starts sending it needs nothing new.
 *
 * The server forwards each `goal_status` record as a {@link CLAUDE_GOAL_STATUS_EVENT}
 * event (from the transcript, live and on reload) and both ends fold them with
 * {@link foldClaudeGoalStatus}: the server to know while a goal is running,
 * the chat to draw it.
 */

/** The event the server sends for each `goal_status` record. */
export const CLAUDE_GOAL_STATUS_EVENT = 'runhq:goal_status';

/** One `goal_status` record, as the transcript files it. */
export interface ClaudeGoalStatusRecord {
  met: boolean;
  /** Set on the records that mark a goal being set (met:false) or cleared (met:true) rather than checked. */
  sentinel?: boolean;
  /** The check judged the condition impossible; the goal ended unmet. */
  failed?: boolean;
  condition: string;
  /** The check's reasoning. */
  reason?: string;
  /** Checks run, on the record that ends a goal. */
  iterations?: number;
}

export type ClaudeGoalState = 'active' | 'met' | 'cleared' | 'failed';

export interface ClaudeGoal {
  condition: string;
  /** Checks that found the condition not yet met (the CLI's "turns"). */
  checks: number;
  /** What the latest check said, or null before the first. */
  lastReason: string | null;
  /** When it was set (epoch ms), when known. */
  setAt: number | null;
  state: ClaudeGoalState;
}

/** A `goal_status` attachment out of a transcript record (or the payload of the server's event), or null. */
export function claudeGoalStatusRecord(raw: unknown): ClaudeGoalStatusRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.met !== 'boolean' || typeof r.condition !== 'string' || !r.condition) return null;
  return {
    met: r.met,
    ...(r.sentinel === true ? { sentinel: true } : {}),
    ...(r.failed === true ? { failed: true } : {}),
    condition: r.condition,
    ...(typeof r.reason === 'string' && r.reason ? { reason: r.reason } : {}),
    ...(typeof r.iterations === 'number' && Number.isFinite(r.iterations) ? { iterations: r.iterations } : {}),
  };
}

/** The goal after one more record. `at`: when the record was filed (epoch ms), if known. */
export function foldClaudeGoalStatus(goal: ClaudeGoal | null, record: ClaudeGoalStatusRecord, at: number | null): ClaudeGoal {
  const same = goal !== null && goal.condition === record.condition && goal.state === 'active';
  if (!record.met && record.sentinel) {
    return { condition: record.condition, checks: 0, lastReason: null, setAt: at, state: 'active' };
  }
  const base: ClaudeGoal = same ? goal : { condition: record.condition, checks: 0, lastReason: null, setAt: null, state: 'active' };
  if (record.met && record.sentinel) return { ...base, state: 'cleared' };
  const lastReason = record.reason ?? base.lastReason;
  if (record.met) return { ...base, lastReason, checks: record.iterations ?? base.checks, state: 'met' };
  if (record.failed) return { ...base, lastReason, checks: record.iterations ?? base.checks, state: 'failed' };
  return { ...base, lastReason, checks: base.checks + 1 };
}

/**
 * The goal an SDK `active_goal` event describes. Its value is the running
 * goal, or null once it has ended — met or cleared, which the event does not
 * say, so an ended goal reads as cleared.
 */
export function claudeGoalFromActiveGoal(goal: ClaudeGoal | null, value: unknown): ClaudeGoal | null {
  if (value === null || value === undefined) return goal && goal.state === 'active' ? { ...goal, state: 'cleared' } : goal;
  if (typeof value !== 'object') return goal;
  const v = value as Record<string, unknown>;
  if (typeof v.condition !== 'string' || !v.condition) return goal;
  return {
    condition: v.condition,
    checks: typeof v.iterations === 'number' ? v.iterations : 0,
    lastReason: typeof v.last_reason === 'string' && v.last_reason ? v.last_reason : null,
    setAt: typeof v.set_at === 'number' ? v.set_at : null,
    state: 'active',
  };
}

/** Is this stream event the output of the CLI's own `/goal` command (set, clear or status)? */
export function isClaudeGoalCommandOutput(event: { type?: unknown; local_command_run?: unknown }): boolean {
  if (event.type !== 'assistant') return false;
  const run = event.local_command_run as { command?: unknown } | undefined;
  return !!run && typeof run === 'object' && run.command === 'goal';
}
