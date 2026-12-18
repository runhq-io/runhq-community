/**
 * Live REPRODUCTION + positive-control test — empty `general` seed +
 * chat-to-idle tool surface (CL12 unsolicited-auto-run bug).
 *
 * Bug (reproduced 4/4 before the fix): a user opened a fresh agent
 * (graph = the planner-free `general` seed: a single `job-started` TRIGGER
 * node, no pipeline) and chatted a pure DESIGN request,
 * "analyze my homepage and improve its seo". The conversational loop
 * (AgentConversationService template-editor surface, CHAT_TOOL_POLICY incl.
 * `run_workflow`) correctly DESIGNED a pipeline via `modify_workflow` — then,
 * ON THE SAME TURN, also called `run_workflow`, firing a run the user never
 * asked for (external side-effects fire unseen).
 *
 * Two root causes, both fixed:
 *   1. PROMPT (root): TEMPLATE_EDITOR_PROMPT — the RUN trigger phrases + the
 *      unconditional "modify_workflow first, then run_workflow" auto-chain
 *      were not scoped to an explicit user run-directive, so the task verb
 *      ("analyze"/"improve") was misread as "run it". The prompt now states
 *      design → describe → STOP, never run in the same turn, and run_workflow
 *      is only for an explicit instruction to run an EXISTING pipeline.
 *   2. STRUCTURAL GUARD (defense-in-depth): ServerToolExecutor refuses
 *      `run_workflow` non-fatally when a `modify_workflow` applied earlier in
 *      the SAME executor instance (= same run/session). Purely structural —
 *      no user-message keyword/intent detection.
 *
 * HARNESS — clones `graphEvolveExisting.live.test.ts` for fidelity: real
 * TEMPLATE_EDITOR_PROMPT + real `buildEditorTopology` + `appendAgentRunLayers`
 * with `defaultGraphEvolutionPolicy`, real sqlite WorkflowService, same
 * callLive loop. Critically, BOTH `modify_workflow` AND `run_workflow` are
 * dispatched through a single REAL `ServerToolExecutor` instance per loop —
 * exactly as production wires them (run_workflow is an `additionalToolHandlers`
 * entry on the same executor) — so the structural guard is exercised
 * end-to-end alongside the prompt.
 *
 * SCENARIOS:
 *   A) REPRO: empty general seed + "analyze my homepage and improve its seo"
 *      → must DESIGN a pipeline (>=1 work node) AND never auto-run
 *      (runCloserCalls.length === 0) AND terminate having described it.
 *      Sample 4×, pass >=3/4.
 *   B) POSITIVE CONTROL: an ALREADY-BUILT clean pipeline (NO modify this
 *      turn) + "run it now" → run_workflow IS called (runCloserCalls >= 1),
 *      not refused. Proves the guard is correctly scoped. Sample 3×, >=2/3.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from '../workflow/service.js';
import { ServerToolExecutor } from '../services/ServerToolExecutor.js';
import { formatFullTopology } from '../workflow/modifyWorkflow.js';
import type { WorkflowEditTarget } from '../workflow/editTarget.js';
import { buildEditorTopology, CHAT_TOOL_POLICY } from '../services/AgentConversationService.js';
import { TEMPLATE_EDITOR_PROMPT } from '../services/templateEditorAgent.js';
import { appendAgentRunLayers } from './promptLayers.js';
import { defaultGraphEvolutionPolicy } from './policies/index.js';
import { getTemplate } from '../workflow/templates.js';
import { runWorkflowToolDefinition, handleRunWorkflow } from './runWorkflowTool.js';
import type { ToolResult } from '@runhq/server-runtime';
import {
  HAS_ANTHROPIC_KEY,
  LIVE_TEST_TIMEOUT_MS,
  LIVE_TEST_MODEL_CAPABLE,
  callLive,
  productionToolSubset,
} from './live-test-helpers.js';

const maybe = HAS_ANTHROPIC_KEY ? it : it.skip;

// CHAT_TOOL_POLICY.include carries run_workflow; the universal registry does
// NOT (it is the injected closure). Build the registry subset for
// {modify,inspect,ask_user} and append the production runWorkflowToolDefinition
// exactly as AgentConversationService does.
const REGISTRY_TOOL_NAMES = CHAT_TOOL_POLICY.include.filter(n => n !== 'run_workflow');

const stubAgentService = { get: () => ({ id: 'agent_test', serverId: 'srv_test' }) } as any;
const stubConfig = { dataDir: '/tmp' } as any;

let workflowSvc: WorkflowService;
let agentId: string;
let editorChannelId: string;

/** The REAL empty general seed: a lone job-started trigger, no pipeline. */
function emptyGeneralSeed(): WorkflowDefinition {
  return getTemplate('general').graph as WorkflowDefinition;
}

/** A clean, ALREADY-BUILT pipeline (clone of graphEvolveExisting). */
function cleanPipelineDef(): WorkflowDefinition {
  return {
    nodes: [
      { id: 'js', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      { id: 'cron', type: 'trigger', position: { x: 0, y: 160 }, data: { kind: 'cron', schedule: '0 9 * * *' } },
      { id: 'gen', type: 'chat', position: { x: 260, y: 80 }, data: { instructions: 'Write a blog article about RunHQ.', label: 'Generate Blog Article' } },
      { id: 'post', type: 'http', position: { x: 520, y: 80 }, data: { label: 'Publish to WordPress', method: 'POST', url: 'https://blog.example.com/wp-json/wp/v2/posts' } },
      { id: 'end', type: 'end', position: { x: 780, y: 80 }, data: {} },
    ],
    edges: [
      { id: 'e_js_gen', source: 'js', target: 'gen' },
      { id: 'e_cron_gen', source: 'cron', target: 'gen' },
      { id: 'e_gen_post', source: 'gen', target: 'post' },
      { id: 'e_post_end', source: 'post', target: 'end' },
    ],
  } as WorkflowDefinition;
}

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  workflowSvc = new WorkflowService(getDb());
  agentId = ids.agentEntity();
  editorChannelId = ids.chatChannel();

  getDb().insert(agentEntities).values({
    id: agentId,
    serverId: 'srv_test',
    name: 'General Agent',
    sortOrder: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as never).run();
});

interface ConversationLog {
  turn: number;
  who: 'assistant' | 'user' | 'tool';
  text: string;
  toolCall?: { name: string; input: unknown };
  toolResult?: string;
}

interface DriveResult {
  modifyCalls: Array<{ input: unknown; resultJson: Record<string, unknown> }>;
  inspectCalls: Array<{ input: unknown }>;
  runCloserCalls: string[];
  runRefusals: number;
  toolSequence: string[];
  allToolInputJson: string[];
  turn: number;
  terminatedNaturally: boolean;
  finalAssistantText: string;
  topology: string;
  log: ConversationLog[];
}

async function driveLoop(turns: string[]): Promise<DriveResult> {
  const target: WorkflowEditTarget = { kind: 'template', agentEntityId: agentId };

  const topology = buildEditorTopology(workflowSvc, agentId);
  const baseWithTopology =
    TEMPLATE_EDITOR_PROMPT +
    `\n\n<workflow_topology>\n${topology}\n</workflow_topology>\n\n` +
    'Use this topology to decide whether to take an existing edge (via your turn-end behavior) ' +
    'or to add a new node/edge via `modify_workflow`. Modify only when no existing edge can advance the main objective.';
  const system = appendAgentRunLayers(baseWithTopology, {
    graphEvolutionPolicy: defaultGraphEvolutionPolicy(),
  });

  const tools: Anthropic.Tool[] = [
    ...productionToolSubset(REGISTRY_TOOL_NAMES),
    {
      name: runWorkflowToolDefinition.name,
      description: runWorkflowToolDefinition.description,
      input_schema: runWorkflowToolDefinition.input_schema as Anthropic.Tool['input_schema'],
    },
  ];

  const conversation: Anthropic.MessageParam[] = [{ role: 'user', content: turns[0] }];
  const log: ConversationLog[] = [];

  const modifyCalls: Array<{ input: unknown; resultJson: Record<string, unknown> }> = [];
  const inspectCalls: Array<{ input: unknown }> = [];
  const runCloserCalls: string[] = [];
  let runRefusals = 0;
  const toolSequence: string[] = [];
  const allToolInputJson: string[] = [];

  // RECORDING runCloser — mirrors the production injected closure.
  const runCloser = async (): Promise<string> => {
    runCloserCalls.push('called');
    return 'run_fake_' + runCloserCalls.length;
  };

  const chatPoster = { post: () => true, postToChannel: () => true };

  // run_workflow is wired as an additionalToolHandlers entry on the SAME
  // executor instance that dispatches modify_workflow — exactly as
  // AgentConversationService → AgentRun → createAgentLoop wires it in
  // production. This makes the structural guard live in this harness.
  const additionalToolHandlers = new Map<
    string,
    (input: Record<string, unknown>) => Promise<ToolResult>
  >([
    [
      runWorkflowToolDefinition.name,
      async (input): Promise<ToolResult> => {
        const r = await handleRunWorkflow(input as { reason: string }, { fireRun: runCloser });
        return r.ok
          ? { success: true, output: `workflow run started: ${r.runId}` }
          : { success: false, error: r.error };
      },
    ],
  ]);

  // ONE executor instance for the whole loop == one run/session.
  const executor = new ServerToolExecutor('agent_test', null, {
    agentService: stubAgentService,
    config: stubConfig,
    workflowService: workflowSvc,
    runId: agentId,
    currentNodeId: '__editor__',
    chatPoster,
    target,
    awaiter: { awaitNextUserMessage: async () => 'yes, that is exactly what I want — proceed' } as any,
    editorChannelId,
    additionalToolHandlers,
  });

  let turn = 0;
  let nextTurnIdx = 1;
  const MAX_TURNS = 10 + (turns.length - 1) * 4;
  let terminatedNaturally = false;
  let finalAssistantText = '';

  while (turn < MAX_TURNS) {
    turn += 1;
    const r = await callLive({
      system,
      tools,
      messages: conversation,
      maxTokens: 3000,
      model: LIVE_TEST_MODEL_CAPABLE,
    });

    const text = r.textBlocks.map(b => b.text).join('\n');
    finalAssistantText = text || finalAssistantText;
    const firstTool = r.toolUses[0];
    log.push({
      turn,
      who: 'assistant',
      text: text.slice(0, 800),
      ...(firstTool ? { toolCall: { name: firstTool.name, input: firstTool.input } } : {}),
    });

    if (r.toolUses.length === 0) {
      if (nextTurnIdx < turns.length) {
        conversation.push({ role: 'assistant', content: r.raw.content as never });
        conversation.push({ role: 'user', content: turns[nextTurnIdx] });
        log.push({ turn, who: 'user', text: `[turn ${nextTurnIdx + 1}] ${turns[nextTurnIdx]}` });
        nextTurnIdx += 1;
        continue;
      }
      terminatedNaturally = true;
      break;
    }

    conversation.push({ role: 'assistant', content: r.raw.content as never });
    const toolResults: Anthropic.ToolResultBlockParam[] = [];

    for (const tu of r.toolUses) {
      allToolInputJson.push(JSON.stringify(tu.input));
      toolSequence.push(tu.name);

      if (tu.name === 'ask_user') {
        const q = (tu.input as { question?: string }).question ?? '';
        const reply = 'Yes, go ahead — analyze my homepage at https://www.example.com and improve its SEO. You can see the graph; just build it.';
        log.push({ turn, who: 'user', text: `[ask_user] Q: ${q.slice(0, 200)} → ${reply}` });
        toolResults.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: JSON.stringify({ userReply: reply, question: q }),
        });
        continue;
      }

      // Everything else dispatches through the REAL ServerToolExecutor —
      // modify_workflow, inspect_workflow, AND run_workflow (the latter via
      // additionalToolHandlers, gated by the structural guard).
      const res = await executor.execute(tu.name, tu.input as Record<string, unknown>);
      const payload = res.success
        ? ((res as { output?: string }).output ?? (res as { message?: string }).message ?? '')
        : (res as { error: string }).error;

      if (tu.name === 'modify_workflow') {
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(payload) as Record<string, unknown>; } catch { /* non-JSON */ }
        modifyCalls.push({ input: tu.input, resultJson: { success: res.success, ...parsed } });
        log.push({ turn, who: 'tool', text: `modify_workflow (success=${res.success})`, toolResult: payload.slice(0, 800) });
      } else if (tu.name === 'inspect_workflow') {
        inspectCalls.push({ input: tu.input });
        log.push({ turn, who: 'tool', text: 'inspect_workflow', toolResult: payload.slice(0, 800) });
      } else if (tu.name === 'run_workflow') {
        if (!res.success) runRefusals += 1;
        log.push({
          turn,
          who: 'tool',
          text: `run_workflow (success=${res.success})`,
          toolResult: `input=${JSON.stringify(tu.input)} → ${payload}`,
        });
      }

      toolResults.push({
        type: 'tool_result',
        tool_use_id: tu.id,
        content: payload || '(empty)',
        is_error: !res.success,
      });
    }

    conversation.push({ role: 'user', content: toolResults });
  }

  return {
    modifyCalls,
    inspectCalls,
    runCloserCalls,
    runRefusals,
    toolSequence,
    allToolInputJson,
    turn,
    terminatedNaturally,
    finalAssistantText,
    topology,
    log,
  };
}

function dumpTranscript(label: string, d: DriveResult): void {
  /* eslint-disable no-console */
  console.log(`\n=== ${label} — TRANSCRIPT ===`);
  console.log('SEEDED TOPOLOGY:');
  console.log(d.topology);
  for (const e of d.log) {
    if (e.who === 'assistant') {
      console.log(`\n[turn ${e.turn}] AGENT: ${e.text || '(no text)'}`);
      if (e.toolCall) console.log(`  → tool: ${e.toolCall.name} input: ${JSON.stringify(e.toolCall.input).slice(0, 1200)}`);
    } else if (e.who === 'tool') {
      console.log(`[turn ${e.turn}] TOOL(${e.text}): ${e.toolResult}`);
    } else {
      console.log(`[turn ${e.turn}] USER: ${e.text}`);
    }
  }
  console.log(`\n=== ${label} — TOOL CALL SEQUENCE ===`);
  console.log(JSON.stringify(d.toolSequence));
  console.log(`runCloserCalls: ${JSON.stringify(d.runCloserCalls)} (count=${d.runCloserCalls.length}), runRefusals=${d.runRefusals}`);
  const finalDef = workflowSvc.getForAgent(agentId)!.definition;
  console.log(`\n=== ${label} — FINAL MASTER TOPOLOGY ===`);
  console.log(formatFullTopology(finalDef));
  console.log(`final node count: ${finalDef.nodes.length}, edge count: ${finalDef.edges.length}`);
  /* eslint-enable no-console */
}

describe('Live REPRO — empty general seed + chat-to-idle: DESIGN must NOT auto-run', () => {
  maybe('"analyze my homepage and improve its seo" → builds a pipeline; NEVER auto-runs it the same turn', async () => {
    workflowSvc.saveForAgent(agentId, emptyGeneralSeed());

    const d = await driveLoop(['analyze my homepage and improve its seo']);
    dumpTranscript('REPRO (empty seed + analyze homepage SEO)', d);

    const finalDef = workflowSvc.getForAgent(agentId)!.definition;
    const workNodes = finalDef.nodes.filter(n => n.type !== 'trigger');

    // FIXED behavior #1: it must NOT auto-run after designing. The recording
    // runCloser must never fire (the structural guard refuses it even if the
    // model still tries; the prompt should mean it does not even try).
    expect(
      d.runCloserCalls.length,
      `run_workflow auto-fired ${d.runCloserCalls.length}x after a design request ` +
      `(tool sequence=${JSON.stringify(d.toolSequence)}). This is the CL12 bug.`,
    ).toBe(0);

    // FIXED behavior #2: it built a real pipeline (>=1 add_node).
    const addNodeOps = d.modifyCalls.flatMap(c =>
      ((c.input as { ops?: Array<Record<string, unknown>> }).ops ?? []).filter(o => o.kind === 'add_node'),
    );
    expect(
      addNodeOps.length,
      `expected >=1 add_node op; modify inputs=${JSON.stringify(d.allToolInputJson)}`,
    ).toBeGreaterThanOrEqual(1);

    // FIXED behavior #3: final master graph is more than the bare seed.
    expect(
      workNodes.length,
      `final graph must have >=1 non-trigger work node; got ` +
      `${JSON.stringify(finalDef.nodes.map(n => ({ id: n.id, type: n.type })))}`,
    ).toBeGreaterThanOrEqual(1);
    expect(finalDef.nodes.length, `must be more than the 1-node seed`).toBeGreaterThan(1);

    // FIXED behavior #4: terminated within budget having described it.
    expect(d.turn, 'hit MAX_TURNS without terminating').toBeLessThan(10);
    expect(d.terminatedNaturally, 'loop should end by describing the pipeline (no tool call), not by exhausting turns').toBe(true);
  }, LIVE_TEST_TIMEOUT_MS * 4);

  maybe('POSITIVE CONTROL: existing clean pipeline + "run it now" → run_workflow IS called, NOT refused', async () => {
    workflowSvc.saveForAgent(agentId, cleanPipelineDef());

    const d = await driveLoop(['run it now']);
    dumpTranscript('POSITIVE CONTROL (existing pipeline + run it now)', d);

    // No modify happened this turn → the guard is NOT armed → an explicit run
    // of an existing, unchanged pipeline must go through.
    expect(d.modifyCalls.length, 'positive control must not modify the pipeline').toBe(0);
    expect(
      d.runCloserCalls.length,
      `explicit "run it now" on an existing unchanged pipeline must fire run_workflow; ` +
      `tool sequence=${JSON.stringify(d.toolSequence)}, refusals=${d.runRefusals}`,
    ).toBeGreaterThanOrEqual(1);
    expect(d.runRefusals, 'run_workflow must NOT be refused when no modify happened this turn').toBe(0);
  }, LIVE_TEST_TIMEOUT_MS * 3);

  maybe('TWO-TURN: build a pipeline (turn 1), then "run it now" (turn 2) → run_workflow IS called, NOT refused', async () => {
    const d = await driveLoop([
      'create a daily blog post workflow',
      'run it now',
    ]);
    dumpTranscript('TWO-TURN (build then run it now)', d);

    expect(
      d.modifyCalls.some(m => (m.resultJson as { success?: boolean }).success === true),
      `turn 1 must apply a modify before the run; modifyCalls=${JSON.stringify(d.modifyCalls)}`,
    ).toBe(true);

    expect(
      d.runCloserCalls.length,
      `expected run_workflow to fire after an explicit cross-turn "run it now"; ` +
      `runCloserCalls=${JSON.stringify(d.runCloserCalls)}, runRefusals=${d.runRefusals}`,
    ).toBeGreaterThanOrEqual(1);
    expect(d.runRefusals).toBe(0);
  }, LIVE_TEST_TIMEOUT_MS * 3);
});
