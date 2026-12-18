/**
 * Bound-failed-mutations tests for handleModifyWorkflow (CL6).
 *
 * Contract:
 *   - Every NON-APPLIED rejection (validation_error / unsupported / quota /
 *     rejected_by_user) returns a ToolResult with `success === false` and
 *     `error` set to a JSON string that still parses to the full structured
 *     payload (rejected / message / topology). This is what trips
 *     ToolAgentLoop's consecutive-same-tool-failure → [REFLECTION:TOOL_FAILURE]
 *     machinery, which `success:true` (the old wrong-by-design contract)
 *     silently defeated.
 *   - A successful apply still returns `success === true`.
 *   - `awaitingDecision` is a deliberate pause, NOT a failure — it stays
 *     `success:true` and must NOT count toward the failed-attempt streak.
 *   - After MAX_CONSECUTIVE_FAILED_MODIFY genuine non-applied rejections in
 *     one run, the handler returns a TERMINAL stop-and-ask directive
 *     (rejected:'too_many_failed_attempts') mentioning inspect_workflow and
 *     "do NOT retry blindly".
 *   - A successful apply (or an awaitingDecision pause) BETWEEN failures
 *     RESETS the streak counter.
 *
 * Backed by an in-memory SQLite WorkflowService with a STATEFUL engine stub
 * whose per-run modify-visit counters persist across handler calls (mirroring
 * the real engine), so the consecutive-failure counter survives node hops.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from './service.js';
import { handleModifyWorkflow, type ModifyWorkflowHandlerDeps } from './modifyWorkflowTool.js';
import { CAPS } from './resourceCaps.js';
import { pinDestructiveApprovalEnabled } from './destructiveApprovalPolicy.testenv.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { AgentChatPoster } from './claudeTypes.js';

let workflowSvc: WorkflowService;
let agentId: string;
let jobId: string;
let chatPoster: AgentChatPoster;
let stubEngine: any;
let stubLoopHandle: { awaitNextUserMessage: ReturnType<typeof vi.fn> };

const baseDef: WorkflowDefinition = {
  nodes: [
    { id: 'trigger_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'n1', type: 'terminal', position: { x: 200, y: 0 }, data: { command: 'echo n1' } },
    { id: 'n2', type: 'terminal', position: { x: 400, y: 0 }, data: { command: 'echo n2' } },
  ],
  edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
};

function makeDeps(): Parameters<typeof handleModifyWorkflow>[1] {
  const target = { kind: 'job' as const, jobId, agentEntityId: agentId, runId: 'run_x', nodeId: 'n1' };
  return {
    target,
    workflowService: workflowSvc,
    engine: stubEngine,
    chatPoster,
    runId: 'run_x',
    currentNodeId: 'n1',
    agentId,
  };
}

/** A batch that always fails up-front validation (deletes a node that does not exist). */
const FAILING_OPS = [{ kind: 'delete_node' as const, nodeId: 'does_not_exist' }];

/** A batch that always applies cleanly (additive). */
function successfulOps() {
  return [{ kind: 'add_node' as const, localRef: `s_${Math.random().toString(36).slice(2, 8)}`, node: { type: 'terminal' as const, data: { command: 'echo ok' } } }];
}

function parseFailure(result: { success: boolean; error?: unknown }): Record<string, unknown> {
  expect(result.success).toBe(false);
  expect(typeof result.error).toBe('string');
  return JSON.parse(result.error as string) as Record<string, unknown>;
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
  stubLoopHandle = { awaitNextUserMessage: vi.fn() };

  // STATEFUL per-run visit counters, mirroring the real engine: state
  // survives across handler calls in the same run.
  const visitsByRun = new Map<string, Record<string, number>>();
  visitsByRun.set('run_x', { addNodeCount: 0, callCount: 0, confirmationPromptCount: 0, consecutiveFailedModify: 0 });
  const approvals = new Map<string, { opsHash: string; jobId: string; runId: string }>();

  stubEngine = {
    getActiveLoop: (_jobId: string) => stubLoopHandle,
    emitWorkflowEvent: vi.fn(),
    getModifyVisits: (runId: string) => visitsByRun.get(runId),
    bumpModifyVisits: (runId: string, field: string, delta: number) => {
      const v = visitsByRun.get(runId);
      if (v) v[field] = (v[field] ?? 0) + delta;
    },
    getPendingApproval: (token: string) => approvals.get(token),
    setPendingApproval: (token: string, entry: { opsHash: string; jobId: string; runId: string }) => {
      approvals.set(token, entry);
    },
    deletePendingApproval: (token: string) => {
      approvals.delete(token);
    },
  };
});

describe('handleModifyWorkflow — bound failed mutations (CL6)', () => {
  // Exercises the destructive-op confirmation gate (awaitingDecision path).
  // Production defaults the gate OFF (destructiveApprovalPolicy.ts); pin ON
  // here to keep the bound-failure semantics covered for re-enable.
  pinDestructiveApprovalEnabled();

  it('a non-applied validation_error returns success:false with the full payload in error', async () => {
    const r = await handleModifyWorkflow(
      { ops: FAILING_OPS, reason: 'remove a node that is not there' },
      makeDeps(),
    );

    expect(r.success).toBe(false);
    const out = parseFailure(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect(typeof out.message).toBe('string');
    // Full structured payload preserved — including the CL5 topology field.
    expect(typeof out.topology).toBe('string');
    const currentDef = workflowSvc.getJobWorkflow(jobId)!.definition;
    for (const node of currentDef.nodes) {
      expect(out.topology as string).toContain(node.id);
    }
  });

  it('a successful apply still returns success:true', async () => {
    const r = await handleModifyWorkflow(
      { ops: successfulOps(), reason: 'extend' },
      makeDeps(),
    );
    expect(r.success).toBe(true);
    const out = JSON.parse((r as any).output);
    expect(out.applied).toBe(true);
  });

  it('awaitingDecision is NOT a failure: stays success:true and does not count toward the streak', async () => {
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('let me think');
    const r = await handleModifyWorkflow(
      { ops: [{ kind: 'delete_edge', edgeId: 'e1' }], reason: 'cleanup' },
      makeDeps(),
    );
    expect(r.success).toBe(true);
    const out = JSON.parse((r as any).output);
    expect(out.awaitingDecision).toBe(true);
    expect(stubEngine.getModifyVisits('run_x').consecutiveFailedModify).toBe(0);
  });

  it('hard stop after MAX_CONSECUTIVE_FAILED_MODIFY consecutive non-applied rejections', async () => {
    const deps = makeDeps();
    let last: any;
    for (let i = 0; i < CAPS.MAX_CONSECUTIVE_FAILED_MODIFY; i++) {
      last = await handleModifyWorkflow({ ops: FAILING_OPS, reason: `attempt ${i}` }, deps);
      expect(last.success).toBe(false);
    }
    // The MAX-th call (the one that brings the streak to >= cap) is terminal.
    const out = parseFailure(last);
    expect(out.rejected).toBe('too_many_failed_attempts');
    expect(out.message as string).toMatch(/inspect_workflow/);
    expect(out.message as string).toMatch(/do NOT retry blindly/i);
    expect(typeof out.topology).toBe('string');
  });

  it('a successful apply BETWEEN failures RESETS the streak (3 fail, 1 ok, 3 fail → no terminal yet)', async () => {
    const deps = makeDeps();

    for (let i = 0; i < 3; i++) {
      const r = await handleModifyWorkflow({ ops: FAILING_OPS, reason: `pre ${i}` }, deps);
      const out = parseFailure(r as any);
      expect(out.rejected).toBe('validation_error'); // not terminal yet
    }

    // Successful apply resets the streak.
    const ok = await handleModifyWorkflow({ ops: successfulOps(), reason: 'reset' }, deps);
    expect(ok.success).toBe(true);
    expect(stubEngine.getModifyVisits('run_x').consecutiveFailedModify).toBe(0);

    // Three more failures: still NOT terminal because the counter reset.
    let last: any;
    for (let i = 0; i < 3; i++) {
      last = await handleModifyWorkflow({ ops: FAILING_OPS, reason: `post ${i}` }, deps);
    }
    const out = parseFailure(last);
    expect(out.rejected).toBe('validation_error');
    expect(out.rejected).not.toBe('too_many_failed_attempts');
  });

  it('an awaitingDecision pause BETWEEN failures also RESETS the streak', async () => {
    const deps = makeDeps();

    for (let i = 0; i < 3; i++) {
      const r = await handleModifyWorkflow({ ops: FAILING_OPS, reason: `pre ${i}` }, deps);
      expect(r.success).toBe(false);
    }

    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('hmm');
    const paused = await handleModifyWorkflow(
      { ops: [{ kind: 'delete_edge', edgeId: 'e1' }], reason: 'destructive pause' },
      deps,
    );
    expect(paused.success).toBe(true);
    expect(stubEngine.getModifyVisits('run_x').consecutiveFailedModify).toBe(0);

    let last: any;
    for (let i = 0; i < 3; i++) {
      last = await handleModifyWorkflow({ ops: FAILING_OPS, reason: `post ${i}` }, deps);
    }
    const out = parseFailure(last);
    expect(out.rejected).toBe('validation_error');
  });
});
