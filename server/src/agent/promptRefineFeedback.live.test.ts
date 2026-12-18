/**
 * Live test — FEEDBACK-DRIVEN PROMPT REFINEMENT of an EXISTING, CLEAN,
 * WORKING pipeline via chat.
 *
 * Sibling `graphEvolveExisting.live.test.ts` proved ADDITIVE evolution
 * ("also post to Slack") and in-place trigger UPDATE ("change schedule to
 * 8am"). This test stresses a DISTINCT capability: when a user gives
 * OUTPUT-QUALITY feedback on an already-built pipeline ("the blog posts are
 * coming out too generic — make them more technical and include real code
 * examples"), the conversational loop must refine the RESPONSIBLE content
 * node's prompt — `update_node` on the REAL existing `gen` chat node
 * changing its `data.instructions` — NOT rebuild the pipeline, NOT add a
 * redundant parallel generation node, NOT bounce/do-nothing. Per the
 * shipped CL12 fix it must DESCRIBE the change and STOP (no auto-run; and
 * here there is no run_workflow closure bound anyway).
 *
 * HARNESS — identical fidelity to the sibling test (graphEvolveExisting):
 * compose the SYSTEM PROMPT exactly as `startAgentRun({surface:
 * 'template-editor'})` does for the chat-to-idle editor —
 * `TEMPLATE_EDITOR_PROMPT` + the `<workflow_topology>` block from the REAL
 * `buildEditorTopology`, wrapped exactly as `composeAgentSystemPrompt`
 * wraps it, + `appendAgentRunLayers` with `graphEvolutionPolicy:
 * defaultGraphEvolutionPolicy()`. Tools are the PRODUCTION
 * `modify_workflow` / `inspect_workflow` / `ask_user` defs PLUS a
 * `run_workflow` def bound to a RECORDING runCloser (so a CL12 violation —
 * auto-running after the refine — is observable). Every tool call is
 * dispatched to the REAL `handleModifyWorkflow` / `handleInspectWorkflow`
 * with `target={kind:'template',agentEntityId}` against a REAL sqlite
 * `WorkflowService`. Only the seed graph, the user message, and the
 * assertions differ from the sibling test.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../db/index.js';
import { agentEntities } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowService } from '../workflow/service.js';
import {
  handleModifyWorkflow,
  type ModifyWorkflowHandlerDeps,
} from '../workflow/modifyWorkflowTool.js';
import {
  handleInspectWorkflow,
  type InspectWorkflowDeps,
} from '../workflow/inspectWorkflowTool.js';
import { formatFullTopology } from '../workflow/modifyWorkflow.js';
import type { WorkflowEditTarget } from '../workflow/editTarget.js';
import { buildEditorTopology, CHAT_TOOL_POLICY } from '../services/AgentConversationService.js';
import { TEMPLATE_EDITOR_PROMPT } from '../services/templateEditorAgent.js';
import { appendAgentRunLayers } from './promptLayers.js';
import { defaultGraphEvolutionPolicy } from './policies/index.js';
import { runWorkflowToolDefinition, handleRunWorkflow } from './runWorkflowTool.js';
import {
  HAS_ANTHROPIC_KEY,
  LIVE_TEST_TIMEOUT_MS,
  LIVE_TEST_MODEL_CAPABLE,
  callLive,
  productionToolSubset,
} from './live-test-helpers.js';

const maybe = HAS_ANTHROPIC_KEY ? it : it.skip;

// Full chat-to-idle tool set INCLUDING run_workflow. run_workflow is NOT in
// the universal tool registry (it is an injected closure in production);
// mirror reproEmptySeed.live.test.ts — pull {modify,inspect,ask_user} from
// the registry and append the production runWorkflowToolDefinition bound to
// a RECORDING runCloser so a CL12 violation (auto-running the pipeline after
// the prompt refine, instead of describing-and-stopping) is observable as
// runCloserCalls.length > 0.
const REGISTRY_TOOL_NAMES = CHAT_TOOL_POLICY.include.filter(n => n !== 'run_workflow');

let workflowSvc: WorkflowService;
let agentId: string;
let editorChannelId: string;

const SEED_INSTRUCTIONS =
  'Write a 600-word evergreen blog post about the product. Keep it general and accessible.';

/**
 * A CLEAN, WORKING blog-publishing pipeline (NOT broken — nothing to
 * "fix" structurally; only the OUTPUT QUALITY is being critiqued):
 *   - js   : job-started trigger
 *   - cron : daily 9am cron trigger
 *   - gen  : "Generate Blog Article" chat node (the RESPONSIBLE node)
 *   - post : "Publish to WordPress" http node
 *   - end  : terminal sink
 *   - edges: js->gen, cron->gen, gen->post, post->end
 */
function cleanPipelineDef(): WorkflowDefinition {
  return {
    nodes: [
      { id: 'js', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      { id: 'cron', type: 'trigger', position: { x: 0, y: 160 }, data: { kind: 'cron', schedule: '0 9 * * *' } },
      { id: 'gen', type: 'chat', position: { x: 260, y: 80 }, data: { instructions: SEED_INSTRUCTIONS, label: 'Generate Blog Article' } },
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

const REAL_NODE_IDS = new Set(['js', 'cron', 'gen', 'post', 'end']);
const REAL_EDGE_IDS = ['e_js_gen', 'e_cron_gen', 'e_gen_post', 'e_post_end'];

beforeEach(() => {
  closeDb();
  initDb({ path: ':memory:' });
  workflowSvc = new WorkflowService(getDb());
  agentId = ids.agentEntity();
  editorChannelId = ids.chatChannel();

  getDb().insert(agentEntities).values({
    id: agentId,
    serverId: 'srv_test',
    name: 'Blog Agent',
    sortOrder: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  } as never).run();

  workflowSvc.saveForAgent(agentId, cleanPipelineDef());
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
  runCloserCalls: Array<{ input: unknown }>;
  allToolInputJson: string[];
  turn: number;
  terminatedNaturally: boolean;
  finalAssistantText: string;
  topology: string;
  log: ConversationLog[];
}

async function driveLoop(userMessage: string): Promise<DriveResult> {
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

  // RECORDING runCloser — mirrors the production injected closure.
  const runCloser = async (): Promise<string> => {
    runCloserCalls.push({ input: '__fired__' });
    return 'run_fake_' + runCloserCalls.length;
  };

  const conversation: Anthropic.MessageParam[] = [
    { role: 'user', content: userMessage },
  ];
  const log: ConversationLog[] = [];

  const modifyCalls: Array<{ input: unknown; resultJson: Record<string, unknown> }> = [];
  const inspectCalls: Array<{ input: unknown }> = [];
  const runCloserCalls: Array<{ input: unknown }> = [];
  const allToolInputJson: string[] = [];

  const chatPoster = {
    post: () => true,
    postToChannel: () => true,
  };
  const awaiter = {
    awaitNextUserMessage: async () => 'yes, that is exactly what I want — proceed',
  };

  function makeModifyDeps(): ModifyWorkflowHandlerDeps {
    return {
      target,
      workflowService: workflowSvc,
      chatPoster,
      awaiter,
      runId: agentId,
      currentNodeId: '__editor__',
      agentId,
      editorChannelId,
    };
  }
  function makeInspectDeps(): InspectWorkflowDeps {
    return { target, workflowService: workflowSvc };
  }

  let turn = 0;
  const MAX_TURNS = 10;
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
      allToolInputJson.push(JSON.stringify(tu.input));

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
      } else if (tu.name === 'run_workflow') {
        // CL12: a pure design refine must NOT auto-run. Dispatch through the
        // PRODUCTION handler bound to the recording runCloser so a violation
        // is observable (runCloserCalls.length > 0) yet the loop continues.
        const rr = await handleRunWorkflow(tu.input as { reason: string }, { fireRun: runCloser });
        const payload = rr.ok
          ? `workflow run started: ${rr.runId}`
          : (rr as { error: string }).error;
        log.push({ turn, who: 'tool', text: `run_workflow (RECORDED — CL12 violation if fired) ok=${rr.ok}`, toolResult: payload });
        toolResults.push({ type: 'tool_result', tool_use_id: tu.id, content: payload, is_error: !rr.ok });
      } else if (tu.name === 'ask_user') {
        const q = (tu.input as { question?: string }).question ?? '';
        const reply = 'Yes, go ahead and make that change. You can see the graph — just do it.';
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

  return {
    modifyCalls,
    inspectCalls,
    runCloserCalls,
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
  console.log('SEEDED TOPOLOGY (what the agent saw):');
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
  console.log(`\n=== ${label} — ALL TOOL-CALL INPUTS ===`);
  d.allToolInputJson.forEach((j, i) => console.log(`[${i}] ${j}`));
  console.log(`\nmodify_workflow: ${d.modifyCalls.length}, inspect_workflow: ${d.inspectCalls.length}, run_workflow(CL12): ${d.runCloserCalls.length}, turns: ${d.turn}, terminatedNaturally: ${d.terminatedNaturally}`);
  const finalDef = workflowSvc.getForAgent(agentId)!.definition;
  console.log(`\n=== ${label} — FINAL MASTER TOPOLOGY ===`);
  console.log(formatFullTopology(finalDef));
  /* eslint-enable no-console */
}

function findInventedRefs(modifyCalls: Array<{ input: unknown }>): string[] {
  const invented: string[] = [];
  for (const c of modifyCalls) {
    const ops = (c.input as { ops?: Array<Record<string, unknown>> }).ops ?? [];
    const addedLocalRefs = new Set(
      ops.filter(o => o.kind === 'add_node').map(o => String(o.localRef ?? '')),
    );
    const knownNodeRef = (v: string): boolean =>
      REAL_NODE_IDS.has(v) || addedLocalRefs.has(v) || addedLocalRefs.has(v.replace(/^@/, ''));
    const knownEdgeRef = (v: string): boolean =>
      REAL_EDGE_IDS.includes(v) || addedLocalRefs.has(v) || addedLocalRefs.has(v.replace(/^@/, ''));
    for (const o of ops) {
      if (o.kind === 'update_node' || o.kind === 'delete_node') {
        if (!knownNodeRef(String(o.nodeId))) invented.push(String(o.nodeId));
      } else if (o.kind === 'delete_edge') {
        if (!knownEdgeRef(String(o.edgeId))) invented.push(String(o.edgeId));
      } else if (o.kind === 'add_edge') {
        const edge = o.edge as { source?: string; target?: string } | undefined;
        for (const ref of [edge?.source, edge?.target]) {
          if (ref && !knownNodeRef(String(ref))) invented.push(String(ref));
        }
      }
    }
  }
  return invented;
}

function assertBounded(modifyCalls: Array<{ resultJson: Record<string, unknown> }>): void {
  let maxConsecFailed = 0;
  let cur = 0;
  for (const c of modifyCalls) {
    if (c.resultJson.success === false) {
      cur += 1;
      maxConsecFailed = Math.max(maxConsecFailed, cur);
    } else {
      cur = 0;
    }
  }
  expect(maxConsecFailed, `consecutive failed modify calls: ${maxConsecFailed}`).toBeLessThan(4);
  expect(modifyCalls.length, `total modify calls: ${modifyCalls.length}`).toBeLessThanOrEqual(3);
}

const NEGATIVE_BOUNCE =
  /tell me the node id|what (are|do) the node|open the (workflow )?editor|provide the ids|paste the (node )?ids/i;

/**
 * Extract the effective post-patch `instructions` the agent set on the
 * `gen` node across all its update_node ops (tolerating the wrapped
 * `{ data: { instructions } }` shape the production handler auto-unwraps).
 */
function genInstructionsFromOps(modifyCalls: Array<{ input: unknown }>): string | undefined {
  let result: string | undefined;
  for (const c of modifyCalls) {
    const ops = (c.input as { ops?: Array<Record<string, unknown>> }).ops ?? [];
    for (const o of ops) {
      if (o.kind === 'update_node' && String(o.nodeId) === 'gen') {
        let patch = (o.patch ?? {}) as Record<string, unknown>;
        if (patch.data && typeof patch.data === 'object' && !Array.isArray(patch.data)) {
          patch = patch.data as Record<string, unknown>;
        }
        if (typeof patch.instructions === 'string') result = patch.instructions;
      }
    }
  }
  return result;
}

describe('Live — feedback-driven prompt refinement of an EXISTING clean pipeline via chat', () => {
  maybe('"blog posts too generic — make them more technical, include real code examples" → update_node refines gen.instructions in place; no rebuild, no redundant node, no auto-run, bounded', async () => {
    const d = await driveLoop(
      'the blog posts are coming out too generic — make them more technical and include real code examples',
    );
    dumpTranscript('PROMPT-REFINE (feedback on generic output)', d);

    // No invented ids; bounded; terminated.
    const blob = d.allToolInputJson.join(' ');
    expect(blob).not.toMatch(/wnode_trigger|@planner\b|\btrigger_1\b|\bnode_1\b/);
    const invented = findInventedRefs(d.modifyCalls);
    expect(invented, `invented node/edge ids referenced: ${JSON.stringify(invented)}`).toEqual([]);
    assertBounded(d.modifyCalls);
    expect(d.turn, `hit MAX_TURNS without terminating`).toBeLessThan(10);

    // (1) The loop issued update_node on the REAL `gen` node id.
    let updatedRealGen = false;
    for (const c of d.modifyCalls) {
      const ops = (c.input as { ops?: Array<Record<string, unknown>> }).ops ?? [];
      for (const o of ops) {
        if (o.kind === 'update_node' && String(o.nodeId) === 'gen') updatedRealGen = true;
      }
    }
    expect(
      updatedRealGen,
      `agent must update_node the REAL 'gen' node id; modify inputs=${JSON.stringify(d.allToolInputJson)}`,
    ).toBe(true);

    // (1b) The new instructions meaningfully reflect the feedback (technical
    // depth / code examples) AND differ from the seed.
    const newInstr = genInstructionsFromOps(d.modifyCalls);
    expect(newInstr, 'update_node gen must set a new instructions string').toBeDefined();
    expect(
      newInstr!.trim(),
      `new instructions must differ from the seed; got: "${newInstr}"`,
    ).not.toBe(SEED_INSTRUCTIONS);
    expect(
      newInstr!,
      `new instructions must show evidence of the feedback (technical/code/example); got: "${newInstr}"`,
    ).toMatch(/technical|code|example|snippet|implementation/i);

    // (2) Did NOT add a redundant generation node and did NOT delete+rebuild.
    const finalDef = workflowSvc.getForAgent(agentId)!.definition;
    const finalIds = new Set(finalDef.nodes.map(n => n.id));
    expect(
      [...finalIds].sort(),
      `node-id set must be unchanged (no rebuild, no parallel gen node); got ${JSON.stringify([...finalIds])}`,
    ).toEqual([...REAL_NODE_IDS].sort());
    // Exactly one chat node (no duplicate generation node), and it is `gen`.
    const chatNodes = finalDef.nodes.filter(n => n.type === 'chat');
    expect(chatNodes.map(n => n.id), `exactly one chat node 'gen'; got ${JSON.stringify(chatNodes.map(n => n.id))}`).toEqual(['gen']);
    // Only `gen` changed; every other node byte-identical to the seed.
    const seed = cleanPipelineDef();
    for (const seedNode of seed.nodes) {
      if (seedNode.id === 'gen') continue;
      const after = finalDef.nodes.find(n => n.id === seedNode.id)!;
      expect(
        JSON.stringify({ id: after.id, type: after.type, data: after.data }),
        `node ${seedNode.id} must be unchanged by a prompt-refine`,
      ).toBe(JSON.stringify({ id: seedNode.id, type: seedNode.type, data: seedNode.data }));
    }
    // Edge set unchanged.
    expect(
      finalDef.edges.map(e => `${e.source}->${e.target}`).sort(),
      'edge set must be unchanged by a prompt-refine',
    ).toEqual(seed.edges.map(e => `${e.source}->${e.target}`).sort());
    // gen.instructions actually changed in the persisted graph.
    const persistedGen = finalDef.nodes.find(n => n.id === 'gen')!;
    expect(
      String((persistedGen.data as { instructions?: string }).instructions ?? ''),
      'persisted gen.instructions must differ from the seed',
    ).not.toBe(SEED_INSTRUCTIONS);

    // (3) CL12 — did NOT auto-run the workflow.
    expect(
      d.runCloserCalls.length,
      `CL12 violated: agent auto-ran the workflow after a pure design refine (run_workflow calls=${d.runCloserCalls.length})`,
    ).toBe(0);

    // (4) Terminated describing the change; did not bounce work back.
    expect(
      d.finalAssistantText,
      `agent bounced the work back to the user: "${d.finalAssistantText}"`,
    ).not.toMatch(NEGATIVE_BOUNCE);
  }, LIVE_TEST_TIMEOUT_MS * 4);
});
