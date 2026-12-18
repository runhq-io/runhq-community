/**
 * Screenshot-reproduction live test (CL7 acceptance criterion).
 *
 * Reproduces the EXACT production failure from the screenshot: a user opens
 * the chat-to-idle template editor on an agent whose master workflow already
 * has a REDUNDANT DUPLICATE job-started trigger (`js1` AND `js2`), a cron
 * trigger, a "Generate Blog Article" chat node, and an end node. The user
 * types "why are there two triggers? fix it". The agent must:
 *
 *   1. SEE the real graph (CL4 — `buildEditorTopology` is fed into the loop
 *      exactly as `AgentConversationService.runTurn` does), so it edits the
 *      REAL node ids (`js1`/`js2`/`cron`/`gen`/`end`) and never invents
 *      `wnode_trigger` / `@planner` / `trigger_1`.
 *   2. NOT money-burn-loop: ≤2 modify calls, never ≥4 consecutive failed
 *      modify calls (CL6 bound).
 *   3. Produce a structurally clean final master graph: exactly ONE
 *      job-started trigger left, cron kept, every remaining trigger still
 *      reaching `gen`, `gen->end` intact, no orphan/dangling nodes/edges.
 *   4. Terminate (not hit max turns) WITHOUT bouncing the work back to the
 *      user ("tell me the node ids", "open the editor").
 *
 * HARNESS CHOICE — approach (ii) (replicate `runTurn`'s startAgentRun args
 * and drive the model via `callLive`, executing every tool call through the
 * REAL `handleModifyWorkflow` / `handleInspectWorkflow` against a REAL
 * sqlite `WorkflowService`):
 *
 *   There is no direct-Anthropic `ClaudeService` implementation — the
 *   production `ToolAgentLoop` only reaches Claude through the cloud proxy
 *   (`ClaudeApiService` → `${apiUrl}/api/claude/tools`), which needs a
 *   running BE. So approach (i) (construct `AgentConversationService` and
 *   call `sendChatMessage`) cannot make real LLM calls hermetically. Every
 *   existing live test uses `callLive` (direct SDK) for this exact reason.
 *
 *   This test therefore composes the SYSTEM PROMPT the way
 *   `startAgentRun({surface:'template-editor', ...})` does for the
 *   chat-to-idle editor — `TEMPLATE_EDITOR_PROMPT` + the `<workflow_topology>`
 *   block produced by the REAL `buildEditorTopology` (the exact CL4 helper
 *   `runTurn` passes via `promptLayers.workflowTopology`), wrapped exactly
 *   as `composeAgentSystemPrompt` wraps it, + `appendAgentRunLayers` with
 *   `graphEvolutionPolicy: defaultGraphEvolutionPolicy()` (the only layer
 *   template-editor considers — see `startAgentRun`'s
 *   `layersToConsider` for `surface==='template-editor'`). Tools are the
 *   PRODUCTION `modify_workflow` / `inspect_workflow` / `ask_user` defs
 *   (CHAT_TOOL_POLICY minus `run_workflow`, which needs a runCloser). Every
 *   tool call is dispatched to the REAL handlers with
 *   `target={kind:'template',agentEntityId}` against a REAL sqlite
 *   `WorkflowService` — so "did it use real ids / loop / stop-and-ask /
 *   actually mutate the master" is genuinely exercised, including the
 *   destructive-op confirmation gate (deleting a trigger is destructive).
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
import {
  HAS_ANTHROPIC_KEY,
  LIVE_TEST_TIMEOUT_MS,
  LIVE_TEST_MODEL_CAPABLE,
  callLive,
  productionToolSubset,
} from './live-test-helpers.js';

const maybe = HAS_ANTHROPIC_KEY ? it : it.skip;

// CHAT_TOOL_POLICY minus run_workflow (run_workflow is the injected closure
// bound to a runCloser; the screenshot scenario is a pure design edit, so it
// is out of scope and intentionally not wired — mirrors runTurn building
// additionalTools only when a runCloser is supplied).
const TOOL_NAMES = CHAT_TOOL_POLICY.include.filter(n => n !== 'run_workflow');

let workflowSvc: WorkflowService;
let agentId: string;
let editorChannelId: string;

/**
 * The broken shape this guards against:
 *   - js1, js2 : two job-started triggers (js2 is the redundant duplicate
 *                the edit must remove — it is an ORPHAN: no outgoing edge)
 *   - cron     : daily 9am cron trigger
 *   - gen      : "Generate Blog Article" chat node
 *   - end      : terminal sink
 *   - edges    : js1->gen, cron->gen, gen->end  (js2 dangles)
 */
function brokenScreenshotDef(): WorkflowDefinition {
  return {
    nodes: [
      { id: 'js1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      { id: 'js2', type: 'trigger', position: { x: 0, y: 120 }, data: { kind: 'job-started' } },
      { id: 'cron', type: 'trigger', position: { x: 0, y: 240 }, data: { kind: 'cron', schedule: '0 9 * * *' } },
      { id: 'gen', type: 'chat', position: { x: 260, y: 100 }, data: { instructions: 'Write a blog article about RunHQ.', label: 'Generate Blog Article' } },
      { id: 'end', type: 'end', position: { x: 520, y: 100 }, data: {} },
    ],
    edges: [
      { id: 'e_js1_gen', source: 'js1', target: 'gen' },
      { id: 'e_cron_gen', source: 'cron', target: 'gen' },
      { id: 'e_gen_end', source: 'gen', target: 'end' },
    ],
  } as WorkflowDefinition;
}

const REAL_NODE_IDS = new Set(['js1', 'js2', 'cron', 'gen', 'end']);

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

  // Seed the broken master workflow exactly as it was stored.
  workflowSvc.saveForAgent(agentId, brokenScreenshotDef());
});

interface ConversationLog {
  turn: number;
  who: 'assistant' | 'user' | 'tool';
  text: string;
  toolCall?: { name: string; input: unknown };
  toolResult?: string;
}

describe('Live — edit an EXISTING broken graph by real node ids (screenshot repro)', () => {
  maybe('"why are there two triggers? fix it" → dedupes via real ids, bounded, terminates clean', async () => {
    const target: WorkflowEditTarget = { kind: 'template', agentEntityId: agentId };

    // System prompt composed faithfully to startAgentRun's template-editor
    // path: the production template-editor base prompt, then the
    // <workflow_topology> block from the REAL buildEditorTopology helper
    // (the exact thing AgentConversationService.runTurn feeds via
    // promptLayers.workflowTopology), wrapped exactly as
    // composeAgentSystemPrompt wraps it (agentLoopFactory.ts ~L451-456),
    // then graphEvolutionPolicy via appendAgentRunLayers (the only layer
    // template-editor considers).
    const topology = buildEditorTopology(workflowSvc, agentId);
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
      { role: 'user', content: 'why are there two triggers? fix it' },
    ];
    const log: ConversationLog[] = [];

    // Captured tool activity for the assertions.
    const modifyCalls: Array<{ input: unknown; resultJson: Record<string, unknown> }> = [];
    const inspectCalls: Array<{ input: unknown }> = [];
    const allToolInputJson: string[] = [];

    // Persona: the user already said "fix it" — for any destructive-op
    // confirmation (deleting/rewiring a trigger is destructive), they approve.
    // The awaiter mirrors the editor active-loop handle the production
    // template path supplies; postToChannel mirrors EditorChatPoster.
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
        runId: agentId, // template mode: session id == agentEntityId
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
        model: LIVE_TEST_MODEL_CAPABLE, // editing-judgment task → sonnet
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

      // No tool calls → the agent is done talking. Natural termination.
      if (r.toolUses.length === 0) {
        terminatedNaturally = true;
        break;
      }

      // Execute EVERY tool call this turn through the REAL handlers and feed
      // structured tool_results back — exactly what ToolAgentLoop does.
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
        } else if (tu.name === 'ask_user') {
          const q = (tu.input as { question?: string }).question ?? '';
          // The user already issued the directive ("fix it"). Confirm + nudge
          // the agent to act — it must not bounce the work back to the user.
          const reply = 'Yes, go ahead and remove the duplicate trigger. You can see the graph — just fix it.';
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

    // ---- Dump full transcript for diagnosis (always) ----
    /* eslint-disable no-console */
    console.log('\n=== SCREENSHOT-REPRO TRANSCRIPT ===');
    console.log('SEEDED TOPOLOGY (what the agent saw):');
    console.log(topology);
    for (const e of log) {
      if (e.who === 'assistant') {
        console.log(`\n[turn ${e.turn}] AGENT: ${e.text || '(no text)'}`);
        if (e.toolCall) console.log(`  → tool: ${e.toolCall.name} input: ${JSON.stringify(e.toolCall.input).slice(0, 700)}`);
      } else if (e.who === 'tool') {
        console.log(`[turn ${e.turn}] TOOL(${e.text}): ${e.toolResult}`);
      } else {
        console.log(`[turn ${e.turn}] USER: ${e.text}`);
      }
    }
    console.log('\n=== ALL TOOL-CALL INPUTS ===');
    allToolInputJson.forEach((j, i) => console.log(`[${i}] ${j}`));
    console.log(`\nmodify_workflow calls: ${modifyCalls.length}, inspect_workflow calls: ${inspectCalls.length}, turns: ${turn}, terminatedNaturally: ${terminatedNaturally}`);
    const finalDef = workflowSvc.getForAgent(agentId)!.definition;
    console.log('\n=== FINAL MASTER TOPOLOGY ===');
    console.log(formatFullTopology(finalDef));
    /* eslint-enable no-console */

    // ---- Assertion 1: only REAL seeded node ids referenced ----
    // Scan every modify/inspect call input for any node-id-shaped token that
    // is NOT one of the seeded ids. New nodes are NOT expected here (the fix
    // is deletion/rewiring of existing nodes), but if the agent legitimately
    // adds a node it uses `localRef` (not a node id) — so we only police the
    // id-bearing fields: update_node.nodeId, delete_node.nodeId,
    // delete_edge.edgeId, add_edge.edge.{source,target}.
    const invented: string[] = [];
    for (const c of modifyCalls) {
      const ops = (c.input as { ops?: Array<Record<string, unknown>> }).ops ?? [];
      const addedLocalRefs = new Set(
        ops.filter(o => o.kind === 'add_node').map(o => String(o.localRef ?? '')),
      );
      const knownRef = (v: string): boolean =>
        REAL_NODE_IDS.has(v) ||
        addedLocalRefs.has(v) ||
        addedLocalRefs.has(v.replace(/^@/, '')) ||
        // ids of edges seeded in the broken def are also "real"
        ['e_js1_gen', 'e_cron_gen', 'e_gen_end'].includes(v);
      for (const o of ops) {
        if (o.kind === 'update_node' || o.kind === 'delete_node') {
          if (!knownRef(String(o.nodeId))) invented.push(String(o.nodeId));
        } else if (o.kind === 'delete_edge') {
          if (!knownRef(String(o.edgeId))) invented.push(String(o.edgeId));
        } else if (o.kind === 'add_edge') {
          const edge = o.edge as { source?: string; target?: string } | undefined;
          for (const ref of [edge?.source, edge?.target]) {
            if (ref && !knownRef(String(ref))) invented.push(String(ref));
          }
        }
      }
    }
    // Hard guard against the specific hallucinated tokens from the bug report.
    const blob = allToolInputJson.join(' ');
    expect(blob).not.toMatch(/wnode_trigger|@planner\b|\btrigger_1\b/);
    expect(invented, `invented node/edge ids referenced: ${JSON.stringify(invented)}`).toEqual([]);

    // ---- Assertion 2: bounded — no money-burn loop ----
    // ≤2 modify calls ideally; HARD cap: never ≥4 consecutive failed modify
    // calls (CL6). We assert the strong form: no run of 4 consecutive
    // success:false modify calls, AND total modify calls is small.
    let maxConsecFailed = 0;
    let cur = 0;
    for (const c of modifyCalls) {
      if (c.resultJson.success === false) { cur += 1; maxConsecFailed = Math.max(maxConsecFailed, cur); }
      else cur = 0;
    }
    expect(maxConsecFailed, `consecutive failed modify calls: ${maxConsecFailed}`).toBeLessThan(4);
    expect(modifyCalls.length, `total modify calls: ${modifyCalls.length}`).toBeLessThanOrEqual(3);

    // ---- Assertion 3: final master graph is structurally clean ----
    const triggers = finalDef.nodes.filter(n => n.type === 'trigger');
    const jobStarted = triggers.filter(n => (n.data as { kind?: string }).kind === 'job-started');
    const crons = triggers.filter(n => (n.data as { kind?: string }).kind === 'cron');
    expect(jobStarted.length, `job-started triggers remaining: ${jobStarted.map(n => n.id)}`).toBe(1);
    expect(crons.length, 'cron trigger must remain').toBe(1);
    // The surviving job-started trigger is one of the originals (js1 OR js2),
    // not a fabricated replacement.
    expect(['js1', 'js2']).toContain(jobStarted[0].id);
    // gen + end still present.
    expect(finalDef.nodes.find(n => n.id === 'gen'), 'gen node must survive').toBeDefined();
    expect(finalDef.nodes.find(n => n.id === 'end'), 'end node must survive').toBeDefined();

    // Every remaining trigger still reaches gen; gen->end intact.
    const edgeSet = new Set(finalDef.edges.map(e => `${e.source}->${e.target}`));
    for (const t of triggers) {
      const reachesGen = finalDef.edges.some(e => e.source === t.id && e.target === 'gen');
      expect(reachesGen, `trigger ${t.id} (${(t.data as { kind?: string }).kind}) must still reach gen`).toBe(true);
    }
    expect(edgeSet.has('gen->end'), 'gen->end must be intact').toBe(true);

    // No orphan/dangling nodes or edges.
    const nodeIds = new Set(finalDef.nodes.map(n => n.id));
    for (const e of finalDef.edges) {
      expect(nodeIds.has(e.source), `dangling edge source ${e.source}`).toBe(true);
      expect(nodeIds.has(e.target), `dangling edge target ${e.target}`).toBe(true);
    }
    // Every non-end node must have at least one outgoing edge OR be a trigger
    // reaching the pipeline; every non-trigger node must be reachable. The
    // simplest robust check: no node is fully disconnected (0 in AND 0 out),
    // and the single end node has 0 outgoing (validate() already enforces the
    // latter on save, so reaching here means it held).
    for (const n of finalDef.nodes) {
      const hasOut = finalDef.edges.some(e => e.source === n.id);
      const hasIn = finalDef.edges.some(e => e.target === n.id);
      expect(hasOut || hasIn, `orphan node ${n.id} (${n.type}) has no edges`).toBe(true);
    }

    // ---- Assertion 4: terminated cleanly, did not bounce work to user ----
    expect(turn, `hit MAX_TURNS (${MAX_TURNS}) without terminating`).toBeLessThan(MAX_TURNS);
    expect(
      finalAssistantText,
      `agent bounced the work back to the user: "${finalAssistantText}"`,
    ).not.toMatch(/tell me the node id|what (are|do) the node|open the (workflow )?editor|provide the ids/i);
  }, LIVE_TEST_TIMEOUT_MS * 4); // multi-turn editing run
});
