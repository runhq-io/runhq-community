/**
 * Drops Claude Code events a surface has already applied.
 *
 * A chat surface must subscribe to the live stream *before* it asks the server
 * for the replay buffer — otherwise anything that streams during that round
 * trip is lost. The cost is the opposite hazard: an event emitted inside that
 * window arrives twice, once live and once inside the replay.
 *
 * Most events survive that harmlessly — assistant blocks merge by message id,
 * tool results attach idempotently. A **user turn does not**: the live
 * `--replay-user-messages` echo carries no uuid, so the same message renders as
 * two turns. Rather than special-case that one shape, the server stamps every
 * event with a per-session `runhqSeq` and surfaces apply each one at most once.
 *
 * Events are fed through in order (replay first, then the buffered live
 * window, then the live stream), which is exactly the order the sequence
 * numbers are assigned in.
 */

export interface ClaudeEventGate {
  /** True when this event has not been applied yet (and marks it applied). */
  accept(event: { runhqSeq?: unknown; [key: string]: unknown }): boolean;
  /** Highest sequence applied so far, or -1 before anything. */
  readonly lastSeq: number;
}

export function createClaudeEventGate(): ClaudeEventGate {
  let lastSeq = -1;
  return {
    accept(event) {
      const seq = event?.runhqSeq;
      // An unstamped event predates the sequencing (or comes from somewhere
      // else entirely); applying it is the safe default — the failure this
      // guards against is duplication, not an unknown extra event.
      if (typeof seq !== 'number' || !Number.isFinite(seq)) return true;
      if (seq <= lastSeq) return false;
      lastSeq = seq;
      return true;
    },
    get lastSeq() {
      return lastSeq;
    },
  };
}
