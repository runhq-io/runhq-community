import type { WorkflowDefinition } from '@runhq/server-protocol';

/**
 * Thrown when a run cannot be enqueued because the server already runs
 * `MAX_ACTIVE_RUNS_PER_SERVER`. A moment's state, not a fault: a caller can
 * ask again later, so it must be told apart from a real failure (the
 * follow-up dispatchers report it as `capacity`).
 */
export class RunCapacityError extends Error {
  constructor() {
    super(`MAX_ACTIVE_RUNS_PER_SERVER (${CAPS.MAX_ACTIVE_RUNS_PER_SERVER}) reached`);
    this.name = 'RunCapacityError';
  }
}

export const CAPS = {
  MAX_NODES: 30,
  MAX_ACTIVE_RUNS_PER_SERVER: 100,
  MAX_TOKENS_PER_RUN: 100_000,
  MAX_VISITS_PER_NODE: 20,
  MAX_CRON_SCHEDULES_PER_AGENT: 10,
  RUN_WALL_TIME_MS: 15 * 60_000, // bumped from 5min — multi-turn interactive runs with ask_user clarification + opus latency need headroom
  MAX_PERSISTED_OUTPUT_BYTES: 64 * 1024,
  MAX_WEBHOOK_BODY_BYTES: 1024 * 1024,
  WEBHOOK_RATE_LIMIT_PER_MIN: 60,
  PARALLEL_JOBS_PER_SERVER: 4,
  MAX_AGENT_TURNS_PER_STATE: 25,
  MAX_OPS_PER_MODIFY_CALL: 20,
  MAX_MODIFY_CALLS_PER_RUN: 10,
  MAX_AGENT_ADDED_NODES_PER_RUN: 20,
  MAX_CONFIRMATION_PROMPTS_PER_RUN: 3,
  /**
   * Hard ceiling on CONSECUTIVE non-applied `modify_workflow` rejections
   * within a single run. The counter increments on every genuine
   * non-progress rejection (validation_error / unsupported / quota /
   * rejected_by_user) and resets to 0 on any successful apply OR on an
   * `awaitingDecision` pause (a deliberate user wait is not a failure
   * streak). When the streak reaches this cap the handler returns a
   * terminal "stop and inspect / ask the user — do not retry blindly"
   * directive instead of yet another rejection, capping the wasted spend
   * when an agent loops on a broken batch.
   */
  MAX_CONSECUTIVE_FAILED_MODIFY: 4,
  /**
   * Max time the deterministic Terminal node waits for a command to finish
   * (its end sentinel to appear in the PTY scrollback) before giving up and
   * returning best-effort partial output with exitCode=null, timedOut=true.
   * Bounded well under RUN_WALL_TIME_MS so a hung command surfaces partial
   * output instead of consuming the whole run budget. Long-running processes
   * should be backgrounded in the command itself (`mything & disown`).
   */
  TERMINAL_CAPTURE_TIMEOUT_MS: 120_000,
  /** Max size of a single memory value (JSON-encoded). Larger writes are rejected. */
  MAX_MEMORY_VALUE_BYTES: 16 * 1024,
  /** Max keys retained per (agentId, namespace). On overflow, the oldest by updatedAt is evicted (ring buffer for history namespaces). */
  MAX_MEMORY_KEYS_PER_NAMESPACE: 500,
  /** Max distinct namespaces per agent. Writing a new namespace beyond this is rejected. */
  MAX_MEMORY_NAMESPACES_PER_AGENT: 50,
  /** Max self-repair turns per run before the run fails with the latest diagnosis. */
  MAX_REPAIR_ATTEMPTS_PER_RUN: 3,
  /** Max self-repair turns targeting the SAME node per run. */
  MAX_REPAIR_ATTEMPTS_PER_NODE: 2,
} as const;

export function assertWithinCaps(def: WorkflowDefinition): void {
  if (def.nodes.length > CAPS.MAX_NODES) {
    throw new Error(`MAX_NODES exceeded: ${def.nodes.length} > ${CAPS.MAX_NODES}`);
  }
}
