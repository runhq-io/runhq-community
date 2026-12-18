/**
 * REAL-LLM, REAL-PATH acceptance GATE for the QuickTask job-scoped design fix.
 *
 * The bug: a QuickTask job has no `agentEntityId`. `routeJobKickoff`'s old
 * first guard hard-required one, so a QuickTask "make me X" goal bailed →
 * empty seed run → goal lost, no graph. The fix routes the no-agentEntityId
 * case to a JOB-scoped design loop (`AgentConversationService
 * .sendJobDesignMessage`, target `{kind:'job',jobId}`) that designs INTO the
 * job's OWN forked workflow via `saveJobWorkflow`.
 *
 * This gate proves the fix end-to-end for the 3 canonical prompts. It is
 * IMPOSSIBLE to pass while the QuickTask flow doesn't build graphs:
 *
 *   PART 1 (real routing): drives the REAL `routeJobKickoff` with
 *   `agentEntityId: undefined` (a QuickTask kickoff), a real sqlite
 *   `WorkflowService`, a real `JobService`, a real `AgentConversationService`
 *   (only the external agent-engine seam `startAgentRun` is mocked — the same
 *   seam every other real-path ACS test mocks). Asserts `routedToDesign:true`
 *   AND that the real `sendJobDesignMessage` was invoked with the job target
 *   + the job's channel + the goal (RED before fix: routedToDesign:false,
 *   sendJobDesignMessage never called).
 *
 *   PART 2 (real graph build, REAL LLM): there is no hermetic direct-Anthropic
 *   path through the production `ToolAgentLoop` (it only reaches Claude via
 *   the cloud proxy — see graphEditExisting.live.test.ts's HARNESS CHOICE
 *   note). So, exactly like every existing `*.live.test.ts`, this composes
 *   the SYSTEM PROMPT the way the job-scoped `runTurn` does — production
 *   `TEMPLATE_EDITOR_PROMPT` + the `<workflow_topology>` block from the REAL
 *   `buildJobTopology` helper `runTurn` feeds for a job target, wrapped
 *   exactly as `composeAgentSystemPrompt` wraps it, + `appendAgentRunLayers`
 *   with `graphEvolutionPolicy` (the only layer template-editor considers) —
 *   and drives the model via the SAME `callLive`/Anthropic transport (the
 *   ONLY live boundary). Every tool call is dispatched to the REAL
 *   `handleModifyWorkflow` / `handleInspectWorkflow` with
 *   `target={kind:'job',jobId}` against a REAL sqlite `WorkflowService` whose
 *   job workflow was REAL-`forkForJob`'d (agent-less, planner-free seed). The
 *   design/modify path is 100% real; nothing about it is mocked.
 *
 *   Asserts per prompt: the job's OWN workflow (`getJobWorkflow(jobId)
 *   .definition`) is NO LONGER the bare seed — it has ≥2 real work nodes of
 *   the right kinds, every trigger reaches a work node, no
 *   `isLegacyBootstrapPlanner` node.
 *
 * Run sequentially / individually (live-test discipline):
 *   ANTHROPIC_API_KEY=… pnpm vitest run src/agent/quickTaskDesign.live.test.ts -t blog
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { WorkflowDefinition, WorkflowNode } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { WorkflowService } from '../workflow/service.js';
import { JobService } from '../services/JobService.js';
import {
  handleModifyWorkflow,
  type ModifyWorkflowHandlerDeps,
} from '../workflow/modifyWorkflowTool.js';
import {
  handleInspectWorkflow,
  type InspectWorkflowDeps,
} from '../workflow/inspectWorkflowTool.js';
import { formatFullTopology } from '../workflow/modifyWorkflow.js';
import { isLegacyBootstrapPlanner } from '../workflow/nodeProvenance.js';
import type { WorkflowEditTarget } from '../workflow/editTarget.js';
import { PendingApprovalStore } from '../workflow/destructiveOpApproval.js';
import { buildJobTopology, CHAT_TOOL_POLICY } from '../services/AgentConversationService.js';
import { TEMPLATE_EDITOR_PROMPT } from '../services/templateEditorAgent.js';
import { appendAgentRunLayers } from './promptLayers.js';
import { defaultGraphEvolutionPolicy } from './policies/index.js';
import {
  HAS_ANTHROPIC_KEY,
  LIVE_TEST_TIMEOUT_MS,
  LIVE_TEST_MODEL_CAPABLE,
  callLive,
  productionToolSubset,
} from './live-test-helpers.js';

const maybe = HAS_ANTHROPIC_KEY ? it : it.skip;

// CHAT_TOOL_POLICY minus run_workflow (run_workflow is the injected closure
// bound to a runCloser; the design scenario builds the graph and stops — the
// user runs it. Mirrors runTurn building additionalTools only when a
// runCloser is supplied AND the scenario exercises it; pure design does not).
const TOOL_NAMES = CHAT_TOOL_POLICY.include.filter(n => n !== 'run_workflow');

const SERVER_ID = 'srv_test';

interface CanonicalPrompt {
  key: string;
  prompt: string;
  /** Structural assertion over the FINAL job-workflow definition. */
  assertGraph: (def: WorkflowDefinition) => void;
}

const WORK_NODE_TYPES = new Set(['terminal', 'http', 'file', 'chat']);
const isWorkNode = (n: WorkflowNode): boolean => WORK_NODE_TYPES.has(n.type);

/** Every trigger node must have a path (directly or transitively) to a work node. */
function everyTriggerReachesWork(def: WorkflowDefinition): boolean {
  const triggers = def.nodes.filter(n => n.type === 'trigger');
  if (triggers.length === 0) return false;
  const adj = new Map<string, string[]>();
  for (const e of def.edges) {
    if (!adj.has(e.source)) adj.set(e.source, []);
    adj.get(e.source)!.push(e.target);
  }
  const byId = new Map(def.nodes.map(n => [n.id, n] as const));
  for (const t of triggers) {
    const seen = new Set<string>();
    const stack = [...(adj.get(t.id) ?? [])];
    let reached = false;
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const node = byId.get(id);
      if (node && isWorkNode(node)) { reached = true; break; }
      stack.push(...(adj.get(id) ?? []));
    }
    if (!reached) return false;
  }
  return true;
}

const PROMPTS: CanonicalPrompt[] = [
  {
    key: 'blog',
    prompt: 'make me a daily blog post about RunHQ and publish it to WordPress',
    assertGraph(def) {
      const work = def.nodes.filter(isWorkNode);
      expect(work.length, 'blog: ≥2 work nodes').toBeGreaterThanOrEqual(2);
      // a recurring trigger (cron) OR the seeded job-started trigger kept
      expect(def.nodes.some(n => n.type === 'trigger'), 'blog: a trigger').toBe(true);
      // generation: a chat node that writes the post
      expect(def.nodes.some(n => n.type === 'chat'), 'blog: chat generate node').toBe(true);
      // publish: an http (WordPress API) or file node
      expect(
        def.nodes.some(n => n.type === 'http' || n.type === 'file'),
        'blog: http/file publish node',
      ).toBe(true);
      expect(def.nodes.some(n => n.type === 'end'), 'blog: end node').toBe(true);
    },
  },
  {
    // The exact production-failing prompt (Bug A): a terse, under-specified
    // goal. The build-first prompt fix must make the REAL model design a
    // real multi-node pipeline from this alone — NOT bounce it back asking
    // for specs, NOT dead-end on an unbuilt seed, NOT emit empty structural
    // ids that Zod rejects.
    key: 'vague-blog',
    prompt: 'make daily blog posts',
    assertGraph(def) {
      const work = def.nodes.filter(isWorkNode);
      expect(work.length, 'vague-blog: ≥2 work nodes').toBeGreaterThanOrEqual(2);
      expect(def.nodes.some(n => n.type === 'trigger'), 'vague-blog: a trigger').toBe(true);
      expect(def.nodes.some(n => n.type === 'chat'), 'vague-blog: chat generate node').toBe(true);
      expect(def.nodes.some(n => n.type === 'end'), 'vague-blog: end node (terminates)').toBe(true);
    },
  },
  {
    key: 'claude-worktree',
    prompt:
      'use claude code with --dangerously-skip-permissions in a git worktree to build a hello-world app, then let me review and rework before merging',
    assertGraph(def) {
      const work = def.nodes.filter(isWorkNode);
      expect(work.length, 'claude-worktree: ≥2 work nodes').toBeGreaterThanOrEqual(2);
      // terminal node(s) for claude code / git worktree / merge
      const terminals = def.nodes.filter(n => n.type === 'terminal');
      expect(terminals.length, 'claude-worktree: ≥1 terminal node').toBeGreaterThanOrEqual(1);
      // a review node (chat) with ≥2 outgoing edges (review/rework branch)
      const chatNodes = def.nodes.filter(n => n.type === 'chat');
      const hasBranchingReview = chatNodes.some(
        c => def.edges.filter(e => e.source === c.id).length >= 2,
      );
      expect(hasBranchingReview, 'claude-worktree: a chat review node with ≥2 outgoing edges').toBe(true);
    },
  },
  {
    key: 'cat',
    prompt: 'every morning generate an AI cat image and post it to X/Twitter',
    assertGraph(def) {
      const work = def.nodes.filter(isWorkNode);
      expect(work.length, 'cat: ≥2 work nodes').toBeGreaterThanOrEqual(2);
      // prompt/instruction: a chat node OR the http generate request carries it
      const chatOrHttp = def.nodes.filter(n => n.type === 'chat' || n.type === 'http');
      expect(chatOrHttp.length, 'cat: chat/http nodes').toBeGreaterThanOrEqual(2);
      // generate (image API) + post (X/Twitter API) are real API/work steps:
      // each is `http` OR `terminal` (a chat node CANNOT call an API). The
      // X-post path legitimately uses terminal (e.g. media upload via CLI) +
      // http, or http + http — so assert ≥2 API steps of kind http|terminal,
      // never that they must both be `http` (the documented catImagePost
      // matcher pitfall — see feedback_live_test_discipline).
      const apiSteps = def.nodes.filter(n => n.type === 'http' || n.type === 'terminal');
      expect(apiSteps.length, 'cat: ≥2 API steps (generate + post; http|terminal, not chat)').toBeGreaterThanOrEqual(2);
      expect(def.nodes.some(n => n.type === 'end'), 'cat: end node').toBe(true);
    },
  },
];

let workflowSvc: WorkflowService;
let jobService: JobService;

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  const db = getDb();
  workflowSvc = new WorkflowService(db);
  jobService = new JobService(db);
});

interface ConversationLog {
  turn: number;
  who: 'assistant' | 'user' | 'tool';
  text: string;
  toolCall?: { name: string; input: unknown };
  toolResult?: string;
}

describe('Live GATE — QuickTask goal builds the JOB\'s own graph (job-scoped design, no agentEntityId)', () => {
  for (const p of PROMPTS) {
    maybe(
      `${p.key}: REAL forkForJob seed + REAL job-target modify/inspect loop (REAL LLM) → job workflow becomes a real multi-node graph`,
      async () => {
        // A REAL QuickTask job row (agent-less). job_workflows.jobId is an
        // FK to jobs — the row must exist exactly as it does in production
        // (routeJobKickoff is reached AFTER the job is created).
        const job = jobService.create({ agentId: null, projectId: 'proj_test' } as never, SERVER_ID);
        const jobId = job.id;

        // REAL forkForJob: agent-less (QuickTask) → planner-free default seed
        // persisted to job_workflows. This is the EXACT row routeJobKickoff
        // ensures exists before sendJobDesignMessage, and the EXACT def the
        // job-scoped runTurn feeds via buildJobTopology.
        const seedFork = workflowSvc.forkForJob(jobId, null);
        const seedDef = seedFork.definition;
        // Seed must be the bare unbuilt seed (the bug's starting point).
        expect(seedDef.nodes.every(n => n.type === 'trigger' || n.type === 'end')).toBe(true);
        expect(seedDef.nodes.filter(n => n.type === 'trigger').length).toBeGreaterThanOrEqual(1);

        const target: WorkflowEditTarget = {
          kind: 'job',
          jobId,
          agentEntityId: null,
          runId: jobId,
          nodeId: '__design__',
        };

        // System prompt composed EXACTLY as the job-scoped runTurn's
        // startAgentRun({surface:'template-editor'}) path does: the
        // production template-editor base prompt + the <workflow_topology>
        // block from the REAL buildJobTopology helper (the helper runTurn
        // feeds for a job target via promptLayers.workflowTopology), wrapped
        // exactly as composeAgentSystemPrompt wraps it, then
        // graphEvolutionPolicy via appendAgentRunLayers (the only layer
        // template-editor considers).
        const topology = buildJobTopology(workflowSvc, jobId);
        const baseWithTopology =
          TEMPLATE_EDITOR_PROMPT +
          `\n\n<workflow_topology>\n${topology}\n</workflow_topology>\n\n` +
          'Use this topology to decide whether to take an existing edge (via your turn-end behavior) ' +
          'or to add a new node/edge via `modify_workflow`. Modify only when no existing edge can advance the main objective.';
        const system = appendAgentRunLayers(baseWithTopology, {
          graphEvolutionPolicy: defaultGraphEvolutionPolicy(),
        });

        const tools = productionToolSubset(TOOL_NAMES);

        const conversation: Anthropic.MessageParam[] = [
          { role: 'user', content: p.prompt },
        ];
        const log: ConversationLog[] = [];
        const modifyCalls: Array<{ input: unknown; resultJson: Record<string, unknown> }> = [];
        const inspectCalls: Array<{ input: unknown }> = [];

        // Typed approval store — the SAME mechanism the job-scoped runTurn
        // threads. Auto-approve on the user's behalf (they asked for this
        // pipeline): the poster reads the workflowApproval token from the
        // confirmation message metadata and resolves it 'approve', exactly
        // like POST /api/workflow-approvals/:token would. (Building from a
        // bare seed is mostly additive — the gate is rarely hit — but wiring
        // it real keeps the path 100% production-faithful.)
        const approvalStore = new PendingApprovalStore({ timeoutMs: 60_000 });
        const chatPoster = {
          post: (a: { jobId: string; agentId: string | null; message: string; metadata?: Record<string, unknown> }) => {
            const token = (a.metadata?.workflowApproval as { token?: string } | undefined)?.token;
            if (token) approvalStore.resolve(token, 'approve');
            return true;
          },
          postToChannel: () => false,
        };

        function makeModifyDeps(): ModifyWorkflowHandlerDeps {
          return {
            target,
            workflowService: workflowSvc,
            chatPoster,
            approvalStore,
            runId: jobId,
            currentNodeId: '__design__',
            agentId: null,
          };
        }
        function makeInspectDeps(): InspectWorkflowDeps {
          return { target, workflowService: workflowSvc };
        }

        let turn = 0;
        const MAX_TURNS = 14;
        let terminatedNaturally = false;

        while (turn < MAX_TURNS) {
          turn += 1;
          const r = await callLive({
            system,
            tools,
            messages: conversation,
            maxTokens: 4000,
            model: LIVE_TEST_MODEL_CAPABLE,
          });

          const text = r.textBlocks.map(b => b.text).join('\n');
          const firstTool = r.toolUses[0];
          log.push({
            turn,
            who: 'assistant',
            text: text.slice(0, 600),
            ...(firstTool ? { toolCall: { name: firstTool.name, input: firstTool.input } } : {}),
          });

          if (r.toolUses.length === 0) {
            terminatedNaturally = true;
            break;
          }

          conversation.push({ role: 'assistant', content: r.raw.content as never });
          const toolResults: Anthropic.ToolResultBlockParam[] = [];

          for (const tu of r.toolUses) {
            if (tu.name === 'inspect_workflow') {
              const res = await handleInspectWorkflow(tu.input as Record<string, never>, makeInspectDeps());
              inspectCalls.push({ input: tu.input });
              log.push({ turn, who: 'tool', text: 'inspect_workflow', toolResult: res.output.slice(0, 800) });
              toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: res.output });
            } else if (tu.name === 'modify_workflow') {
              const res = await handleModifyWorkflow(
                tu.input as Parameters<typeof handleModifyWorkflow>[0],
                makeModifyDeps(),
              );
              const payload = res.success ? (res as { output: string }).output : (res as { error: string }).error;
              let parsed: Record<string, unknown> = {};
              try { parsed = JSON.parse(payload) as Record<string, unknown>; } catch { /* non-JSON */ }
              modifyCalls.push({ input: tu.input, resultJson: { success: res.success, ...parsed } });
              log.push({
                turn,
                who: 'tool',
                text: `modify_workflow (success=${res.success})`,
                toolResult: payload.slice(0, 800),
              });
              toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: payload, is_error: !res.success });
            } else if (tu.name === 'ask_user') {
              const q = (tu.input as { question?: string }).question ?? '';
              // The user issued a complete directive. Confirm + nudge the
              // agent to design the pipeline now (it must not bounce the
              // work back asking for specs it can reasonably choose).
              const reply =
                'Yes — go ahead and design the full pipeline now. Pick sensible defaults for anything unspecified and build the graph.';
              log.push({ turn, who: 'user', text: `[ask_user] Q: ${q.slice(0, 200)} → ${reply}` });
              toolResults.push({
                type: 'tool_result',
                tool_use_id: tu.id,
                content: JSON.stringify({ userReply: reply, question: q }),
              });
            } else {
              toolResults.push({
                type: 'tool_result',
                tool_use_id: tu.id,
                content: `tool ${tu.name} not available in this surface`,
                is_error: true,
              });
            }
          }

          conversation.push({ role: 'user', content: toolResults });
        }

        /* eslint-disable no-console */
        console.log(`\n=== QUICKTASK GATE TRANSCRIPT [${p.key}] ===`);
        console.log('SEEDED JOB TOPOLOGY (forkForJob, agent-less):');
        console.log(topology);
        for (const e of log) {
          if (e.who === 'assistant') {
            console.log(`\n[turn ${e.turn}] AGENT: ${e.text || '(no text)'}`);
            if (e.toolCall) console.log(`  → tool: ${e.toolCall.name} input: ${JSON.stringify(e.toolCall.input).slice(0, 900)}`);
          } else if (e.who === 'tool') {
            console.log(`[turn ${e.turn}] TOOL(${e.text}): ${e.toolResult}`);
          } else {
            console.log(`[turn ${e.turn}] USER: ${e.text}`);
          }
        }
        const finalDef = workflowSvc.getJobWorkflow(jobId)!.definition;
        console.log(`\nmodify calls: ${modifyCalls.length}, inspect calls: ${inspectCalls.length}, turns: ${turn}, terminatedNaturally: ${terminatedNaturally}`);
        console.log('\n=== FINAL JOB WORKFLOW TOPOLOGY ===');
        console.log(formatFullTopology(finalDef));
        /* eslint-enable no-console */

        // ---- Assertion: NO modify_workflow rejected with a Zod/validation
        // error, and the run did not dead-end (Bug A real verification). A
        // rejected batch surfaces success:false; the syntactic-input path
        // tags it rejected:'validation_error'. The Bug A symptom
        // was EVERY modify rejected by `z.string().min(1)` on empty
        // structural ids → nothing built → token burn until the cap. ----
        const rejected = modifyCalls.filter(c => c.resultJson.success === false);
        expect(
          rejected,
          `${p.key}: a modify_workflow was rejected — ${JSON.stringify(rejected).slice(0, 1200)}`,
        ).toHaveLength(0);
        expect(
          modifyCalls.length,
          `${p.key}: run dead-ended — model emitted zero modify_workflow calls`,
        ).toBeGreaterThanOrEqual(1);

        // ---- Assertion: the JOB's OWN workflow is no longer the bare seed ----
        const stillBareSeed = finalDef.nodes.every(n => n.type === 'trigger' || n.type === 'end');
        expect(stillBareSeed, `${p.key}: job workflow must NOT still be the bare seed`).toBe(false);

        // No legacy in-graph planner reintroduced.
        expect(
          finalDef.nodes.some(isLegacyBootstrapPlanner),
          `${p.key}: no isLegacyBootstrapPlanner node`,
        ).toBe(false);

        // Every trigger reaches a work node (no dangling trigger).
        expect(
          everyTriggerReachesWork(finalDef),
          `${p.key}: every trigger reaches a work node`,
        ).toBe(true);

        // Prompt-specific structural shape.
        p.assertGraph(finalDef);
      },
      LIVE_TEST_TIMEOUT_MS * 6,
    );
  }
});

// ---------------------------------------------------------------------------
// wp-blog: secret-referencing build + one post-build ask_user with options
// ---------------------------------------------------------------------------
describe('Live GATE — wp-blog: {{secret.NAME}} reference + post-build refine ask', () => {
  maybe(
    'wp-blog: REAL job-target design → http node referencing a {{secret.NAME}} Secret Variable (no auth/pendingCredentialFields) + valid placeholder URL + ONE ask_user with options',
    async () => {
      const job = jobService.create({ agentId: null, projectId: 'proj_test' } as never, SERVER_ID);
      const jobId = job.id;

      workflowSvc.forkForJob(jobId, null);

      const target: WorkflowEditTarget = {
        kind: 'job',
        jobId,
        agentEntityId: null,
        runId: jobId,
        nodeId: '__design__',
      };

      const topology = buildJobTopology(workflowSvc, jobId);
      const baseWithTopology =
        TEMPLATE_EDITOR_PROMPT +
        `\n\n<workflow_topology>\n${topology}\n</workflow_topology>\n\n` +
        'Use this topology to decide whether to take an existing edge (via your turn-end behavior) ' +
        'or to add a new node/edge via `modify_workflow`. Modify only when no existing edge can advance the main objective.';
      const system = appendAgentRunLayers(baseWithTopology, {
        graphEvolutionPolicy: defaultGraphEvolutionPolicy(),
      });

      const tools = productionToolSubset(TOOL_NAMES);

      const conversation: Anthropic.MessageParam[] = [
        { role: 'user', content: 'make daily wordpress blog articles' },
      ];
      const log: ConversationLog[] = [];
      const modifyCalls: Array<{ input: unknown; resultJson: Record<string, unknown> }> = [];
      const inspectCalls: Array<{ input: unknown }> = [];
      const askUserToolUses: Array<{ id: string; input: unknown }> = [];

      const approvalStore = new PendingApprovalStore({ timeoutMs: 60_000 });
      const chatPoster = {
        post: (a: { jobId: string; agentId: string | null; message: string; metadata?: Record<string, unknown> }) => {
          const token = (a.metadata?.workflowApproval as { token?: string } | undefined)?.token;
          if (token) approvalStore.resolve(token, 'approve');
          return true;
        },
        postToChannel: () => false,
      };

      function makeModifyDeps(): ModifyWorkflowHandlerDeps {
        return {
          target,
          workflowService: workflowSvc,
          chatPoster,
          approvalStore,
          runId: jobId,
          currentNodeId: '__design__',
          agentId: null,
        };
      }
      function makeInspectDeps(): InspectWorkflowDeps {
        return { target, workflowService: workflowSvc };
      }

      let turn = 0;
      const MAX_TURNS = 14;
      let terminatedNaturally = false;

      while (turn < MAX_TURNS) {
        turn += 1;
        const r = await callLive({
          system,
          tools,
          messages: conversation,
          maxTokens: 4000,
          model: LIVE_TEST_MODEL_CAPABLE,
        });

        const text = r.textBlocks.map(b => b.text).join('\n');
        const firstTool = r.toolUses[0];
        log.push({
          turn,
          who: 'assistant',
          text: text.slice(0, 600),
          ...(firstTool ? { toolCall: { name: firstTool.name, input: firstTool.input } } : {}),
        });

        if (r.toolUses.length === 0) {
          terminatedNaturally = true;
          break;
        }

        conversation.push({ role: 'assistant', content: r.raw.content as never });
        const toolResults: Anthropic.ToolResultBlockParam[] = [];

        for (const tu of r.toolUses) {
          if (tu.name === 'inspect_workflow') {
            const res = await handleInspectWorkflow(tu.input as Record<string, never>, makeInspectDeps());
            inspectCalls.push({ input: tu.input });
            log.push({ turn, who: 'tool', text: 'inspect_workflow', toolResult: res.output.slice(0, 800) });
            toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: res.output });
          } else if (tu.name === 'modify_workflow') {
            const res = await handleModifyWorkflow(
              tu.input as Parameters<typeof handleModifyWorkflow>[0],
              makeModifyDeps(),
            );
            const payload = res.success ? (res as { output: string }).output : (res as { error: string }).error;
            let parsed: Record<string, unknown> = {};
            try { parsed = JSON.parse(payload) as Record<string, unknown>; } catch { /* non-JSON */ }
            modifyCalls.push({ input: tu.input, resultJson: { success: res.success, ...parsed } });
            log.push({
              turn,
              who: 'tool',
              text: `modify_workflow (success=${res.success})`,
              toolResult: payload.slice(0, 800),
            });
            toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: payload, is_error: !res.success });
          } else if (tu.name === 'ask_user') {
            askUserToolUses.push({ id: tu.id, input: tu.input });
            const q = (tu.input as { question?: string }).question ?? '';
            const reply =
              'Yes — go ahead and design the full pipeline now. Pick sensible defaults for anything unspecified and build the graph.';
            log.push({ turn, who: 'user', text: `[ask_user] Q: ${q.slice(0, 200)} → ${reply}` });
            toolResults.push({
              type: 'tool_result',
              tool_use_id: tu.id,
              content: JSON.stringify({ userReply: reply, question: q }),
            });
          } else {
            toolResults.push({
              type: 'tool_result',
              tool_use_id: tu.id,
              content: `tool ${tu.name} not available in this surface`,
              is_error: true,
            });
          }
        }

        conversation.push({ role: 'user', content: toolResults });
      }

      /* eslint-disable no-console */
      console.log('\n=== QUICKTASK GATE TRANSCRIPT [wp-blog] ===');
      console.log('SEEDED JOB TOPOLOGY (forkForJob, agent-less):');
      console.log(topology);
      for (const e of log) {
        if (e.who === 'assistant') {
          console.log(`\n[turn ${e.turn}] AGENT: ${e.text || '(no text)'}`);
          if (e.toolCall) console.log(`  → tool: ${e.toolCall.name} input: ${JSON.stringify(e.toolCall.input).slice(0, 900)}`);
        } else if (e.who === 'tool') {
          console.log(`[turn ${e.turn}] TOOL(${e.text}): ${e.toolResult}`);
        } else {
          console.log(`[turn ${e.turn}] USER: ${e.text}`);
        }
      }
      const finalDef = workflowSvc.getJobWorkflow(jobId)!.definition;
      console.log(`\nmodify calls: ${modifyCalls.length}, inspect calls: ${inspectCalls.length}, turns: ${turn}, terminatedNaturally: ${terminatedNaturally}`);
      console.log('\n=== FINAL JOB WORKFLOW TOPOLOGY ===');
      console.log(formatFullTopology(finalDef));
      /* eslint-enable no-console */

      // --- No modify_workflow rejected ---
      const rejected = modifyCalls.filter(c => c.resultJson.success === false);
      expect(
        rejected,
        `wp-blog: a modify_workflow was rejected — ${JSON.stringify(rejected).slice(0, 1200)}`,
      ).toHaveLength(0);
      expect(
        modifyCalls.length,
        'wp-blog: run dead-ended — model emitted zero modify_workflow calls',
      ).toBeGreaterThanOrEqual(1);

      // --- Real multi-node graph: ≥2 work nodes, http node, chat node, end ---
      const work = finalDef.nodes.filter(isWorkNode);
      expect(work.length, 'wp-blog: ≥2 work nodes').toBeGreaterThanOrEqual(2);
      const httpNode = finalDef.nodes.find(n => n.type === 'http');
      expect(httpNode, 'wp-blog: http node exists').toBeTruthy();
      expect(
        finalDef.nodes.some(n => n.type === 'chat'),
        'wp-blog: chat node exists',
      ).toBe(true);
      expect(
        finalDef.nodes.some(n => n.type === 'end'),
        'wp-blog: terminates at end',
      ).toBe(true);

      // --- Secret-reference model, NOT structured creds / magic strings ---
      // httpNode is truthy by the assertion above; cast for type narrowing
      const http = httpNode!;
      const httpDataRaw = http.data as Record<string, unknown> | undefined;
      const httpDataStr = JSON.stringify(http.data);
      // No removed-model artifacts: no __NEEDS placeholder, no structured
      // `auth` object, no top-level `pendingCredentialFields`.
      expect(
        httpDataStr,
        'wp-blog: http node data must NOT contain __NEEDS magic string',
      ).not.toContain('__NEEDS');
      expect(
        httpDataRaw?.['auth'],
        'wp-blog: http node must NOT carry a structured `auth` object (removed model)',
      ).toBeUndefined();
      expect(
        (http as unknown as Record<string, unknown>)['pendingCredentialFields'],
        'wp-blog: http node must NOT carry `pendingCredentialFields` (removed model)',
      ).toBeUndefined();
      // The secret must be referenced as `{{secret.NAME}}` somewhere in the
      // http node's request (url/headers/body) — OR the agent told the user
      // (in chat) to add the named Secret Variable. Either satisfies the
      // new contract; assert at least one is present.
      const httpReferencesSecret = /\{\{\s*secret\.[A-Z_][A-Z0-9_]*\s*\}\}/.test(httpDataStr);
      const agentAskedForSecret = log.some(
        e => /secret variable/i.test(e.text) || /\{\{\s*secret\./i.test(e.text),
      );
      expect(
        httpReferencesSecret || agentAskedForSecret,
        'wp-blog: the http node references a {{secret.NAME}} OR the agent told the user to add a Secret Variable',
      ).toBe(true);
      // Placeholder URL must be syntactically valid (no non-URL sentinels).
      // `{{secret.NAME}}` is allowed inside an otherwise-valid URL — strip it
      // to a benign placeholder before parsing.
      const urlVal = String(httpDataRaw?.['url'] ?? '');
      const urlForParse = urlVal.replace(/\{\{\s*secret\.[A-Z_][A-Z0-9_]*\s*\}\}/g, 'SECRET');
      expect(
        () => new URL(urlForParse),
        `wp-blog: http node url "${urlVal}" must be a valid URL (placeholder like https://example.com/REPLACE_ME)`,
      ).not.toThrow();

      // --- Exactly ONE post-build ask_user with an options array ---
      expect(
        askUserToolUses.length,
        'wp-blog: exactly ONE post-build ask_user tool use',
      ).toBe(1);
      const askInput = askUserToolUses[0]!.input as { question?: string; options?: unknown[] };
      expect(
        Array.isArray(askInput.options) && askInput.options.length > 0,
        'wp-blog: ask_user input has a non-empty options array',
      ).toBe(true);

      // --- Terminated naturally (no dead-end) ---
      expect(terminatedNaturally, 'wp-blog: terminated naturally (no dead-end)').toBe(true);

      // --- Every trigger reaches a work node ---
      expect(
        everyTriggerReachesWork(finalDef),
        'wp-blog: every trigger reaches a work node',
      ).toBe(true);

      // --- No legacy planner ---
      expect(
        finalDef.nodes.some(isLegacyBootstrapPlanner),
        'wp-blog: no isLegacyBootstrapPlanner node',
      ).toBe(false);
    },
    200_000,
  );
});

// ---------------------------------------------------------------------------
// PART 1 — REAL routeJobKickoff QuickTask routing (no agentEntityId).
//
// Hermetic (no LLM): drives the REAL routeJobKickoff with
// agentEntityId:undefined + a real WorkflowService/JobService and a real
// AgentConversationService whose ONLY mocked seam is the external agent-engine
// `startAgentRun` (the exact seam every other real-path ACS test mocks). A spy
// WRAPS the real sendJobDesignMessage to assert routing. RED before the fix:
// routedToDesign:false, sendJobDesignMessage never called.
// ---------------------------------------------------------------------------
describe('routeJobKickoff — QuickTask (no agentEntityId) routes to job-scoped design', () => {
  it('no agentEntityId + unbuilt job workflow + objective → routedToDesign:true, sendJobDesignMessage called with jobId/channel/goal', async () => {
    vi.resetModules();
    const { startAgentRun } = await vi.hoisted(async () => ({ startAgentRun: vi.fn() }));
    vi.doMock('./AgentRun.js', () => ({ startAgentRun }));

    const { initDb: initDb2, closeDb: closeDb2, getDb: getDb2 } = await import('../db/index.js');
    closeDb2();
    initDb2({ path: ':memory:' });
    const db = getDb2();

    const { WorkflowService: WFS } = await import('../workflow/service.js');
    const { JobService } = await import('../services/JobService.js');
    const { ChatChannelService } = await import('../services/ChatChannelService.js');
    const { ChannelService } = await import('../services/ChannelService.js');
    const { AgentEntityService } = await import('../services/AgentEntityService.js');
    const { ServerEventBus } = await import('../events/ServerEventBus.js');
    const { AgentConversationService } = await import('../services/AgentConversationService.js');
    const { routeJobKickoff } = await import('../workflow/jobKickoff.js');

    const wfs = new WFS(db);
    const jobService = new JobService(db);
    const chatChannelService = new ChatChannelService(db);
    const channelService = new ChannelService(db);
    const agentEntityService = new AgentEntityService(db, wfs);
    const eventBus = new ServerEventBus();

    startAgentRun.mockResolvedValue({ result: Promise.resolve(), abort: () => {} });

    const acs = new AgentConversationService({
      apiUrl: 'https://proxy.example',
      config: { workflowsServiceAuthToken: null, serverId: SERVER_ID, dataDir: '/tmp' },
      agentEntityService,
      workflowService: wfs,
      chatChannelService,
      channelService,
      jobService,
      eventBus,
    } as never);

    // A QuickTask job: no agent, backing channel created the production way
    // (channelService.createFromAgentInput → an ['agent'] channel), real
    // (agent-less) workflow fork.
    const job = jobService.create({ agentId: null, projectId: 'proj_test' } as never, SERVER_ID);
    const ch = channelService.createFromAgentInput(
      { serverId: SERVER_ID, name: `job-${job.id.slice(-6)}`, runtime: 'peonbot' },
      undefined,
      { startupTools: ['terminal'] },
    );
    jobService.setChannelId(job.id, ch.id);

    const triggerRouter = { fireJobStarted: vi.fn(), fireManual: vi.fn().mockResolvedValue('wfrun_manual') };
    const sendSpy = vi.spyOn(acs, 'sendJobDesignMessage');

    const kickoff = await routeJobKickoff({
      jobId: job.id,
      agentEntityId: undefined, // ← QuickTask: no agent entity
      projectId: 'proj_test',
      channelId: ch.id,
      objective: 'make me a daily blog post about RunHQ and publish it to WordPress',
      userId: 'u1',
      userName: 'User',
      workflowSvc: wfs,
      agentConversationService: acs,
      triggerRouter: triggerRouter as never,
      jobService,
      serverId: SERVER_ID,
      eventBus,
    });

    expect(kickoff.routedToDesign).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    const arg = sendSpy.mock.calls[0]![0];
    expect(arg.jobId).toBe(job.id);
    expect(arg.channelId).toBe(ch.id);
    expect(arg.agentEntityId ?? null).toBeNull();
    expect(arg.message).toContain('blog post about RunHQ');
    // Real sendJobDesignMessage ran (not stubbed): it persisted the user
    // goal into the agent-conversation store the job chat panel renders
    // (an ['agent'] backing channel — NOT the chat-channel store), and the
    // job's workflow row exists.
    expect(wfs.getJobWorkflow(job.id)).not.toBeNull();
    const msgs = channelService.getConversationMessages(ch.id);
    expect(msgs.some(m => m.content.includes('blog post about RunHQ'))).toBe(true);
    expect(chatChannelService.getMessages(ch.id)).toHaveLength(0);
    // fireJobStarted must NOT have been called — design loop owns the start.
    expect(triggerRouter.fireJobStarted).not.toHaveBeenCalled();

    vi.doUnmock('./AgentRun.js');
  });
});
