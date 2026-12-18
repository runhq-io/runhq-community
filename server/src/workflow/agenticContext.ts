/**
 * agenticContext.ts
 *
 * Shared agentic-context helpers for tool-node executors (terminal, http,
 * file) that run via `stateAgentLoop`.
 *
 * Both helpers were originally authored inside `executors/agent.ts`.
 * `resolveWorkflowTopology` was already exported there; `resolveMainObjective`
 * was a private (module-local) function. They are duplicated here so all four
 * tool-node executors can share them without importing from the agent executor.
 * The originals in `executors/agent.ts` will be deleted in Task 15 when that
 * file is removed wholesale; these copies become the canonical source of truth
 * from Task 9 onwards.
 */

import type { WorkflowDefinition } from '@runhq/server-protocol';
import { formatTopology } from './modifyWorkflow.js';
import type { RunState } from './runState.js';

// ---------------------------------------------------------------------------
// resolveMainObjective
// ---------------------------------------------------------------------------

/**
 * Resolve the main objective text from the run's `ctx.$job` context.
 *
 * Priority order mirrors legacy template-variable semantics:
 *   allTaskDetails (richest) → taskDescription → taskTitle → ''
 *
 * Returning empty string when none are present keeps the system prompt
 * clean — `composeAgentSystemPrompt` omits the `<main_objective>` block
 * entirely when the resolved value is empty.
 */
export function resolveMainObjective(jobCtx: unknown): string {
  if (!jobCtx || typeof jobCtx !== 'object') return '';
  const j = jobCtx as { allTaskDetails?: unknown; taskDescription?: unknown; taskTitle?: unknown };
  return (
    (typeof j.allTaskDetails === 'string' && j.allTaskDetails) ||
    (typeof j.taskDescription === 'string' && j.taskDescription) ||
    (typeof j.taskTitle === 'string' && j.taskTitle) ||
    ''
  );
}

// ---------------------------------------------------------------------------
// resolveWorkflowTopology
// ---------------------------------------------------------------------------

/**
 * Resolve the topology block injected into the agent's system prompt at
 * loop creation. Delegates to `formatTopology` (in `./modifyWorkflow.ts`)
 * so the executor and the `modify_workflow` tool surface produce consistent
 * vocabulary — important because the tool's apply path returns the
 * post-apply topology so the agent's next thought sees the new shape.
 *
 * Phase 1 working-memory wiring: when the engine exposes `getRunState`, we
 * render the whole graph with per-node status badges and per-edge taken
 * markers (the rich overload of `formatTopology`). When `getRunState` is
 * unavailable (older engines / minimal test fixtures), we fall back to the
 * legacy "current node + outgoing edges" rendering so existing call sites
 * continue to work unchanged.
 *
 * No per-turn refresh in Phase 1 — this is called once at loop creation and
 * the resulting block is static for the lifetime of the agent-node loop.
 *
 * Returns an empty string when the engine or job definition is unavailable
 * so callers can safely omit the topology block for headless / QuickTask runs.
 *
 * Exported for direct unit testing of the rich/legacy decision logic without
 * standing up a full executor fixture.
 */
export function resolveWorkflowTopology(
  engine:
    | {
        getJobDefinition?: (jobId: string) => any;
        getRunState?: (jobId: string, runId: string) => RunState | undefined;
      }
    | undefined,
  jobId: string,
  runId: string,
  currentNodeId: string,
): string {
  const def = engine?.getJobDefinition?.(jobId);
  if (!def || !Array.isArray(def.nodes) || !Array.isArray(def.edges)) return '';
  const runState = engine?.getRunState?.(jobId, runId);
  if (runState) {
    return formatTopology(def as WorkflowDefinition, { runState, cursorId: currentNodeId });
  }
  return formatTopology(def as WorkflowDefinition, currentNodeId);
}
