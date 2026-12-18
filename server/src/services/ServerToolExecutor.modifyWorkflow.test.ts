/**
 * Unit tests for the modify_workflow tool in ServerToolExecutor.
 *
 * Replaces the five legacy graph_* tool tests with a single handler that uses
 * the pure validator/applier module, applies destructive-op chat confirmation,
 * and emits the workflow.graph.mutated event.
 *
 * WorkflowService is backed by an in-memory SQLite database so
 * saveJobWorkflow + getJobWorkflow run real validation.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from '../workflow/service.js';
import { ServerToolExecutor } from './ServerToolExecutor.js';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { AgentChatPoster } from '../workflow/claudeTypes.js';
import { CAPS } from '../workflow/resourceCaps.js';
import { pinDestructiveApprovalEnabled } from '../workflow/destructiveApprovalPolicy.testenv.js';

// ---------------------------------------------------------------------------
// Minimal stubs for required ServerToolExecutor deps
// ---------------------------------------------------------------------------

const stubAgentService = {
  get: () => ({ id: 'agent_test', serverId: 'srv_test' }),
} as any;

const stubConfig = { dataDir: '/tmp' } as any;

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
 * Minimal valid workflow definition with two agent nodes and one edge.
 * n1 is the "currently executing" node (currentNodeId = 'n1').
 * n2 is a secondary node.
 * e1 connects n1 → n2.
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

function makeExecutor(overrides?: {
  jobIdOverride?: string | null;
  currentNodeId?: string;
  eventBus?: any;
  jobService?: any;
  target?: any;
  editorChannelId?: string;
}): ServerToolExecutor {
  return new ServerToolExecutor(
    'agent_test',
    overrides?.jobIdOverride !== undefined ? overrides.jobIdOverride : jobId,
    {
      agentService: stubAgentService,
      config: stubConfig,
      workflowService: workflowSvc,
      runId: 'run_x',
      currentNodeId: overrides?.currentNodeId ?? 'n1',
      chatPoster,
      engine: stubEngine,
      eventBus: overrides?.eventBus,
      jobService: overrides?.jobService,
      target: overrides?.target,
      editorChannelId: overrides?.editorChannelId,
    },
  );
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

  // Fork the base workflow so each test starts with a clean per-job def.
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
  // Per-run modify-visit counters live on the engine in production; the stub
  // engine here mirrors that surface so cap-related tests (call cap,
  // confirmation prompt cap, added-node cap) actually accumulate across calls.
  const visitsByRun = new Map<string, { addNodeCount: number; callCount: number; confirmationPromptCount: number }>();
  visitsByRun.set('run_x', { addNodeCount: 0, callCount: 0, confirmationPromptCount: 0 });
  stubEngine = {
    getActiveLoop: (_jobId: string) => stubLoopHandle,
    emitWorkflowEvent: vi.fn(),
    getModifyVisits: (runId: string) => visitsByRun.get(runId),
    bumpModifyVisits: (runId: string, field: 'addNodeCount' | 'callCount' | 'confirmationPromptCount', delta: number) => {
      const v = visitsByRun.get(runId);
      if (v) v[field] += delta;
    },
  };
});

// ---------------------------------------------------------------------------
// modify_workflow tests
// ---------------------------------------------------------------------------

/**
 * Parse the JSON-encoded ModifyWorkflowOutput from a modify_workflow
 * ToolResult.
 *
 * CL6 contract: an APPLIED change (or an `awaitingDecision` pause) returns
 * `{ success: true, output: <json> }`; every NON-APPLIED rejection
 * (validation_error / unsupported / quota / rejected_by_user /
 * too_many_failed_attempts) now returns `{ success: false, error: <json> }`
 * — `success:false` is deliberate so ToolAgentLoop's consecutive-failure
 * reflection fires (the pre-CL6 `success:true`-on-rejection shape silently
 * defeated it). The structured payload (applied / rejected / message /
 * topology) is identical either way; it just lives in `output` on success
 * and `error` on failure. This helper is the test-layer inverse for BOTH
 * shapes so the structural assertions below stay exactly as strict.
 */
function parseOut(
  result: { success: boolean; output?: unknown; error?: unknown },
): Record<string, unknown> {
  if (result.success) {
    if (typeof result.output !== 'string') return result as any;
    return JSON.parse(result.output) as Record<string, unknown>;
  }
  if (typeof result.error !== 'string') return result as any;
  return JSON.parse(result.error) as Record<string, unknown>;
}

describe('modify_workflow tool', () => {
  // Exercises the destructive-op confirmation gate. Production defaults the
  // gate OFF (destructiveApprovalPolicy.ts); pin ON here to keep the gate
  // machinery covered. Production default is covered by the bypass suite.
  pinDestructiveApprovalEnabled();

  it('applies additive batch immediately and emits workflow.graph.mutated', async () => {
    const executor = makeExecutor();
    const result = await executor.execute('modify_workflow', {
      ops: [{ kind: 'add_node', localRef: 'newA', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'extend',
    });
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

  it('emits jobWorkflow.updated immediately when a job workflow edit applies', async () => {
    const emit = vi.fn();
    const executor = makeExecutor({
      eventBus: { emit },
      jobService: { get: (id: string) => id === jobId ? { channelId: 'ch_job' } : null },
    });

    const result = await executor.execute('modify_workflow', {
      ops: [{ kind: 'add_node', localRef: 'newA', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'extend job fork',
    });

    expect(result.success).toBe(true);
    const jw = workflowSvc.getJobWorkflow(jobId)!;
    expect(emit).toHaveBeenCalledWith('jobWorkflow.updated', jobId, jw.updatedAt, 'ch_job');
  });

  it('emits agentWorkflow.updated immediately when a template workflow edit applies', async () => {
    const emit = vi.fn();
    const executor = makeExecutor({
      jobIdOverride: null,
      currentNodeId: '__design__',
      target: { kind: 'template', agentEntityId: agentId },
      editorChannelId: 'ch_editor',
      eventBus: { emit },
    });

    const result = await executor.execute('modify_workflow', {
      ops: [{ kind: 'add_node', localRef: 'newA', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'extend template',
    });

    expect(result.success).toBe(true);
    const wf = workflowSvc.getForAgent(agentId)!;
    expect(wf.version).toBe(2);
    expect(emit).toHaveBeenCalledWith('agentWorkflow.updated', agentId, 2, 'ch_editor');
    expect(stubEngine.emitWorkflowEvent).not.toHaveBeenCalled();
  });

  it('added node id is present in the saved workflow', async () => {
    const executor = makeExecutor();
    const result = await executor.execute('modify_workflow', {
      ops: [{ kind: 'add_node', localRef: 'myNode', node: { type: 'terminal', data: { command: 'echo work' } } }],
      reason: 'add terminal node',
    });
    const out = parseOut(result as any);
    expect(out.applied).toBe(true);
    const newId = (out.localRefs as Record<string, string>).myNode;
    const jw = workflowSvc.getJobWorkflow(jobId)!;
    expect(jw.definition.nodes.map((n: any) => n.id)).toContain(newId);
  });

  it('destructive batch posts chat and returns awaitingDecision with userReply and pendingApprovalToken', async () => {
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('yes please');
    const executor = makeExecutor();
    const result = await executor.execute('modify_workflow', {
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'cleanup',
    });
    const out = parseOut(result as any);
    expect(out.applied).toBe(false);
    expect(out.awaitingDecision).toBe(true);
    expect(out.userReply).toBe('yes please');
    expect(typeof out.pendingApprovalToken).toBe('string');
    expect((out.pendingApprovalToken as string).length).toBeGreaterThan(0);
    expect(postedChats.length).toBe(1);
    expect(postedChats[0]).toMatch(/Delete edge/);
    // No graph mutation yet:
    expect(stubEngine.emitWorkflowEvent).not.toHaveBeenCalled();
    // Confirm the edge is still there:
    const def = workflowSvc.getJobWorkflow(jobId)!.definition;
    expect(def.edges.find((e: any) => e.id === 'e1')).toBeDefined();
  });

  it('destructive batch two-call dance: first call returns token, second call applies', async () => {
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('confirmed');
    const executor = makeExecutor();
    const ops = [{ kind: 'delete_edge' as const, edgeId: 'e1' }];

    // First call — get the token.
    const firstResult = await executor.execute('modify_workflow', { ops, reason: 'cleanup' });
    const firstOut = parseOut(firstResult as any);
    expect(firstOut.applied).toBe(false);
    expect(firstOut.awaitingDecision).toBe(true);
    const token = firstOut.pendingApprovalToken as string;
    expect(typeof token).toBe('string');

    // Second call — echo token with identical ops → should apply.
    const secondResult = await executor.execute('modify_workflow', { ops, reason: 'cleanup', pendingApprovalToken: token });
    const secondOut = parseOut(secondResult as any);
    expect(secondOut.applied).toBe(true);
    expect(postedChats.length).toBe(1); // posted only on the first call
    const def = workflowSvc.getJobWorkflow(jobId)!.definition;
    expect(def.edges.find((e: any) => e.id === 'e1')).toBeUndefined();
    expect(stubEngine.emitWorkflowEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'workflow.graph.mutated', jobId }),
    );
  });

  it('rejects when pendingApprovalToken does not match ops hash (agent modified ops after approval)', async () => {
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('ok');
    const executor = makeExecutor();
    const ops = [{ kind: 'delete_edge' as const, edgeId: 'e1' }];

    // First call — get token for deleting e1.
    const firstResult = await executor.execute('modify_workflow', { ops, reason: 'cleanup' });
    const firstOut = parseOut(firstResult as any);
    const token = firstOut.pendingApprovalToken as string;

    // Second call — echo token but change the ops (malicious modification).
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'delete_node', nodeId: 'n2' }],  // different ops than approved
      reason: 'sneaky',
      pendingApprovalToken: token,
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect((out.message as string)).toMatch(/hash mismatch/);
  });

  it('rejects unknown pendingApprovalToken', async () => {
    const executor = makeExecutor();
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'sneaky',
      pendingApprovalToken: 'nonexistent-token-12345',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect((out.message as string)).toMatch(/unknown pendingApprovalToken/);
  });

  it('rejects validation_error when validateOps fails (e.g. deletes currently-executing node)', async () => {
    // To test the apply-path validator, we need to get past the destructive-op
    // confirmation gate first via the two-call dance.
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('yes');
    const executor = makeExecutor();
    const ops = [{ kind: 'delete_node' as const, nodeId: 'n1' }]; // n1 is currentNodeId

    const firstResult = await executor.execute('modify_workflow', { ops, reason: 'bad idea' });
    const firstOut = parseOut(firstResult as any);
    const token = firstOut.pendingApprovalToken as string;

    const result = await executor.execute('modify_workflow', { ops, reason: 'bad idea', pendingApprovalToken: token });
    const out = parseOut(result as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect((out.message as string)).toMatch(/currently-executing/);
  });

  it('rejects cap_exceeded when too many ops per call', async () => {
    const executor = makeExecutor();
    const ops = Array.from({ length: CAPS.MAX_OPS_PER_MODIFY_CALL + 1 }, () => ({
      kind: 'add_node' as const,
      node: { type: 'terminal' as const, data: { command: 'echo ok' } },
    }));
    const result = await executor.execute('modify_workflow', { ops, reason: 'x' });
    const out = parseOut(result as any);
    expect(out.applied).toBe(false);
    // The validator surfaces cap-exceeded as validation_error in the spec —
    // either is acceptable as long as the message indicates a cap.
    expect(['validation_error', 'cap_exceeded']).toContain(out.rejected);
    expect((out.message as string)).toMatch(/cap/i);
  });

  it('destructive batch that produces a schema-invalid def rejects up front (no prompt, no quota)', async () => {
    // A destructive batch combined with an add_node whose data fails the
    // canonical node schema (terminal nodes require `data.command`). The
    // dry-run apply via workflowDefinitionSchema.parse catches this before
    // the confirmation prompt; validateOps alone wouldn't — it only
    // checks op shape + refs + caps, not the post-apply def.
    const executor = makeExecutor({ currentNodeId: 'n1' });
    const r = await executor.execute('modify_workflow', {
      ops: [
        { kind: 'delete_edge', edgeId: 'e1' }, // makes it destructive
        { kind: 'add_node', node: { type: 'terminal', data: {} } }, // missing required `command`
      ],
      reason: 'invalid schema after apply',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect(postedChats.length).toBe(0);
    expect(stubEngine.getModifyVisits('run_x').confirmationPromptCount).toBe(0);
  });

  it('destructive batch that violates multi-edge description rule rejects up front (no prompt, no quota)', async () => {
    // baseDef has e1: n1 → n2 (no description). Adding a second outgoing
    // edge from n1 — also without a description — triggers
    // assertMultiEdgeDescriptions inside WorkflowService.validate. The
    // Zod schema parse alone does NOT catch this; without the
    // workflowSvc.validate step in the dry-run, the batch would post a
    // chat prompt and burn quota before failing on save.
    const executor = makeExecutor({ currentNodeId: 'n1' });
    const r = await executor.execute('modify_workflow', {
      ops: [
        // Destructive op so the confirmation gate would normally fire:
        { kind: 'update_node', nodeId: 'n2', patch: { instructions: 'destructive marker' } },
        // The actual invariant violator: adds a second outgoing edge from
        // n1 without a description while e1 also lacks one.
        { kind: 'add_node', localRef: 'x', node: { type: 'terminal', data: { command: 'echo ok' } } },
        { kind: 'add_edge', edge: { source: 'n1', target: '@x' } },
      ],
      reason: 'second outgoing edge without description',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect(out.message).toMatch(/description is required/);
    expect(postedChats.length).toBe(0);
    expect(stubEngine.getModifyVisits('run_x').confirmationPromptCount).toBe(0);
  });

  it('destructive batch with invalid thenTakeEdgeId rejects up front (no prompt, no quota)', async () => {
    // thenTakeEdgeId validation lives inside applyOps. The dry-run apply
    // must run BEFORE the confirmation gate so a routing typo on a
    // destructive batch doesn't burn quota.
    const executor = makeExecutor({ currentNodeId: 'n1' });
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'replace edge',
      thenTakeEdgeId: 'no_such_edge',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect(out.message).toMatch(/does not exist in the post-apply graph/);
    expect(postedChats.length).toBe(0);
    expect(stubEngine.getModifyVisits('run_x').confirmationPromptCount).toBe(0);
  });

  it('invalid destructive batch rejects up front without posting chat or burning confirmation quota', async () => {
    // currentNodeId is 'n1'; deleting 'n1' is forbidden by validateOps. The
    // destructive flow used to post the chat prompt + bump
    // confirmationPromptCount BEFORE running validation — so a malformed
    // batch would waste user attention AND a slot of the confirmation
    // quota. After the fix, up-front validation rejects this before either
    // side effect.
    const executor = makeExecutor({ currentNodeId: 'n1' });
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'delete_node', nodeId: 'n1' }],
      reason: 'invalid — deleting current node',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect(out.message).toMatch(/currently-executing/);
    expect(postedChats.length).toBe(0);
    // confirmationPromptCount must NOT have been bumped.
    const visits = stubEngine.getModifyVisits('run_x');
    expect(visits.confirmationPromptCount).toBe(0);
  });

  it('after MAX_CONFIRMATION_PROMPTS_PER_RUN, destructive ops auto-reject without chat', async () => {
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('no');
    const executor = makeExecutor();
    for (let i = 0; i < CAPS.MAX_CONFIRMATION_PROMPTS_PER_RUN; i++) {
      await executor.execute('modify_workflow', {
        ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
        reason: `try ${i}`,
      });
    }
    postedChats = [];
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'one too many',
    });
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
    const executor = makeExecutor();
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'x',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('unsupported');
    expect(out.message).toMatch(/aborted/);
  });

  it('resolves thenTakeEdgeId @ref into the generated edge id', async () => {
    // thenTakeEdgeId must point at an outgoing edge of the currently-executing
    // node (applyOps validates this — see modifyWorkflow.ts). Set
    // currentNodeId to n2 so the new edge from n2 → @m is a valid routing
    // target. n2 has no existing outgoing edges, so the multi-edge
    // description requirement is satisfied vacuously.
    const executor = makeExecutor({ currentNodeId: 'n2' });
    const r = await executor.execute('modify_workflow', {
      ops: [
        { kind: 'add_node', localRef: 'm', node: { type: 'terminal', data: { command: 'echo ok' } } },
        { kind: 'add_edge', localRef: 'newE', edge: { source: 'n2', target: '@m' } },
      ],
      reason: 'extend',
      thenTakeEdgeId: '@newE',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(true);
    expect(out.takenEdgeId).toBe((out.localRefs as Record<string, string>).newE);
  });

  it('rejects thenTakeEdgeId that is not an outgoing edge of the current node', async () => {
    // currentNodeId is 'n1'; e1 is outgoing from n1; ask to take an
    // existing edge that exists in the graph but is unrelated to n1.
    // (We forge that scenario by deleting e1 and adding a brand-new edge
    // from n2 → trigger_1, then asking to take it.)
    const executor = makeExecutor({ currentNodeId: 'n1' });
    const r = await executor.execute('modify_workflow', {
      ops: [
        { kind: 'add_edge', localRef: 'unrelated', edge: { source: 'n2', target: 'trigger_1' } },
      ],
      reason: 'try to route through an unrelated edge',
      thenTakeEdgeId: '@unrelated',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect(out.message).toMatch(/outgoing edge of the currently-executing node/);
  });

  it('rejects thenTakeEdgeId @ref that does not match any edge added in this batch', async () => {
    // A typo in the @ref must surface as a validation_error rather than
    // silently dropping the routing decision.
    const executor = makeExecutor({ currentNodeId: 'n1' });
    const r = await executor.execute('modify_workflow', {
      ops: [
        { kind: 'add_node', localRef: 'm', node: { type: 'terminal', data: { command: 'echo ok' } } },
        { kind: 'add_edge', localRef: 'right_ref', edge: { source: 'n1', target: '@m', data: { description: 'go to m' } } },
      ],
      reason: 'extend',
      thenTakeEdgeId: '@wrong_ref',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect(out.message).toMatch(/local ref "@wrong_ref" does not match/);
  });

  it('rejects thenTakeEdgeId pointing at an edge that does not exist in post-apply graph', async () => {
    const executor = makeExecutor({ currentNodeId: 'n1' });
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'add_node', localRef: 'x', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'extend',
      thenTakeEdgeId: 'no_such_edge',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
    expect(out.message).toMatch(/does not exist in the post-apply graph/);
  });

  it('includes post-apply topology in the applied output', async () => {
    const executor = makeExecutor({ currentNodeId: 'n2' });
    const r = await executor.execute('modify_workflow', {
      ops: [
        { kind: 'add_node', localRef: 'm', node: { type: 'terminal', data: { command: 'echo next' } } },
        { kind: 'add_edge', edge: { source: 'n2', target: '@m', data: { description: 'go to m' } } },
      ],
      reason: 'extend',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(true);
    expect(typeof out.topology).toBe('string');
    // CL1/CL5 contract: the post-apply topology is `formatFullTopology(def)`
    // — a WHOLE-GRAPH render (every real node id + every edge), NOT the
    // pre-CL1 node-centric `formatTopology(def, currentNodeId)` that
    // annotated a "Current node: <id>" line. The whole-graph view is the
    // point of the refactor: the agent sees the full graph with all real
    // ids, which is what lets it edit existing graphs by real id instead of
    // hallucinating. Assert the new contract: every real node id of the
    // post-apply graph is present, and the new edge is rendered.
    const topo = out.topology as string;
    expect(topo).not.toMatch(/Current node:/); // node-centric format removed
    for (const id of ['trigger_1', 'n1', 'n2']) {
      expect(topo).toContain(id);
    }
    expect(topo).toMatch(/go to m/);
  });

  it('approval token covers thenTakeEdgeId — changing route between calls invalidates token', async () => {
    // For both calls' thenTakeEdgeId to survive up-front dry-run apply
    // (which requires the route to be a real outgoing edge of the current
    // node in the post-apply graph), we need TWO valid outgoing edges from
    // n1 in the seeded def. Replace the default forked def with one that
    // has two described outgoing edges + a destructive op that doesn't
    // touch routing.
    workflowSvc.saveJobWorkflow(jobId, {
      nodes: baseDef.nodes,
      edges: [
        { id: 'eA', source: 'n1', target: 'n2', data: { description: 'A', isDefault: true } },
        { id: 'eB', source: 'n1', target: 'trigger_1', data: { description: 'B' } },
      ],
    });
    stubLoopHandle.awaitNextUserMessage.mockResolvedValue('yes');
    const executor = makeExecutor({ currentNodeId: 'n1' });
    // First call (destructive but doesn't touch routing): update_node on n2.
    const first = await executor.execute('modify_workflow', {
      ops: [{ kind: 'update_node', nodeId: 'n2', patch: { instructions: 'changed' } }],
      reason: 'tweak n2',
      thenTakeEdgeId: 'eA',
    });
    const out1 = parseOut(first as any);
    expect((out1 as any).pendingApprovalToken).toBeDefined();
    const token = (out1 as any).pendingApprovalToken as string;
    // Second call: same ops, DIFFERENT but ALSO-VALID thenTakeEdgeId.
    // Token must be rejected because the hash includes thenTakeEdgeId.
    const second = await executor.execute('modify_workflow', {
      ops: [{ kind: 'update_node', nodeId: 'n2', patch: { instructions: 'changed' } }],
      reason: 'tweak n2',
      thenTakeEdgeId: 'eB',
      pendingApprovalToken: token,
    });
    const out2 = parseOut(second as any);
    expect(out2.applied).toBe(false);
    expect(out2.rejected).toBe('validation_error');
    expect(out2.message).toMatch(/approved-scope hash mismatch/);
  });

  it('per-run counters survive across multiple executor instances (per-run, not per-node)', async () => {
    // Two ServerToolExecutor instances sharing the same engine (same run) —
    // the second call should see the first's callCount in its visitsSoFar.
    const ex1 = makeExecutor({ currentNodeId: 'n1' });
    const ex2 = makeExecutor({ currentNodeId: 'n2' });
    await ex1.execute('modify_workflow', {
      ops: [{ kind: 'add_node', localRef: 'a', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'first',
    });
    await ex2.execute('modify_workflow', {
      ops: [{ kind: 'add_node', localRef: 'b', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'second',
    });
    // The engine's per-run counter sees BOTH applies.
    const visits = stubEngine.getModifyVisits('run_x');
    expect(visits.callCount).toBe(2);
    expect(visits.addNodeCount).toBe(2);
  });

  it('rejects with validation_error on invalid input (empty ops)', async () => {
    const executor = makeExecutor();
    const r = await executor.execute('modify_workflow', { ops: [], reason: 'x' });
    const out = parseOut(r as any);
    // modifyWorkflowInputSchema requires ops.min(1); zod rejects before validateOps
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
  });

  it('rejects with validation_error on invalid input (missing reason)', async () => {
    const executor = makeExecutor();
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'add_node', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      // reason intentionally omitted
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(false);
    expect(out.rejected).toBe('validation_error');
  });

  it('returns error when workflowService is not configured', async () => {
    const executor = new ServerToolExecutor('agent_test', jobId, {
      agentService: stubAgentService,
      config: stubConfig,
      // workflowService deliberately omitted
    });
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'add_node', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'test',
    });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/workflowService/i);
  });

  it('returns error when jobId is null', async () => {
    const executor = makeExecutor({ jobIdOverride: null });
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'add_node', node: { type: 'terminal', data: { command: 'echo ok' } } }],
      reason: 'test',
    });
    expect(r.success).toBe(false);
    expect((r as any).error).toMatch(/jobId|workflow/i);
  });

  // ---------------------------------------------------------------------------
  // Chat nodes now expose parsed JSON under `.output` when their message is
  // valid JSON, so `{{chatId.output.title}}` is a supported downstream ref.
  // ---------------------------------------------------------------------------
  it('preserves supported chat JSON output refs in existing HTTP nodes', async () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'trg', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'cgen', type: 'chat', position: { x: 200, y: 0 }, data: { instructions: 'write a post' } },
        {
          id: 'wp', type: 'http', position: { x: 400, y: 0 },
          data: { method: 'POST', url: 'https://site/wp-json/wp/v2/posts', body: { title: '{{cgen.output.title}}', content: '{{cgen.output.content}}', status: 'draft' } },
          addedBy: 'agent', addedInRunId: 'run_prev',
        } as any,
      ],
      edges: [
        { id: 'eA', source: 'trg', target: 'cgen' },
        { id: 'eB', source: 'cgen', target: 'wp' },
      ],
    };
    workflowSvc.saveJobWorkflow(jobId, def);

    const executor = makeExecutor({ currentNodeId: 'cgen' });
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'update_node', nodeId: 'wp', patch: { headers: { 'Content-Type': 'application/json' } } }],
      reason: 'Refine headers while preserving chat JSON field refs',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(true);

    const saved = workflowSvc.getJobWorkflow(jobId)!.definition;
    const wp = saved.nodes.find(n => n.id === 'wp')!;
    expect(JSON.stringify(wp.data)).toContain('{{cgen.output.title}}');
    expect(JSON.stringify(wp.data)).toContain('{{cgen.output.content}}');
  });

  it('allows an op that introduces a chat JSON output ref', async () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'trg', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'cgen', type: 'chat', position: { x: 200, y: 0 }, data: { instructions: 'write' } },
        {
          id: 'wp', type: 'http', position: { x: 400, y: 0 },
          data: { method: 'POST', url: 'https://site', body: { content: '{{cgen.message}}' } },
          addedBy: 'agent', addedInRunId: 'run_prev',
        } as any,
      ],
      edges: [
        { id: 'eA', source: 'trg', target: 'cgen' },
        { id: 'eB', source: 'cgen', target: 'wp' },
      ],
    };
    workflowSvc.saveJobWorkflow(jobId, def);

    const executor = makeExecutor({ currentNodeId: 'cgen' });
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'update_node', nodeId: 'wp', patch: { body: { content: '{{cgen.output.title}}' } } }],
      reason: 'introduce structured chat JSON output ref',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(true);

    const saved = workflowSvc.getJobWorkflow(jobId)!.definition;
    const wp = saved.nodes.find(n => n.id === 'wp')!;
    expect(JSON.stringify(wp.data)).toContain('{{cgen.output.title}}');
  });

  it('allows unrelated additive ops while chat JSON output refs remain in the graph', async () => {
    const def: WorkflowDefinition = {
      nodes: [
        { id: 'trg', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'cgen', type: 'chat', position: { x: 200, y: 0 }, data: { instructions: 'write' } },
        {
          id: 'wp', type: 'http', position: { x: 400, y: 0 },
          data: { method: 'POST', url: 'https://site', body: { content: '{{cgen.output.title}}' } },
          addedBy: 'agent', addedInRunId: 'run_prev',
        } as any,
      ],
      edges: [
        { id: 'eA', source: 'trg', target: 'cgen' },
        { id: 'eB', source: 'cgen', target: 'wp' },
      ],
    };
    workflowSvc.saveJobWorkflow(jobId, def);

    const executor = makeExecutor({ currentNodeId: 'cgen' });
    const r = await executor.execute('modify_workflow', {
      ops: [{ kind: 'add_node', node: { type: 'terminal', data: { command: 'echo unrelated' } } }],
      reason: 'add an unrelated node',
    });
    const out = parseOut(r as any);
    expect(out.applied).toBe(true);
  });
});

describe('modify_workflow tool — approval-disabled bypass (production default)', () => {
  // No pin: real production default (destructiveApprovalPolicy OFF). A
  // destructive batch applies immediately with no chat prompt and no
  // awaitingDecision pause.
  it('applies a destructive delete batch immediately without a confirmation prompt', async () => {
    const executor = makeExecutor();
    const result = await executor.execute('modify_workflow', {
      ops: [{ kind: 'delete_edge', edgeId: 'e1' }],
      reason: 'cleanup',
    });
    const out = parseOut(result as any);
    expect(out.applied).toBe(true);
    expect(out.awaitingDecision).toBeUndefined();
    expect(out.pendingApprovalToken).toBeUndefined();
    expect(postedChats.length).toBe(0);
    expect(stubLoopHandle.awaitNextUserMessage).not.toHaveBeenCalled();
    const def = workflowSvc.getJobWorkflow(jobId)!.definition;
    expect(def.edges.find((e: any) => e.id === 'e1')).toBeUndefined();
  });
});
