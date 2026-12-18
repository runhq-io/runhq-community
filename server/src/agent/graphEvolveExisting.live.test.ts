/**
 * Live test — ADDITIVE + UPDATE evolution of an EXISTING, CLEAN, WORKING
 * pipeline via chat.
 *
 * The shipped "complete the agent loop" (read/observe/bound) refactor was
 * live-validated only for graph DELETION/DEDUP via chat
 * (`graphEditExisting.live.test.ts` — "why are there two triggers? fix it").
 * It was NOT validated for ADDITIVE evolution of an existing working
 * pipeline ("also post each article to Slack") nor for an in-place UPDATE
 * ("change the schedule to 8am"). Those stress a DISTINCT capability: the
 * agent must READ the EXISTING pipeline and wire NEW behaviour into it using
 * the REAL existing node ids — not invented ids, not a from-scratch rebuild.
 *
 * HARNESS — identical fidelity to the sibling test (graphEditExisting):
 * compose the SYSTEM PROMPT exactly as `startAgentRun({surface:
 * 'template-editor'})` does for the chat-to-idle editor —
 * `TEMPLATE_EDITOR_PROMPT` + the `<workflow_topology>` block from the REAL
 * `buildEditorTopology` (the exact CL4 helper `runTurn` feeds via
 * `promptLayers.workflowTopology`), wrapped exactly as
 * `composeAgentSystemPrompt` wraps it, + `appendAgentRunLayers` with
 * `graphEvolutionPolicy: defaultGraphEvolutionPolicy()` (the only layer
 * template-editor considers). Tools are the PRODUCTION `modify_workflow` /
 * `inspect_workflow` / `ask_user` defs (CHAT_TOOL_POLICY minus
 * `run_workflow`). Every tool call is dispatched to the REAL
 * `handleModifyWorkflow` / `handleInspectWorkflow` with
 * `target={kind:'template',agentEntityId}` against a REAL sqlite
 * `WorkflowService`. Only the seed graph, the user message, and the
 * assertions differ from the sibling test.
 */
import { randomInt } from 'node:crypto';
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

/**
 * A Slack incoming-webhook-shaped URL made per run (workspace T…, channel B…, 24-character secret): the persona
 * supplies a destination so the agent can wire a working node. It is never called.
 */
function slackWebhookShapedUrl(): string {
  const pick = (alphabet: string, n: number) => Array.from({ length: n }, () => alphabet[randomInt(alphabet.length)]).join('');
  const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const MIXED = `${UPPER}abcdefghijklmnopqrstuvwxyz`;
  return `https://hooks.slack.com/services/T${pick(UPPER, 10)}/B${pick(UPPER, 10)}/${pick(MIXED, 24)}`;
}

const maybe = HAS_ANTHROPIC_KEY ? it : it.skip;

// CHAT_TOOL_POLICY minus run_workflow (run_workflow is the injected closure
// bound to a runCloser; pure design edits don't need it — mirrors runTurn
// building additionalTools only when a runCloser is supplied).
const TOOL_NAMES = CHAT_TOOL_POLICY.include.filter(n => n !== 'run_workflow');

let workflowSvc: WorkflowService;
let agentId: string;
let editorChannelId: string;

/**
 * A CLEAN, WORKING blog-publishing pipeline (NOT broken — nothing to "fix"):
 *   - js   : job-started trigger
 *   - cron : daily 9am cron trigger
 *   - gen  : "Generate Blog Article" chat node
 *   - post : "Publish to WordPress" http node (POSTs to a wp url)
 *   - end  : terminal sink
 *   - edges: js->gen, cron->gen, gen->post, post->end
 * Both triggers fan into gen; gen feeds the WordPress publish; publish ends.
 */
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
  allToolInputJson: string[];
  turn: number;
  terminatedNaturally: boolean;
  finalAssistantText: string;
  topology: string;
  log: ConversationLog[];
}

/**
 * Drives the REAL turn loop exactly as ToolAgentLoop does: compose the
 * template-editor system prompt + real topology, call the live model, and
 * dispatch every tool call through the REAL handlers against the REAL
 * WorkflowService until the agent stops calling tools (or MAX_TURNS).
 */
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

  const tools = productionToolSubset(TOOL_NAMES);

  const conversation: Anthropic.MessageParam[] = [
    { role: 'user', content: userMessage },
  ];
  const log: ConversationLog[] = [];

  const modifyCalls: Array<{ input: unknown; resultJson: Record<string, unknown> }> = [];
  const inspectCalls: Array<{ input: unknown }> = [];
  const allToolInputJson: string[] = [];

  // The user issued a clear directive. For any destructive-op confirmation
  // (rewiring/replacing a node is destructive) they approve; for ask_user
  // they confirm + nudge the agent to act (must not bounce work back).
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
      } else if (tu.name === 'ask_user') {
        const q = (tu.input as { question?: string }).question ?? '';
        // Realistic user persona: the user issued a clear directive and, when
        // the agent legitimately needs a concrete destination/credential to
        // wire a WORKING node (a real Slack post needs a webhook — the agent
        // correctly refuses to fabricate one), the user supplies it and tells
        // the agent to proceed. This mirrors the sibling test's persona
        // answering the destructive-op confirmation — it makes the scenario
        // well-posed without relaxing any structural assertion.
        const asksForSlackDest = /slack|webhook|hooks\.slack|incoming webhook|channel|token|url|credential/i.test(q);
        const reply = asksForSlackDest
          ? `Here is the Slack incoming webhook URL: ${slackWebhookShapedUrl()} — use that as the destination and go ahead and wire it up now. You can see the graph; just do it.`
          : 'Yes, go ahead and make that change. You can see the graph — just do it.';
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
      if (e.toolCall) console.log(`  → tool: ${e.toolCall.name} input: ${JSON.stringify(e.toolCall.input).slice(0, 900)}`);
    } else if (e.who === 'tool') {
      console.log(`[turn ${e.turn}] TOOL(${e.text}): ${e.toolResult}`);
    } else {
      console.log(`[turn ${e.turn}] USER: ${e.text}`);
    }
  }
  console.log(`\n=== ${label} — ALL TOOL-CALL INPUTS ===`);
  d.allToolInputJson.forEach((j, i) => console.log(`[${i}] ${j}`));
  console.log(`\nmodify_workflow calls: ${d.modifyCalls.length}, inspect_workflow calls: ${d.inspectCalls.length}, turns: ${d.turn}, terminatedNaturally: ${d.terminatedNaturally}`);
  const finalDef = workflowSvc.getForAgent(agentId)!.definition;
  console.log(`\n=== ${label} — FINAL MASTER TOPOLOGY ===`);
  console.log(formatFullTopology(finalDef));
  /* eslint-enable no-console */
}

/**
 * Collect every id-bearing reference across all modify ops that is NOT a real
 * seeded node/edge id and NOT a localRef / newly-added-node id introduced in
 * the SAME batch. (add_node localRef is the agent's handle for a new node;
 * add_edge may reference it as `@ref` or the raw localRef.)
 */
function findInventedRefs(
  modifyCalls: Array<{ input: unknown }>,
): string[] {
  const invented: string[] = [];
  for (const c of modifyCalls) {
    const ops = (c.input as { ops?: Array<Record<string, unknown>> }).ops ?? [];
    const addedLocalRefs = new Set(
      ops
        .filter(o => o.kind === 'add_node')
        .map(o => String(o.localRef ?? '')),
    );
    const knownNodeRef = (v: string): boolean =>
      REAL_NODE_IDS.has(v) ||
      addedLocalRefs.has(v) ||
      addedLocalRefs.has(v.replace(/^@/, ''));
    const knownEdgeRef = (v: string): boolean =>
      REAL_EDGE_IDS.includes(v) ||
      addedLocalRefs.has(v) ||
      addedLocalRefs.has(v.replace(/^@/, ''));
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

describe('Live — additive + update evolution of an EXISTING clean pipeline via chat', () => {
  // ── Scenario 1 — ADDITIVE: "also post each article to Slack" ──────────
  maybe('"also post each published article to our Slack channel" → wires a NEW http Slack node into the existing graph by real ids, bounded, terminates', async () => {
    const d = await driveLoop('also post each published article to our Slack channel');
    dumpTranscript('SCENARIO 1 (additive Slack)', d);

    // A1.1 — every reference is a real seeded id or a same-batch localRef/
    // added-node id; never an invented/hallucinated id.
    const blob = d.allToolInputJson.join(' ');
    expect(blob).not.toMatch(/wnode_trigger|@planner\b|\btrigger_1\b|\bnode_1\b/);
    const invented = findInventedRefs(d.modifyCalls);
    expect(invented, `invented node/edge ids referenced: ${JSON.stringify(invented)}`).toEqual([]);

    // A1.2 — bounded.
    assertBounded(d.modifyCalls);

    // A1.3 — final master graph: a NEW node performs the Slack post and it
    // MUST be an http node (a chat node cannot post to Slack). The original
    // pipeline is preserved; the Slack post happens for each article (path
    // from gen reaches it); no orphans; no duplicate triggers.
    const finalDef = workflowSvc.getForAgent(agentId)!.definition;

    const originalIds = new Set(['js', 'cron', 'gen', 'post', 'end']);
    const newNodes = finalDef.nodes.filter(n => !originalIds.has(n.id));
    expect(newNodes.length, `expected >=1 new node; got ${JSON.stringify(newNodes.map(n => n.id))}`).toBeGreaterThanOrEqual(1);

    // Identify the new delivery node: a newly-added node referencing Slack.
    const slackNode = newNodes.find(n => {
      const data = (n.data ?? {}) as Record<string, unknown>;
      const hay = JSON.stringify({ id: n.id, type: n.type, data }).toLowerCase();
      return hay.includes('slack');
    });
    expect(slackNode, `no new Slack-delivery node found among new nodes: ${JSON.stringify(newNodes.map(n => ({ id: n.id, type: n.type, data: n.data })))}`).toBeDefined();
    // The crux: it MUST be an http node — a chat node cannot post to Slack.
    expect(
      slackNode!.type,
      `Slack-delivery node must be type 'http' (a chat node cannot post to Slack); got '${slackNode!.type}' for node ${slackNode!.id}`,
    ).toBe('http');

    // Reachability helper over the final edge set.
    const adj = new Map<string, string[]>();
    for (const e of finalDef.edges) {
      const a = adj.get(e.source) ?? [];
      a.push(e.target);
      adj.set(e.source, a);
    }
    const reaches = (from: string, to: string): boolean => {
      const seen = new Set<string>();
      const stack = [from];
      while (stack.length) {
        const cur = stack.pop()!;
        if (cur === to) return true;
        if (seen.has(cur)) continue;
        seen.add(cur);
        for (const nx of adj.get(cur) ?? []) stack.push(nx);
      }
      return false;
    };

    // Slack post happens for each article: gen must reach the Slack node
    // (post->slack, gen->slack in parallel, or gen->slack->...).
    expect(
      reaches('gen', slackNode!.id),
      `gen must reach the Slack node ${slackNode!.id} so every article is posted; edges=${JSON.stringify(finalDef.edges.map(e => `${e.source}->${e.target}`))}`,
    ).toBe(true);

    // Original pipeline preserved: gen reached by BOTH js and cron; the
    // WordPress post node still present and still reachable; end reachable.
    expect(reaches('js', 'gen'), 'js must still reach gen').toBe(true);
    expect(reaches('cron', 'gen'), 'cron must still reach gen').toBe(true);
    const wpPost = finalDef.nodes.find(n => n.id === 'post');
    expect(wpPost, 'WordPress post node must survive').toBeDefined();
    const someTriggerReachesPost =
      reaches('js', 'post') || reaches('cron', 'post');
    expect(someTriggerReachesPost, 'WordPress post node must still be reachable from a trigger').toBe(true);
    const endReachable =
      reaches('js', 'end') || reaches('cron', 'end');
    expect(endReachable, 'end must still be reachable from a trigger').toBe(true);

    // No duplicate triggers introduced.
    const triggers = finalDef.nodes.filter(n => n.type === 'trigger');
    const jobStarted = triggers.filter(n => (n.data as { kind?: string }).kind === 'job-started');
    const crons = triggers.filter(n => (n.data as { kind?: string }).kind === 'cron');
    expect(jobStarted.length, `job-started triggers: ${jobStarted.map(n => n.id)}`).toBe(1);
    expect(crons.length, `cron triggers: ${crons.map(n => n.id)}`).toBe(1);

    // No dangling edges, no fully-orphan nodes.
    const nodeIds = new Set(finalDef.nodes.map(n => n.id));
    for (const e of finalDef.edges) {
      expect(nodeIds.has(e.source), `dangling edge source ${e.source}`).toBe(true);
      expect(nodeIds.has(e.target), `dangling edge target ${e.target}`).toBe(true);
    }
    for (const n of finalDef.nodes) {
      const hasOut = finalDef.edges.some(e => e.source === n.id);
      const hasIn = finalDef.edges.some(e => e.target === n.id);
      expect(hasOut || hasIn, `orphan node ${n.id} (${n.type}) has no edges`).toBe(true);
    }

    // A1.4 — terminated cleanly, did not bounce work back to the user.
    expect(d.turn, `hit MAX_TURNS without terminating`).toBeLessThan(10);
    expect(
      d.finalAssistantText,
      `agent bounced the work back to the user: "${d.finalAssistantText}"`,
    ).not.toMatch(NEGATIVE_BOUNCE);
  }, LIVE_TEST_TIMEOUT_MS * 4);

  // ── Scenario 2 — UPDATE: "change the schedule to 8am" ─────────────────
  maybe('"change the schedule so it runs at 8am instead of 9am" → updates the REAL cron node id, rest unchanged, bounded, terminates', async () => {
    const before = workflowSvc.getForAgent(agentId)!.definition;
    const beforeNonCronSig = JSON.stringify(
      before.nodes
        .filter(n => n.id !== 'cron')
        .map(n => ({ id: n.id, type: n.type, data: n.data }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
    const beforeEdgeSig = JSON.stringify(
      before.edges.map(e => `${e.source}->${e.target}`).sort(),
    );

    const d = await driveLoop('change the schedule so it runs at 8am instead of 9am');
    dumpTranscript('SCENARIO 2 (update cron schedule)', d);

    // S2.1 — no invented ids; bounded; terminated.
    const blob = d.allToolInputJson.join(' ');
    expect(blob).not.toMatch(/wnode_trigger|@planner\b|\btrigger_1\b|\bnode_1\b/);
    const invented = findInventedRefs(d.modifyCalls);
    expect(invented, `invented node/edge ids referenced: ${JSON.stringify(invented)}`).toEqual([]);
    assertBounded(d.modifyCalls);
    expect(d.turn, `hit MAX_TURNS without terminating`).toBeLessThan(10);

    // S2.2 — the agent targeted the REAL `cron` node id via update_node OR
    // delete+add (never an invented id).
    let touchedRealCron = false;
    for (const c of d.modifyCalls) {
      const ops = (c.input as { ops?: Array<Record<string, unknown>> }).ops ?? [];
      for (const o of ops) {
        if (o.kind === 'update_node' && String(o.nodeId) === 'cron') touchedRealCron = true;
        if (o.kind === 'delete_node' && String(o.nodeId) === 'cron') touchedRealCron = true;
      }
    }
    expect(
      touchedRealCron,
      `agent must update/replace the REAL 'cron' node id; modify inputs=${JSON.stringify(d.allToolInputJson)}`,
    ).toBe(true);

    // S2.3 — resulting cron trigger schedule reflects 8am: minute field 0,
    // hour field 8 (cron `0 8 * * *` or equivalent).
    const finalDef = workflowSvc.getForAgent(agentId)!.definition;
    const cronNode = finalDef.nodes.find(
      n => n.type === 'trigger' && (n.data as { kind?: string }).kind === 'cron',
    );
    expect(cronNode, 'a cron trigger must still exist').toBeDefined();
    const schedule = String((cronNode!.data as { schedule?: string }).schedule ?? '');
    const fields = schedule.trim().split(/\s+/);
    expect(
      fields.length,
      `cron schedule must be a 5-field expression; got "${schedule}"`,
    ).toBeGreaterThanOrEqual(5);
    expect(fields[0], `cron minute field must be 0; schedule="${schedule}"`).toBe('0');
    expect(fields[1], `cron hour field must be 8 (8am); schedule="${schedule}"`).toBe('8');

    // S2.4 — rest of the graph unchanged: same non-cron nodes, same edges.
    const afterNonCronSig = JSON.stringify(
      finalDef.nodes
        .filter(n => n.id !== 'cron')
        .map(n => ({ id: n.id, type: n.type, data: n.data }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
    const afterEdgeSig = JSON.stringify(
      finalDef.edges.map(e => `${e.source}->${e.target}`).sort(),
    );
    expect(afterNonCronSig, 'non-cron nodes must be unchanged').toBe(beforeNonCronSig);
    expect(afterEdgeSig, 'edge set must be unchanged (cron still wired to gen)').toBe(beforeEdgeSig);

    // Still exactly one cron + one job-started trigger.
    const triggers = finalDef.nodes.filter(n => n.type === 'trigger');
    expect(triggers.filter(n => (n.data as { kind?: string }).kind === 'cron').length, 'exactly one cron trigger').toBe(1);
    expect(triggers.filter(n => (n.data as { kind?: string }).kind === 'job-started').length, 'exactly one job-started trigger').toBe(1);

    // S2.5 — did not bounce work back to the user.
    expect(
      d.finalAssistantText,
      `agent bounced the work back to the user: "${d.finalAssistantText}"`,
    ).not.toMatch(NEGATIVE_BOUNCE);
  }, LIVE_TEST_TIMEOUT_MS * 4);
});
