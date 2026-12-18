/**
 * Observe-half tests for handleModifyWorkflow (CL5).
 *
 * Contract: EVERY modify_workflow tool result — success AND every failure
 * class — must carry a `topology` field equal to `formatFullTopology(...)` of
 * the relevant graph (current/pre-mutation def on failure, post-apply def on
 * success). This is the "observe" half of the agent self-correction loop:
 * the agent reasons from the FULL observed graph instead of guessing node ids.
 *
 * Backed by an in-memory SQLite WorkflowService so saveJobWorkflow /
 * getJobWorkflow run real validation, mirroring modifyWorkflowTool.test.ts.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from './service.js';
import { handleModifyWorkflow, type ModifyWorkflowHandlerDeps } from './modifyWorkflowTool.js';
import { formatFullTopology } from './modifyWorkflow.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { AgentChatPoster } from './claudeTypes.js';

let workflowSvc: WorkflowService;
let agentId: string;
let jobId: string;
let chatPoster: AgentChatPoster;

/** Known 3-node def: trigger → n1 → n2. */
const baseDef: WorkflowDefinition = {
  nodes: [
    { id: 'trigger_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'n1', type: 'terminal', position: { x: 200, y: 0 }, data: { command: 'echo n1' } },
    { id: 'n2', type: 'terminal', position: { x: 400, y: 0 }, data: { command: 'echo n2' } },
  ],
  edges: [
    { id: 'e1', source: 'n1', target: 'n2' },
  ],
};

function makeDeps(): Parameters<typeof handleModifyWorkflow>[1] {
  const target = { kind: 'job' as const, jobId, agentEntityId: agentId, runId: 'run_x', nodeId: 'n1' };
  return {
    target,
    workflowService: workflowSvc,
    engine: {
      getActiveLoop: () => undefined,
      emitWorkflowEvent: () => {},
      getModifyVisits: () => ({ addNodeCount: 0, callCount: 0, confirmationPromptCount: 0 }),
      bumpModifyVisits: () => {},
      getPendingApproval: () => undefined,
      setPendingApproval: () => {},
      deletePendingApproval: () => {},
    } as unknown as ModifyWorkflowHandlerDeps['engine'],
    chatPoster,
    runId: 'run_x',
    currentNodeId: 'n1',
    agentId,
  };
}

/**
 * Extract the structured modify_workflow payload from a ToolResult. Under the
 * CL6 contract a non-applied rejection is `{ success:false, error: JSON }`
 * (loop-visible failure) while a success/awaitingDecision is
 * `{ success:true, output: JSON }`; parse whichever field carries the payload
 * so the topology assertions still inspect it.
 */
function parseOut(result: { success: boolean; output?: unknown; error?: unknown }): Record<string, unknown> {
  if (result.success) {
    return typeof result.output === 'string'
      ? (JSON.parse(result.output) as Record<string, unknown>)
      : (result as any);
  }
  return typeof result.error === 'string'
    ? (JSON.parse(result.error) as Record<string, unknown>)
    : (result as any);
}

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  workflowSvc = new WorkflowService(getDb());

  const db = getDb();
  agentId = ids.agentEntity();
  jobId = ids.job();

  db.insert(agentEntities).values({
    id: agentId,
    serverId: 'srv_test',
    name: 'test',
    sortOrder: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as any).run();

  db.insert(jobs).values({
    id: jobId,
    serverId: 'srv_test',
    projectId: 'proj_test',
    agentId,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as any).run();

  workflowSvc.saveForAgent(agentId, baseDef);
  workflowSvc.forkForJob(jobId, agentId);

  chatPoster = {
    post: (): boolean => true,
    postToChannel: (): boolean => false,
  };
});

describe('handleModifyWorkflow — observe half (CL5)', () => {
  it('error result carries the FULL current topology of the pre-mutation def', async () => {
    // delete_node of a non-existent id → validateOps fails → validation_error.
    const r = await handleModifyWorkflow({
      ops: [{ kind: 'delete_node', nodeId: 'does_not_exist' }],
      reason: 'remove a node that is not there',
    }, makeDeps());

    // CL6: a non-applied rejection is now a loop-visible FAILURE
    // (success:false), with the full structured payload — including the
    // CL5 `topology` — preserved in `error`.
    expect(r.success).toBe(false);
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');

    // topology present and is the WHOLE current graph.
    expect(typeof out.topology).toBe('string');
    const currentDef = workflowSvc.getJobWorkflow(jobId)!.definition;
    expect(out.topology).toBe(formatFullTopology(currentDef));
    for (const node of currentDef.nodes) {
      expect(out.topology as string).toContain(node.id);
    }
  });

  it('success result carries the FULL post-apply topology (whole graph, not local neighborhood)', async () => {
    const r = await handleModifyWorkflow({
      ops: [
        { kind: 'add_node', localRef: 'm', node: { type: 'terminal', data: { command: 'echo m' } } },
        { kind: 'add_edge', edge: { source: 'n2', target: '@m', data: { description: 'go to m' } } },
      ],
      reason: 'extend the pipeline',
    }, makeDeps());

    expect(r.success).toBe(true);
    const out = parseOut(r as any);
    expect(out.applied).toBe(true);

    const appliedDef = workflowSvc.getJobWorkflow(jobId)!.definition;
    expect(out.topology).toBe(formatFullTopology(appliedDef));

    // Whole graph: contains the newly added node id AND the original nodes,
    // not just the current-node neighborhood the legacy formatter emitted.
    const addedNodeIds = out.addedNodeIds as string[];
    expect(addedNodeIds.length).toBe(1);
    expect(out.topology as string).toContain(addedNodeIds[0]);
    expect(out.topology as string).toContain('trigger_1');
    expect(out.topology as string).toContain('n1');
    expect(out.topology as string).toContain('n2');
  });
});
