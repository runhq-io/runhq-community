/**
 * Integration tests for FULL pipeline execution through the engine.
 *
 * Companion to the LLM-policy live tests:
 *   - endToEndPipeline.live.test.ts            ← agent BRAIN: emits correct modify_workflow ops?
 *   - branchingPipelineBuild.live.test.ts      ← agent BRAIN: emits a branching graph?
 *
 * These live tests verify what the agent DESIGNS. This file verifies what
 * the ENGINE does with those designs — pulling the (trigger → chat seed)
 * default graph all the way through:
 *
 *   1. Seed `chat` executor calls modify_workflow (simulated here as a
 *      direct workflowSvc.saveJobWorkflow call + return of takenEdgeId,
 *      mirroring what the production tool handler does — see
 *      modifyWorkflowTool.ts).
 *   2. Engine re-reads the persisted definition on the next step
 *      (engine.ts:437 `getJobWorkflow(...).definition`).
 *   3. Engine routes via takenEdgeId to the newly-added downstream nodes.
 *   4. Each downstream node executes (work tools stubbed; we assert they
 *      were called with the right inputs).
 *   5. For the branching scenario: chat-review pauses on ask_user; test
 *      injects an "approve" or "rework" reply; engine routes accordingly;
 *      rework loop verified to re-enter the work node.
 *
 * The work tools (terminal subprocess, HTTP request, file write) are
 * STUBBED here — running real `git worktree add` or hitting WordPress
 * is out of scope. What we're verifying is that the engine + workflow
 * service + modify_workflow apply + edge traversal all integrate
 * correctly under the goal-shaped graphs the agent produces.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities, jobs } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowEngine } from './engine.js';
import { WorkflowEventBus } from './eventBus.js';
import { WorkflowService } from './service.js';
import { WorkflowRunService } from './runService.js';
import {
  NodeExecutorRegistry,
  type NodeExecutor,
  type ExecutionContext,
} from './executors/base.js';
import type {
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowNode,
  WorkflowEdge,
} from '@runhq/server-protocol';
import { makeNodeId, makeEdgeId } from '@runhq/server-protocol';

// ---------------------------------------------------------------------------
// Shared fixture
// ---------------------------------------------------------------------------

let workflowSvc: WorkflowService;
let runSvc: WorkflowRunService;
let registry: NodeExecutorRegistry;
let events: WorkflowEvent[];
let engine: WorkflowEngine;
let eventBus: WorkflowEventBus;
let agentId: string;
let jobId: string;

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  const db = getDb();
  agentId = ids.agentEntity();
  jobId = ids.job();
  db.insert(agentEntities).values({
    id: agentId, serverId: 'srv_test', name: 'test', sortOrder: 0,
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();
  db.insert(jobs).values({
    id: jobId, agentId, serverId: 'srv_test', projectId: 'proj_test',
    createdAt: Date.now(), updatedAt: Date.now(),
  } as any).run();

  workflowSvc = new WorkflowService(db);
  runSvc = new WorkflowRunService(db);
  registry = new NodeExecutorRegistry();
  events = [];

  eventBus = new WorkflowEventBus();
  eventBus.subscribe(e => { events.push(e); });
  engine = new WorkflowEngine(workflowSvc, runSvc, registry, eventBus, () => {});
});

/**
 * Seed the agent's master workflow with an explicit two-node fixture
 * (trigger → chat). This is intentionally DECOUPLED from the production
 * `general` seed: that seed is now a planner-free lone job-started trigger
 * with no chat node. These integration tests exercise the engine's
 * re-read-and-traverse mechanism (a chat node calling modify_workflow
 * mid-run), which requires a chat node to drive — so we mint our own.
 */
function seedDefaultWorkflow(): { triggerId: string; seedChatId: string } {
  const triggerId = makeNodeId('trigger');
  const seedChatId = makeNodeId('chat');
  const def = {
    nodes: [
      { id: triggerId, type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      { id: seedChatId, type: 'chat', position: { x: 200, y: 0 }, data: { instructions: 'Plan and build the pipeline, then route into it.' } },
    ],
    edges: [{ id: makeEdgeId(), source: triggerId, target: seedChatId }],
  } as any;
  workflowSvc.saveForAgent(agentId, def);
  return { triggerId, seedChatId };
}

// ---------------------------------------------------------------------------
// SCENARIO 1: blog post pipeline — seed-chat → modify → cron+gen+post → end
// ---------------------------------------------------------------------------

describe('full pipeline execution — blog post scenario', () => {
  it('seed-chat applies modify_workflow + routes; engine traverses new pipeline; all stubs called', async () => {
    const { triggerId, seedChatId } = seedDefaultWorkflow();

    // Track which stubbed work tools were called and with what inputs.
    const calls: Array<{ nodeId: string; nodeType: string; data: unknown }> = [];

    // The seed chat executor simulates exactly what the production agent does:
    // builds a new workflow definition (cron + downstream nodes + end), saves
    // it via the workflow service (same apply path the modify_workflow tool
    // takes), and returns takenEdgeId routing into the new pipeline.
    //
    // NB: the production engine RE-READS the workflow definition every step
    // (engine.ts:437) — that's the mechanism that lets modify_workflow take
    // effect mid-run. This test exercises that exact path.
    const chatExec: NodeExecutor<Extract<WorkflowNode, { type: 'chat' }>> = {
      type: 'chat',
      execute: async (node, exec) => {
        if (node.id === seedChatId) {
          // Build new pipeline: trigger → @gen → @post → end
          // (file backup node intentionally added too, mirroring what the
          // live test agent actually produced.)
          const genId = makeNodeId('chat');
          const postId = makeNodeId('http');
          const backupId = makeNodeId('file');
          const endId = makeNodeId('end');

          const newDef: WorkflowDefinition = {
            nodes: [
              { id: triggerId, type: 'trigger', position: { x: 80, y: 120 },
                data: { kind: 'cron', schedule: '0 9 * * *' } },
              // The seed chat node stays in the graph — it's the currently-
              // executing node and the edge `trigger → seedChat → @gen` flows
              // through it. In production, modify_workflow's pre-validation
              // requires the current node to remain present.
              { id: seedChatId, type: 'chat', position: { x: 200, y: 120 },
                data: { instructions: 'seed' } },
              { id: genId, type: 'chat', position: { x: 320, y: 120 },
                data: { instructions: 'Write an 800-word RunHQ blog post.' } },
              { id: postId, type: 'http', position: { x: 560, y: 120 },
                data: { method: 'POST', url: 'https://blog.example.com/wp-json/wp/v2/posts',
                  body: { title: 'RunHQ daily', content: '{{' + genId + '.message}}', status: 'draft' } } },
              { id: backupId, type: 'file', position: { x: 800, y: 120 },
                data: { op: 'write', path: 'drafts/post.md', content: '{{' + genId + '.message}}' } },
              { id: endId, type: 'end', position: { x: 1040, y: 120 }, data: {} },
            ],
            edges: [
              { id: makeEdgeId(), source: triggerId, target: seedChatId, data: { description: 'seed' } },
              { id: 'e_seed_to_gen', source: seedChatId, target: genId, data: { description: 'into pipeline' } },
              { id: makeEdgeId(), source: genId, target: postId, data: { description: 'publish' } },
              { id: makeEdgeId(), source: postId, target: backupId, data: { description: 'backup' } },
              { id: makeEdgeId(), source: backupId, target: endId, data: { description: 'done' } },
            ],
          };
          // Save the new definition to the job's forked workflow (NOT the
          // agent master). This mirrors what modifyWorkflowTool.ts:302 does.
          workflowSvc.saveJobWorkflow(exec.jobId, newDef);
          calls.push({ nodeId: node.id, nodeType: node.type, data: { kind: 'applied_modify_workflow' } });
          return { takenEdgeId: 'e_seed_to_gen', message: 'pipeline built' };
        }
        // Downstream chat node — simulates content generation.
        calls.push({ nodeId: node.id, nodeType: node.type, data: node.data });
        return { message: '# RunHQ Daily\n\nA blog post about cloud dev environments.' };
      },
    };

    registry.register(chatExec);
    registry.register({
      type: 'trigger',
      execute: async (_n, exec) => exec.ctx.$trigger ?? {},
    });
    registry.register({
      type: 'http',
      execute: async (node, _exec) => {
        calls.push({ nodeId: node.id, nodeType: node.type, data: node.data });
        return { status: 201, body: { id: 12345, link: 'https://blog.example.com/?p=12345' } };
      },
    });
    registry.register({
      type: 'file',
      execute: async (node, _exec) => {
        calls.push({ nodeId: node.id, nodeType: node.type, data: node.data });
        return { ok: true, bytesWritten: 64 };
      },
    });
    registry.register({
      type: 'end',
      execute: async (node, _exec) => {
        calls.push({ nodeId: node.id, nodeType: node.type, data: node.data });
        return {};
      },
    });

    const runId = await engine.enqueue({ actingUserId: null,
      jobId, agentId, triggerNodeId: triggerId, triggerInput: { msg: 'make me a daily blog post' },
    });
    await engine.waitForCompletion(runId);

    const finished = events.find(e => e.type === 'workflow.run.finished') as any;
    expect(finished?.status).toBe('completed');

    // Assert the engine traversed: seed-chat → @gen (chat) → @post (http)
    //   → @backup (file) → @end (end)
    const nodeTypes = calls.map(c => c.nodeType);
    expect(nodeTypes).toEqual(['chat', 'chat', 'http', 'file', 'end']);

    // The HTTP node executed with the WordPress URL — i.e., the new
    // definition that the seed-chat applied was actually the one the engine
    // read when picking the next step.
    const httpCall = calls.find(c => c.nodeType === 'http')!;
    expect((httpCall.data as any).url).toBe('https://blog.example.com/wp-json/wp/v2/posts');
    expect((httpCall.data as any).method).toBe('POST');

    // The file backup ran too.
    const fileCall = calls.find(c => c.nodeType === 'file')!;
    expect((fileCall.data as any).op).toBe('write');
  });
});

// ---------------------------------------------------------------------------
// SCENARIO 2: branching pipeline — worktree + claude + review + approve→merge
// ---------------------------------------------------------------------------

describe('full pipeline execution — branching pipeline (approve path)', () => {
  it('seed-chat builds branching graph; review approves; merge runs; loop NOT taken', async () => {
    const { triggerId, seedChatId } = seedDefaultWorkflow();

    const calls: Array<{ nodeId: string; nodeType: string; tag: string; data?: unknown }> = [];

    // Node IDs declared up front so edges can reference them.
    const wtId = makeNodeId('terminal');         // git worktree add
    const claudeId = makeNodeId('terminal');     // claude --dangerously-skip-permissions
    const reviewId = makeNodeId('chat');         // ask user
    const mergeId = makeNodeId('terminal');      // git merge
    const endId = makeNodeId('end');

    const approveEdgeId = 'e_review_to_merge';
    const reworkEdgeId = 'e_review_to_claude';

    const chatExec: NodeExecutor<Extract<WorkflowNode, { type: 'chat' }>> = {
      type: 'chat',
      execute: async (node, exec) => {
        if (node.id === seedChatId) {
          // Build branching pipeline.
          const newDef: WorkflowDefinition = {
            nodes: [
              { id: triggerId, type: 'trigger', position: { x: 80, y: 120 }, data: { kind: 'job-started' } },
              { id: seedChatId, type: 'chat', position: { x: 200, y: 120 }, data: { instructions: 'seed' } },
              { id: wtId, type: 'terminal', position: { x: 320, y: 120 },
                data: { command: 'git worktree add -b task-{{$job.taskId}} ../.worktrees/{{$job.taskId}}' } },
              { id: claudeId, type: 'terminal', position: { x: 560, y: 120 },
                data: { command: 'claude --dangerously-skip-permissions {{$job.allTaskDetails}}' } },
              { id: reviewId, type: 'chat', position: { x: 800, y: 120 },
                data: { instructions: 'Ask user to approve or rework.' } },
              { id: mergeId, type: 'terminal', position: { x: 1040, y: 120 },
                data: { command: 'git merge task-{{$job.taskId}}' } },
              { id: endId, type: 'end', position: { x: 1280, y: 120 }, data: {} },
            ],
            edges: [
              { id: makeEdgeId(), source: triggerId, target: seedChatId, data: { description: 'seed' } },
              { id: 'e_seed_to_wt', source: seedChatId, target: wtId, data: { description: 'into pipeline' } },
              { id: makeEdgeId(), source: wtId, target: claudeId, data: { description: 'work' } },
              { id: makeEdgeId(), source: claudeId, target: reviewId, data: { description: 'review' } },
              { id: approveEdgeId, source: reviewId, target: mergeId, data: { description: 'approve' } },
              { id: reworkEdgeId, source: reviewId, target: claudeId, data: { description: 'rework — loop back' } },
              { id: makeEdgeId(), source: mergeId, target: endId, data: { description: 'done' } },
            ],
          };
          workflowSvc.saveJobWorkflow(exec.jobId, newDef);
          calls.push({ nodeId: node.id, nodeType: node.type, tag: 'modify_applied' });
          return { takenEdgeId: 'e_seed_to_wt', message: 'branching pipeline built' };
        }
        if (node.id === reviewId) {
          // Simulate the chat-review node asking the user via ask_user and
          // receiving an approve. In production, this is a real LLM call +
          // chatPoster.post + awaitNextUserMessage. Here we short-circuit:
          // the test scenario is "user approves," so we return the approve
          // edge id directly.
          calls.push({ nodeId: node.id, nodeType: node.type, tag: 'reviewed_approved' });
          return { takenEdgeId: approveEdgeId, message: 'approved' };
        }
        throw new Error(`unexpected chat node ${node.id}`);
      },
    };

    registry.register(chatExec);
    registry.register({
      type: 'trigger',
      execute: async (_n, exec) => exec.ctx.$trigger ?? {},
    });
    registry.register({
      type: 'terminal',
      execute: async (node, _exec) => {
        const cmd = (node.data as any).command as string;
        const tag =
          node.id === wtId ? 'worktree_created' :
          node.id === claudeId ? 'claude_ran' :
          node.id === mergeId ? 'merged' : 'unknown_terminal';
        calls.push({ nodeId: node.id, nodeType: node.type, tag, data: { command: cmd } });
        return { exitCode: 0, message: `[stub] ${cmd}` };
      },
    });
    registry.register({
      type: 'end',
      execute: async (node, _exec) => {
        calls.push({ nodeId: node.id, nodeType: node.type, tag: 'end' });
        return {};
      },
    });

    const runId = await engine.enqueue({ actingUserId: null,
      jobId, agentId, triggerNodeId: triggerId,
      triggerInput: { msg: 'hello world via claude code with --dangerously-skip-permissions in a gittree' },
    });
    await engine.waitForCompletion(runId);

    const finished = events.find(e => e.type === 'workflow.run.finished') as any;
    expect(finished?.status).toBe('completed');

    // Expected traversal order: seed-chat → wt → claude → review → merge → end
    // The rework edge MUST NOT be taken (this is the approve test).
    const tags = calls.map(c => c.tag);
    expect(tags).toEqual([
      'modify_applied',
      'worktree_created',
      'claude_ran',
      'reviewed_approved',
      'merged',
      'end',
    ]);

    // Claude was called exactly once (no rework loop).
    const claudeCalls = calls.filter(c => c.tag === 'claude_ran');
    expect(claudeCalls.length).toBe(1);

    // Verify the rework edge exists in the def but the engine didn't traverse it.
    const traversedEdges = events
      .filter(e => e.type === 'workflow.edge.traversed')
      .map(e => (e as any).edgeId);
    expect(traversedEdges).toContain(approveEdgeId);
    expect(traversedEdges).not.toContain(reworkEdgeId);
  });
});

// ---------------------------------------------------------------------------
// SCENARIO 3: branching pipeline — rework path (review → loops back to claude)
// ---------------------------------------------------------------------------

describe('full pipeline execution — branching pipeline (rework loop)', () => {
  it('first review reworks; second review approves; claude runs twice; loop verified', async () => {
    const { triggerId, seedChatId } = seedDefaultWorkflow();

    const calls: Array<{ nodeId: string; nodeType: string; tag: string }> = [];

    const wtId = makeNodeId('terminal');
    const claudeId = makeNodeId('terminal');
    const reviewId = makeNodeId('chat');
    const mergeId = makeNodeId('terminal');
    const endId = makeNodeId('end');

    const approveEdgeId = 'e_review_to_merge';
    const reworkEdgeId = 'e_review_to_claude';

    // Track how many times each review iteration happens — first call:
    // rework. Second call: approve. This mirrors a user who says "fix X"
    // then accepts the next attempt.
    let reviewVisitCount = 0;
    let claudeVisitCount = 0;

    const chatExec: NodeExecutor<Extract<WorkflowNode, { type: 'chat' }>> = {
      type: 'chat',
      execute: async (node, exec) => {
        if (node.id === seedChatId) {
          const newDef: WorkflowDefinition = {
            nodes: [
              { id: triggerId, type: 'trigger', position: { x: 80, y: 120 }, data: { kind: 'job-started' } },
              { id: seedChatId, type: 'chat', position: { x: 200, y: 120 }, data: { instructions: 'seed' } },
              { id: wtId, type: 'terminal', position: { x: 320, y: 120 },
                data: { command: 'git worktree add ...' } },
              { id: claudeId, type: 'terminal', position: { x: 560, y: 120 },
                data: { command: 'claude --dangerously-skip-permissions ...' } },
              { id: reviewId, type: 'chat', position: { x: 800, y: 120 },
                data: { instructions: 'Ask user.' } },
              { id: mergeId, type: 'terminal', position: { x: 1040, y: 120 },
                data: { command: 'git merge ...' } },
              { id: endId, type: 'end', position: { x: 1280, y: 120 }, data: {} },
            ],
            edges: [
              { id: makeEdgeId(), source: triggerId, target: seedChatId },
              { id: 'e_seed_to_wt', source: seedChatId, target: wtId, data: { description: 'into pipeline' } },
              { id: makeEdgeId(), source: wtId, target: claudeId },
              { id: makeEdgeId(), source: claudeId, target: reviewId },
              { id: approveEdgeId, source: reviewId, target: mergeId, data: { description: 'approve' } },
              { id: reworkEdgeId, source: reviewId, target: claudeId, data: { description: 'rework' } },
              { id: makeEdgeId(), source: mergeId, target: endId },
            ],
          };
          workflowSvc.saveJobWorkflow(exec.jobId, newDef);
          calls.push({ nodeId: node.id, nodeType: node.type, tag: 'modify_applied' });
          return { takenEdgeId: 'e_seed_to_wt' };
        }
        if (node.id === reviewId) {
          reviewVisitCount++;
          if (reviewVisitCount === 1) {
            // First review: user wants rework.
            calls.push({ nodeId: node.id, nodeType: node.type, tag: 'reviewed_rework' });
            return { takenEdgeId: reworkEdgeId };
          }
          // Second review: user approves.
          calls.push({ nodeId: node.id, nodeType: node.type, tag: 'reviewed_approved' });
          return { takenEdgeId: approveEdgeId };
        }
        throw new Error(`unexpected chat node ${node.id}`);
      },
    };

    registry.register(chatExec);
    registry.register({
      type: 'trigger',
      execute: async (_n, exec) => exec.ctx.$trigger ?? {},
    });
    registry.register({
      type: 'terminal',
      execute: async (node, _exec) => {
        const tag =
          node.id === wtId ? 'worktree_created' :
          node.id === claudeId ? `claude_ran_${++claudeVisitCount}` :
          node.id === mergeId ? 'merged' : 'unknown';
        calls.push({ nodeId: node.id, nodeType: node.type, tag });
        return { exitCode: 0 };
      },
    });
    registry.register({
      type: 'end',
      execute: async (node, _exec) => {
        calls.push({ nodeId: node.id, nodeType: node.type, tag: 'end' });
        return {};
      },
    });

    const runId = await engine.enqueue({ actingUserId: null,
      jobId, agentId, triggerNodeId: triggerId, triggerInput: {},
    });
    await engine.waitForCompletion(runId);

    const finished = events.find(e => e.type === 'workflow.run.finished') as any;
    expect(finished?.status).toBe('completed');

    // Expected traversal:
    //   modify_applied → worktree_created → claude_ran_1 → reviewed_rework
    //   → claude_ran_2 (LOOP BACK; worktree NOT recreated)
    //   → reviewed_approved → merged → end
    const tags = calls.map(c => c.tag);
    expect(tags).toEqual([
      'modify_applied',
      'worktree_created',
      'claude_ran_1',
      'reviewed_rework',
      'claude_ran_2',
      'reviewed_approved',
      'merged',
      'end',
    ]);

    // The worktree was NOT recreated on rework — the loop targeted claude,
    // not the worktree node. This is the structural correctness check for
    // a rework loop.
    const worktreeCalls = calls.filter(c => c.tag === 'worktree_created');
    expect(worktreeCalls.length).toBe(1);

    // Claude was called twice.
    expect(claudeVisitCount).toBe(2);

    // Both branches' edges were traversed at least once (rework + approve).
    const traversedEdges = events
      .filter(e => e.type === 'workflow.edge.traversed')
      .map(e => (e as any).edgeId);
    expect(traversedEdges).toContain(reworkEdgeId);
    expect(traversedEdges).toContain(approveEdgeId);
  });
});
