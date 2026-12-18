import type { WorkflowRunService, PersistedStep } from './runService.js';
import type { WorkflowRunEventsStore, PersistedRunEvent } from './runEventsStore.js';
import type { WorkflowService } from './service.js';

/**
 * Engine-verified projection of a workflow run.
 *
 * `getRunState(deps, jobId, runId)` is a pure read-only function that derives
 * per-node and per-edge status from the existing append-only persistence:
 *   - `WorkflowRunService.listSteps(runId)` → node attempts / terminal status.
 *   - `WorkflowRunEventsStore.list({ runId, ... })` → edge traversal markers.
 *   - `WorkflowService.getJobWorkflow(jobId)` → canonical node/edge IDs.
 *
 * Introduces no new persistent state. Foundation for Phase 1 surface area
 * (status badges in the formatted topology block + agent loop-start wiring).
 */

export type NodeStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface NodeRunState {
  nodeId: string;
  status: NodeStatus;
  /** Count of recorded PersistedStep rows for this node within the run. */
  attempts: number;
  /** Last recorded error string from a failed step; retained across a later success. */
  lastError?: string;
  /** `endedAt` of the most recent step row processed for this node, if any. */
  lastFinishedAt?: number;
}

export interface EdgeRunState {
  edgeId: string;
  taken: boolean;
  takenAt?: number;
}

export interface RunState {
  runId: string;
  jobId: string;
  nodes: Record<string, NodeRunState>;
  edges: Record<string, EdgeRunState>;
}

export interface RunStateDeps {
  runSvc: Pick<WorkflowRunService, 'listSteps'>;
  eventsStore: Pick<WorkflowRunEventsStore, 'list'>;
  workflowSvc: Pick<WorkflowService, 'getJobWorkflow'>;
}

const EVENTS_PAGE_SIZE = 500;

/**
 * Map a `PersistedStep.status` (`WorkflowStepStatus` = pending|running|completed|skipped|failed)
 * to the agent-facing `NodeStatus` (pending|running|done|failed|skipped).
 *
 * `'completed'` → `'done'` to use vocabulary that reads naturally in prompt text
 * ("done", "failed") rather than mixing past/perfect tenses.
 */
function projectStepStatus(status: PersistedStep['status']): NodeStatus {
  switch (status) {
    case 'completed': return 'done';
    case 'failed': return 'failed';
    case 'running': return 'running';
    case 'skipped': return 'skipped';
    case 'pending': return 'pending';
  }
}

export function getRunState(deps: RunStateDeps, jobId: string, runId: string): RunState {
  const nodes: Record<string, NodeRunState> = {};
  const edges: Record<string, EdgeRunState> = {};

  const jobWorkflow = deps.workflowSvc.getJobWorkflow(jobId);
  if (!jobWorkflow) {
    return { runId, jobId, nodes, edges };
  }
  const def = jobWorkflow.definition;

  for (const n of def.nodes) {
    nodes[n.id] = { nodeId: n.id, status: 'pending', attempts: 0 };
  }
  for (const e of def.edges) {
    edges[e.id] = { edgeId: e.id, taken: false };
  }

  // Project node status from steps. listSteps is ordered ASC by startedAt at the
  // service layer, so the last iteration "wins" for status / lastFinishedAt —
  // which matches the natural reading "most recent attempt's outcome".
  for (const step of deps.runSvc.listSteps(runId)) {
    const ns = nodes[step.nodeId];
    if (!ns) continue; // step references a node no longer in the (possibly mutated) definition
    ns.attempts += 1;
    ns.status = projectStepStatus(step.status);
    if (typeof step.endedAt === 'number') {
      ns.lastFinishedAt = step.endedAt;
    }
    if (step.status === 'failed' && typeof step.error === 'string') {
      // Retain across a later success so the agent can see "this failed before".
      // Overwrites prior lastError so the most recent failure surfaces.
      ns.lastError = step.error;
    }
  }

  // Project edge traversal from append-only events. Page through the entire
  // run's event log; for any practical run this is bounded (engine emits one
  // edge.traversed per traversal, plus per-node lifecycle events).
  let offset = 0;
  while (true) {
    const page = deps.eventsStore.list({ runId, limit: EVENTS_PAGE_SIZE, offset });
    if (page.length === 0) break;
    for (const record of page) {
      if (record.type !== 'workflow.edge.traversed') continue;
      const payload = record.payload as Extract<PersistedRunEvent['payload'], { type: 'workflow.edge.traversed' }>;
      const es = edges[payload.edgeId];
      if (!es || es.taken) continue;
      es.taken = true;
      es.takenAt = payload.occurredAt;
    }
    if (page.length < EVENTS_PAGE_SIZE) break;
    offset += page.length;
  }

  return { runId, jobId, nodes, edges };
}
