/**
 * Unit tests for the shared handleModifyWorkflow handler extracted from
 * ServerToolExecutor.executeModifyWorkflow.
 *
 * These tests verify the handler directly (not through ServerToolExecutor) so
 * they exercise the shared path that is used by all three agentic-mode
 * executors (terminal / http / file) in addition to the agent node.
 *
 * WorkflowService is backed by an in-memory SQLite database so
 * saveJobWorkflow + getJobWorkflow run real validation.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from './service.js';
import { handleModifyWorkflow, buildModifyWorkflowTool, type ModifyWorkflowHandlerDeps } from './modifyWorkflowTool.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { AgentChatPoster } from './claudeTypes.js';
import { CAPS } from './resourceCaps.js';
import { pinDestructiveApprovalEnabled } from './destructiveApprovalPolicy.testenv.js';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

let workflowSvc: WorkflowService;
let agentId: string;
let jobId: string;
let postedChats: string[];
let chatPoster: AgentChatPoster;
let stubLoopHandle: { awaitNextUserMessage: ReturnType<typeof vi.fn> };
let stubEngine: any;

/**
 * Minimal valid workflow definition: trigger → n1 → n2.
 * n1 is the "currently executing" node in most tests.
 */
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

function makeDeps(overrides?: {
  jobIdOverride?: string | null;
  currentNodeId?: string;
}): Parameters<typeof handleModifyWorkflow>[1] {
  const resolvedJobId = overrides?.jobIdOverride !== undefined ? overrides.jobIdOverride : jobId;
  // Template target uses the real agentId (seeded in beforeEach) so FK constraints are satisfied.
  const target = resolvedJobId
    ? { kind: 'job' as const, jobId: resolvedJobId, agentEntityId: agentId, runId: 'run_x', nodeId: overrides?.currentNodeId ?? 'n1' }
    : { kind: 'template' as const, agentEntityId: agentId };
  return {
    target,
    workflowService: workflowSvc,
    engine: stubEngine,
    chatPoster,
    runId: 'run_x',
    currentNodeId: overrides?.currentNodeId ?? 'n1',
    agentId,
  };
}

/**
 * Extract the structured modify_workflow payload from a ToolResult.
 *
 * CL6 contract: a SUCCESSFUL apply (or an `awaitingDecision` pause) is
 * `{ success:true, output: JSON }`; every genuine non-applied REJECTION is
 * `{ success:false, error: JSON }` (so `ToolAgentLoop` registers it as a
 * tool failure and fires its consecutive-failure reflection). Either way the
 * agent receives the full structured payload — this helper parses whichever
 * field carries it so the existing `out.rejected` / `out.applied`
 * assertions keep verifying the payload under the corrected contract.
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

// ---------------------------------------------------------------------------
// Setup
// ---------------------------------------------------------------------------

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

  postedChats = [];
  chatPoster = {
    post: (args: { jobId: string; agentId: string | null; message: string }): boolean => {
      postedChats.push(args.message);
      return true;
    },
    postToChannel: (_args: { channelId: string; message: string }): boolean => {
      return false;
    },
  };
  stubLoopHandle = { awaitNextUserMessage: vi.fn() };

  // Per-run modify-visit counters mirroring the engine surface.
  const visitsByRun = new Map<string, { addNodeCount: number; callCount: number; confirmationPromptCount: number }>();
  visitsByRun.set('run_x', { addNodeCount: 0, callCount: 0, confirmationPromptCount: 0 });

  // Pending approvals map mirroring the engine surface.
  const approvals = new Map<string, { opsHash: string; jobId: string; runId: string }>();

  stubEngine = {
    getActiveLoop: (_jobId: string) => stubLoopHandle,
    emitWorkflowEvent: vi.fn(),
    getModifyVisits: (runId: string) => visitsByRun.get(runId),
    bumpModifyVisits: (runId: string, field: 'addNodeCount' | 'callCount' | 'confirmationPromptCount', delta: number) => {
      const v = visitsByRun.get(runId);
      if (v) v[field] += delta;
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

// ---------------------------------------------------------------------------
// Core handler tests
// ---------------------------------------------------------------------------

describe('handleModifyWorkflow', () => {
  // This suite exercises the destructive-op confirmation gate. Production
  // defaults the gate OFF (destructiveApprovalPolicy.ts: the agent applies
  // destructive edits without a prompt); pin it ON here so the gate
  // machinery stays covered for re-enable. The production default is
  // covered by the "approval-disabled bypass" suite below.
  pinDestructiveApprovalEnabled();

  it('applies additive batch immediately and emits workflow.graph.mutated', async () => {
    const result = await handleModifyWorkflow({
      ops: [{ kind: 'add_node', localRef: 'newA', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'extend',
    }, makeDeps());

    expect(result.success).toBe(true);
    const out = parseOut(result as any);
    expect(out.applied).toBe(true);
    expect((out.addedNodeIds as string[]).length).toBe(1);
    expect((out.localRefs as Record<string, string>).newA).toBeDefined();
    expect(postedChats.length).toBe(0);
    expect(stubEngine.emitWorkflowEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'workflow.graph.mutated' }),
    );
  });

  it('applied node is present in the saved workflow definition', async () => {
    const result = await handleModifyWorkflow({
      ops: [{ kind: 'add_node', localRef: 'myNode', node: { type: 'terminal', data: { command: 'echo work' } } }],
      reason: 'add agent node',
    }, makeDeps());

    const out = parseOut(result as any);
    expect(out.applied).toBe(true);
    const newId = (out.localRefs as Record<string, string>).myNode;
    const jw = workflowSvc.getJobWorkflow(jobId)!;
    expect(jw.definition.nodes.map((n: any) => n.id)).toContain(newId);
  });

  it('destructive batch posts chat and returns awaitingDecision with token', async () => {
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('yes please');
    const result = await handleModifyWorkflow({
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'cleanup',
    }, makeDeps());

    const out = parseOut(result as any);
    expect(out.applied).toBe(false);
    expect(out.awaitingDecision).toBe(true);
    expect(out.userReply).toBe('yes please');
    expect(typeof out.pendingApprovalToken).toBe('string');
    expect(postedChats.length).toBe(1);
    expect(postedChats[0]).toMatch(/Delete edge/);
    expect(stubEngine.emitWorkflowEvent).not.toHaveBeenCalled();
    // Edge still present:
    const def = workflowSvc.getJobWorkflow(jobId)!.definition;
    expect(def.edges.find((e: any) => e.id === 'e1')).toBeDefined();
  });

  it('two-call dance: first call returns token, second call applies', async () => {
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('confirmed');
    const ops = [{ kind: 'delete_edge' as const, edgeId: 'e1' }];

    const firstResult = await handleModifyWorkflow({ ops, reason: 'cleanup' }, makeDeps());
    const firstOut = parseOut(firstResult as any);
    expect(firstOut.applied).toBe(false);
    const token = firstOut.pendingApprovalToken as string;
    expect(typeof token).toBe('string');

    const secondResult = await handleModifyWorkflow({ ops, reason: 'cleanup', pendingApprovalToken: token }, makeDeps());
    const secondOut = parseOut(secondResult as any);
    expect(secondOut.applied).toBe(true);
    expect(postedChats.length).toBe(1); // only on the first call
    const def = workflowSvc.getJobWorkflow(jobId)!.definition;
    expect(def.edges.find((e: any) => e.id === 'e1')).toBeUndefined();
    expect(stubEngine.emitWorkflowEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'workflow.graph.mutated', jobId }),
    );
  });

  it('rejects when pendingApprovalToken hash mismatches (ops changed after approval)', async () => {
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('ok');
    const ops = [{ kind: 'delete_edge' as const, edgeId: 'e1' }];

    const firstResult = await handleModifyWorkflow({ ops, reason: 'cleanup' }, makeDeps());
    const firstOut = parseOut(firstResult as any);
    const token = firstOut.pendingApprovalToken as string;

    const r = await handleModifyWorkflow({
      ops: [{ kind: 'delete_node', nodeId: 'n2' }],
      reason: 'sneaky',
      pendingApprovalToken: token,
    }, makeDeps());
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect((out.message as string)).toMatch(/hash mismatch/);
  });

  it('rejects unknown pendingApprovalToken', async () => {
    const r = await handleModifyWorkflow({
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'sneaky',
      pendingApprovalToken: 'nonexistent-token-xyz',
    }, makeDeps());
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect((out.message as string)).toMatch(/unknown pendingApprovalToken/);
  });

  it('rejects validation_error when validateOps rejects (deleting current node)', async () => {
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('yes');
    const ops = [{ kind: 'delete_node' as const, nodeId: 'n1' }];

    const firstResult = await handleModifyWorkflow({ ops, reason: 'bad idea' }, makeDeps({ currentNodeId: 'n1' }));
    const firstOut = parseOut(firstResult as any);
    // Up-front validation should catch this before the confirmation gate.
    expect(firstOut.applied).toBe(false);
    expect(firstOut.rejected).toBe('validation_error');
    expect((firstOut.message as string)).toMatch(/currently-executing/);
    expect(postedChats.length).toBe(0);
  });

  it('per-run counters survive across multiple handler calls sharing the same engine stub', async () => {
    // Two calls on different nodes but same run — callCount must accumulate.
    await handleModifyWorkflow({
      ops: [{ kind: 'add_node', localRef: 'a', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'first',
    }, makeDeps({ currentNodeId: 'n1' }));

    await handleModifyWorkflow({
      ops: [{ kind: 'add_node', localRef: 'b', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'second',
    }, makeDeps({ currentNodeId: 'n2' }));

    const visits = stubEngine.getModifyVisits('run_x');
    expect(visits.callCount).toBe(2);
    expect(visits.addNodeCount).toBe(2);
  });

  it('invalid destructive batch rejects up front without posting chat or burning confirmation quota', async () => {
    const r = await handleModifyWorkflow({
      ops: [{ kind: 'delete_node', nodeId: 'n1' }],
      reason: 'invalid — deleting current node',
    }, makeDeps({ currentNodeId: 'n1' }));

    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect(postedChats.length).toBe(0);
    expect(stubEngine.getModifyVisits('run_x').confirmationPromptCount).toBe(0);
  });

  it('destructive batch that produces a schema-invalid def rejects up front (no prompt, no quota)', async () => {
    const r = await handleModifyWorkflow({
      ops: [
        { kind: 'delete_edge', edgeId: 'e1' },
        { kind: 'add_node', node: { type: 'terminal', data: {} } }, // missing required `command`
      ],
      reason: 'invalid schema after apply',
    }, makeDeps({ currentNodeId: 'n1' }));

    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect(postedChats.length).toBe(0);
    expect(stubEngine.getModifyVisits('run_x').confirmationPromptCount).toBe(0);
  });

  it('destructive batch that violates multi-edge description rule rejects up front', async () => {
    const r = await handleModifyWorkflow({
      ops: [
        { kind: 'update_node', nodeId: 'n2', patch: { instructions: 'destructive marker' } },
        { kind: 'add_node', localRef: 'x', node: { type: 'terminal', data: { command: 'echo ok' } } },
        { kind: 'add_edge', edge: { source: 'n1', target: '@x' } },
      ],
      reason: 'second outgoing edge without description',
    }, makeDeps({ currentNodeId: 'n1' }));

    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect(out.message).toMatch(/description is required/);
    expect(postedChats.length).toBe(0);
    expect(stubEngine.getModifyVisits('run_x').confirmationPromptCount).toBe(0);
  });

  it('after MAX_CONFIRMATION_PROMPTS_PER_RUN, destructive ops auto-reject without chat', async () => {
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('no');
    const deps = makeDeps();
    for (let i = 0; i < CAPS.MAX_CONFIRMATION_PROMPTS_PER_RUN; i++) {
      await handleModifyWorkflow({
        ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
        reason: `try ${i}`,
      }, deps);
    }
    postedChats = [];
    const r = await handleModifyWorkflow({
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'one too many',
    }, deps);
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('confirmation_quota_exhausted');
    expect(postedChats.length).toBe(0);
  });

  it('rejects when awaitNextUserMessage rejects (run aborted) — no silent timeout fallback', async () => {
    // Previously this gate had a 5-minute silent timeout that returned
    // rejected:'timeout' and let the agent keep going. That path is gone:
    // confirmation now blocks indefinitely on the user, and the only
    // rejection path is run-abort.
    stubLoopHandle.awaitNextUserMessage.mockRejectedValue(new Error('awaitNextUserMessage: aborted'));
    const r = await handleModifyWorkflow({
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'x',
    }, makeDeps());
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('unsupported');
    expect(out.message).toMatch(/aborted/);
  });

  it('resolves thenTakeEdgeId @ref into the generated edge id', async () => {
    const r = await handleModifyWorkflow({
      ops: [
        { kind: 'add_node', localRef: 'm', node: { type: 'terminal', data: { command: 'echo ok' } } },
        { kind: 'add_edge', localRef: 'newE', edge: { source: 'n2', target: '@m' } },
      ],
      reason: 'extend',
      thenTakeEdgeId: '@newE',
    }, makeDeps({ currentNodeId: 'n2' }));

    const out = parseOut(r as any);
    expect(out.applied).toBe(true);
    expect(out.takenEdgeId).toBe((out.localRefs as Record<string, string>).newE);
  });

  it('includes post-apply topology in the applied output', async () => {
    const r = await handleModifyWorkflow({
      ops: [
        { kind: 'add_node', localRef: 'm', node: { type: 'terminal', data: { command: 'echo next' } } },
        { kind: 'add_edge', edge: { source: 'n2', target: '@m', data: { description: 'go to m' } } },
      ],
      reason: 'extend',
    }, makeDeps({ currentNodeId: 'n2' }));

    const out = parseOut(r as any);
    expect(out.applied).toBe(true);
    expect(typeof out.topology).toBe('string');
    // CL5: success topology is now the FULL whole-graph render
    // (formatFullTopology) — every node + every edge, no run-state "Current
    // node:" header — so the agent observes the entire post-apply graph and
    // self-corrects from reality rather than the local neighborhood.
    expect(out.topology as string).toMatch(/^Nodes:/);
    expect(out.topology as string).toMatch(/trigger_1 \[trigger\]/);
    expect(out.topology as string).toMatch(/n1 \[terminal\]/);
    expect(out.topology as string).toMatch(/n2 \[terminal\]/);
    expect(out.topology as string).toMatch(/go to m/);
  });

  it('template target (null jobId) applies to agent workflow without error', async () => {
    // With target-dispatched routing, a null jobId selects template mode —
    // the handler loads/saves via getOrCreateForAgent instead of getJobWorkflow.
    const r = await handleModifyWorkflow({
      ops: [{ kind: 'add_node', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'test',
    }, makeDeps({ jobIdOverride: null }));
    expect(r.success).toBe(true);
    const out = parseOut(r as any);
    expect(out.applied).toBe(true);
  });

  it('rejects with validation_error on empty ops', async () => {
    const r = await handleModifyWorkflow({ ops: [], reason: 'x' }, makeDeps());
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
  });

  it('rejects with validation_error on missing reason', async () => {
    const r = await handleModifyWorkflow({
      ops: [{ kind: 'add_node', node: { type: 'terminal', data: { command: 'echo ok' } } }],
    }, makeDeps());
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
  });

  it('approval token covers thenTakeEdgeId — changing route between calls invalidates token', async () => {
    // Seed a def with two described outgoing edges from n1.
    workflowSvc.saveJobWorkflow(jobId, {
      nodes: baseDef.nodes,
      edges: [
        { id: 'eA', source: 'n1', target: 'n2', data: { description: 'A', isDefault: true } },
        { id: 'eB', source: 'n1', target: 'trigger_1', data: { description: 'B' } },
      ],
    });
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('yes');
    const deps = makeDeps({ currentNodeId: 'n1' });

    const first = await handleModifyWorkflow({
      ops: [{ kind: 'update_node', nodeId: 'n2', patch: { instructions: 'changed' } }],
      reason: 'tweak n2',
      thenTakeEdgeId: 'eA',
    }, deps);
    const out1 = parseOut(first as any);
    const token = out1.pendingApprovalToken as string;

    // Same ops, DIFFERENT thenTakeEdgeId — should fail hash check.
    const second = await handleModifyWorkflow({
      ops: [{ kind: 'update_node', nodeId: 'n2', patch: { instructions: 'changed' } }],
      reason: 'tweak n2',
      thenTakeEdgeId: 'eB',
      pendingApprovalToken: token,
    }, deps);
    const out2 = parseOut(second as any);
    expect(out2.applied).toBe(false);
    expect(out2.rejected).toBe('validation_error');
    expect(out2.message).toMatch(/approved-scope hash mismatch/);
  });
});

// ---------------------------------------------------------------------------
// buildModifyWorkflowTool tests
// ---------------------------------------------------------------------------

describe('buildModifyWorkflowTool', () => {
  it('returns a tool definition with name modify_workflow', () => {
    const tool = buildModifyWorkflowTool();
    expect(tool.name).toBe('modify_workflow');
  });

  it('requires ops and reason in the input schema', () => {
    const tool = buildModifyWorkflowTool();
    expect(tool.input_schema.required).toContain('ops');
    expect(tool.input_schema.required).toContain('reason');
  });

  it('includes pendingApprovalToken and thenTakeEdgeId as optional properties', () => {
    const tool = buildModifyWorkflowTool();
    const props = (tool.input_schema as any).properties;
    expect(props.pendingApprovalToken).toBeDefined();
    expect(props.thenTakeEdgeId).toBeDefined();
    // Neither should be in the required list.
    expect(tool.input_schema.required).not.toContain('pendingApprovalToken');
    expect(tool.input_schema.required).not.toContain('thenTakeEdgeId');
  });

  it('description mentions the two-call flow for destructive ops', () => {
    const tool = buildModifyWorkflowTool();
    expect(tool.description).toMatch(/pendingApprovalToken/);
    expect(tool.description).toMatch(/two-call/);
  });
});

// ---------------------------------------------------------------------------
// Capability gates (chatPoster / awaitNextUserMessage)
// ---------------------------------------------------------------------------

describe('destructive op capability gates', () => {
  // Capability checks only run once an op is classified destructive — pin
  // the gate ON (production default is OFF; see the bypass suite below).
  pinDestructiveApprovalEnabled();

  it('rejects upfront with no side effect when chatPoster is missing', async () => {
    // No chat surface → the user can't reply → the await would sit on a
    // 5-minute timeout and return rejected:'timeout'. Catch this upfront.
    const deps = makeDeps();
    deps.chatPoster = undefined;
    stubLoopHandle.awaitNextUserMessage.mockImplementation(() => {
      throw new Error('await must not be reached');
    });
    const r = await handleModifyWorkflow(
      { ops: [{ kind: 'delete_edge', edgeId: 'e1' }], reason: 'destructive' },
      deps,
    );
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('unsupported');
    expect(out.message).toMatch(/chat surface/);
    expect(postedChats.length).toBe(0);
    expect(stubEngine.getModifyVisits('run_x').confirmationPromptCount).toBe(0);
    expect(stubLoopHandle.awaitNextUserMessage).not.toHaveBeenCalled();
  });

  it('rejects upfront with no side effect when active loop has no awaitNextUserMessage', async () => {
    // Loop registered append-only — happens when a state-loop registers a
    // handle that doesn't support confirmation gating. Must surface as
    // unsupported BEFORE the chat post + quota bump.
    const deps = makeDeps();
    deps.engine = { ...stubEngine, getActiveLoop: () => ({ append: () => {} }) };
    const r = await handleModifyWorkflow(
      { ops: [{ kind: 'delete_edge', edgeId: 'e1' }], reason: 'destructive' },
      deps,
    );
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('unsupported');
    expect(out.message).toMatch(/awaitNextUserMessage/);
    expect(postedChats.length).toBe(0);
    expect(stubEngine.getModifyVisits('run_x').confirmationPromptCount).toBe(0);
  });

  it('rejects upfront when chatPoster.post returns false (headless run with no channelId)', async () => {
    // P2 regression: production chatPoster exists whenever channelService is
    // wired, but post() no-ops (returns false) for jobs that have no backing
    // channelId. Without checking the return value, the handler would bump
    // quota then block on awaitNextUserMessage for 5 minutes. The fix: post,
    // check return, bail with unsupported BEFORE bumping quota.
    const deps = makeDeps();
    deps.chatPoster = {
      post: () => false, // headless: chatPoster wired but no channel to deliver to
      postToChannel: () => false,
    };
    stubLoopHandle.awaitNextUserMessage.mockImplementation(() => {
      throw new Error('await must not be reached');
    });
    const r = await handleModifyWorkflow(
      { ops: [{ kind: 'delete_edge', edgeId: 'e1' }], reason: 'destructive' },
      deps,
    );
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('unsupported');
    expect(out.message).toMatch(/no backing chat channel/);
    // Quota NOT bumped: post returning false is treated as no real
    // confirmation having happened.
    expect(stubEngine.getModifyVisits('run_x').confirmationPromptCount).toBe(0);
    expect(stubLoopHandle.awaitNextUserMessage).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// extractTakenEdgeId
// ---------------------------------------------------------------------------

describe('extractTakenEdgeId', () => {
  function applied(out: Record<string, unknown>): { success: true; output: string } {
    return { success: true, output: JSON.stringify(out) };
  }

  it('returns the takenEdgeId from an applied result', async () => {
    const { extractTakenEdgeId } = await import('./modifyWorkflowTool.js');
    expect(extractTakenEdgeId(applied({ applied: true, takenEdgeId: 'edge_x' }))).toBe('edge_x');
  });

  it('returns undefined for additive apply without thenTakeEdgeId', async () => {
    const { extractTakenEdgeId } = await import('./modifyWorkflowTool.js');
    expect(extractTakenEdgeId(applied({ applied: true }))).toBeUndefined();
  });

  it('returns undefined for awaitingDecision', async () => {
    const { extractTakenEdgeId } = await import('./modifyWorkflowTool.js');
    expect(extractTakenEdgeId(applied({ applied: false, awaitingDecision: true, takenEdgeId: 'edge_x' }))).toBeUndefined();
  });

  it('returns undefined for rejected', async () => {
    const { extractTakenEdgeId } = await import('./modifyWorkflowTool.js');
    expect(extractTakenEdgeId(applied({ applied: false, rejected: 'validation_error' }))).toBeUndefined();
  });

  it('returns undefined for non-JSON output', async () => {
    const { extractTakenEdgeId } = await import('./modifyWorkflowTool.js');
    expect(extractTakenEdgeId({ success: true, output: 'not json' })).toBeUndefined();
  });

  it('returns undefined for failed ToolResult', async () => {
    const { extractTakenEdgeId } = await import('./modifyWorkflowTool.js');
    expect(extractTakenEdgeId({ success: false, error: 'boom' })).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// buildModifyWorkflowTool dual-variant tests
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Template target tests
// ---------------------------------------------------------------------------

describe('handleModifyWorkflow with template target', () => {
  const fakeWorkflowSvc = (initial = { nodes: [], edges: [] }) => {
    let stored: any = { ...initial };
    return {
      ensureDefaultForAgent: (_id: string) => ({ id: 'aw1', agentId: 'a1', version: 1, definition: stored, updatedAt: 0 }),
      saveForAgent: (_id: string, def: any) => { stored = def; return { id: 'aw1', agentId: 'a1', version: 2, definition: stored, updatedAt: 0 }; },
      validate: (_def: any) => { /* no-op */ },
      getJobWorkflow: () => null,
      saveJobWorkflow: () => { throw new Error('saveJobWorkflow must not be called in template mode'); },
    } as any;
  };

  it('saves to agent template (not job) and never touches saveJobWorkflow', async () => {
    const svc = fakeWorkflowSvc();
    const result = await handleModifyWorkflow(
      {
        ops: [{ kind: 'add_node', node: { type: 'chat', data: { instructions: 'hi' } } }],
        reason: 'add chat',
      },
      {
        target: { kind: 'template', agentEntityId: 'a1' },
        workflowService: svc,
        runId: 'session-1',
        currentNodeId: '',
        agentId: 'a1',
      } as ModifyWorkflowHandlerDeps,
    );
    expect(result.success).toBe(true);
    const out = JSON.parse((result as any).output);
    expect(out.applied).toBe(true);
    expect(out.addedNodeIds).toHaveLength(1);
  });
});

describe('buildModifyWorkflowTool dual variants', () => {
  it('returns job-flavored description by default', () => {
    const tool = buildModifyWorkflowTool();
    expect(tool.description).toMatch(/job/i);
    expect(tool.description).toMatch(/forked workflow/i);
  });

  it('returns template-flavored description when targetKind=template', () => {
    const tool = buildModifyWorkflowTool({ targetKind: 'template' });
    expect(tool.description).toMatch(/template/i);
    expect(tool.description).not.toMatch(/forked workflow/i);
  });

  it('shares the same input_schema across variants', () => {
    const a = buildModifyWorkflowTool();
    const b = buildModifyWorkflowTool({ targetKind: 'template' });
    expect(a.input_schema).toEqual(b.input_schema);
  });
});

// ---------------------------------------------------------------------------
// Production default: approval gate DISABLED — destructive ops apply directly
// ---------------------------------------------------------------------------

describe('handleModifyWorkflow — approval-disabled bypass (production default)', () => {
  // No pin: exercises the real production default (destructiveApprovalPolicy
  // OFF). A destructive batch must apply immediately with NO chat prompt and
  // NO awaitingDecision pause — the agent does what it thinks is right.
  it('applies a destructive delete batch immediately without any confirmation prompt', async () => {
    const result = await handleModifyWorkflow({
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }, { kind: 'delete_node', nodeId: 'n2' }],
      reason: 'cleanup',
    }, makeDeps());

    const out = parseOut(result as any);
    expect(out.applied).toBe(true);
    expect(out.awaitingDecision).toBeUndefined();
    expect(out.pendingApprovalToken).toBeUndefined();
    expect(postedChats.length).toBe(0);
    expect(stubLoopHandle.awaitNextUserMessage).not.toHaveBeenCalled();

    const def = workflowSvc.getJobWorkflow(jobId)!.definition;
    expect(def.edges.find((e: any) => e.id === 'e1')).toBeUndefined();
    expect(def.nodes.find((n: any) => n.id === 'n2')).toBeUndefined();
  });
});
