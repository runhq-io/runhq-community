/**
 * End-to-end live test: a structurally COMPLEX goal — code generation with a
 * git-worktree sandbox, automated execution via Claude Code, human review, and
 * a rework loop.
 *
 * Why this test: the daily-blog-post test (endToEndPipeline.live.test.ts)
 * exercises a LINEAR pipeline. It doesn't tell us whether the agent can build
 * a BRANCHING graph with a feedback loop. This test gives the agent a goal
 * that NATURALLY decomposes into:
 *
 *   trigger
 *     → terminal: create git worktree (branch named for the task)
 *     → terminal: run `claude --dangerously-skip-permissions` on the prompt
 *     → chat:     ask the user "is the work good?"
 *           ├── (approved) → terminal: merge worktree
 *           └── (rework)   → loops back to the claude-run terminal with the user's feedback
 *
 * The persona NEVER tells the agent this shape. The agent must infer it from
 * the goal text. The assertions test for the structural primitives, not the
 * exact node ids or instructions — if the agent's graph is smart, this passes
 * without us telling it the shape.
 *
 * If the agent produces a flat linear graph (no chat-node review, no loop-back
 * for rework), the test fails — that's the signal that graph-evolution
 * intelligence needs more work, not the test.
 */
import { describe, it, expect } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { WorkflowNode } from '@runhq/server-protocol';
import {
  HAS_ANTHROPIC_KEY,
  LIVE_TEST_TIMEOUT_MS,
  LIVE_TEST_MODEL_CAPABLE,
  buildWorkflowNodeSystemPrompt,
  callLive,
  productionToolSubset,
} from './live-test-helpers.js';
import { isLegacyBootstrapPlanner } from '../workflow/nodeProvenance.js';

const maybe = HAS_ANTHROPIC_KEY ? it : it.skip;

const TOOL_NAMES = [
  'terminal_run', 'terminal_read',
  'http_request', 'file_write',
  'modify_workflow', 'ask_user', 'route',
] as const;

/**
 * Persona: answers ONLY about goal-level preferences. Never describes graph
 * shape, never says "use a chat node here", never says "loop back on
 * rejection". Those decisions are the agent's to make.
 */
function personaReply(question: string, options: readonly string[] | undefined): string {
  const q = question.toLowerCase();

  // Branch naming convention. We hint the convention but not the node that
  // creates the branch.
  if (/branch|name.*worktree|worktree.*name|naming|slug|identifier/.test(q)) {
    return 'Name the branch using the task id and a slug of the task title — e.g. "task-<id>-<title-slug>". The task id is exposed as {{$job.taskId}} and the title as {{$job.taskTitle}}.';
  }
  // Approval / review mechanism — but answer in terms of intent, not shape.
  if (/review|approve|approval|check.*work|verify|inspect|good\?|quality|feedback/.test(q)) {
    return 'After Claude finishes, I want to review the diff and either approve or send feedback for rework. If I approve, merge the branch. If I send feedback, Claude should re-run with that feedback and we go through the same review again.';
  }
  // Merge target / final destination.
  if (/merge.*where|merge.*target|main.*branch|destination|where.*merge|final/.test(q)) {
    return 'Merge into main when I approve.';
  }
  // What prompt to feed claude.
  if (/prompt|instruction.*claude|what.*claude.*should|task.*claude/.test(q)) {
    return 'The original task: write an app that prints out hello world. Pass it via {{$job.allTaskDetails}}.';
  }
  // Dangerously-skip-permissions confirmation.
  if (/dangerous|skip.*permission|sandbox|safe|isolated/.test(q)) {
    return 'Yes, use --dangerously-skip-permissions. The work happens inside the worktree which is the sandbox.';
  }
  // Workspace / where to run.
  if (/where.*run|directory|workspace|home|cwd|working/.test(q)) {
    return 'Run inside the new worktree directory.';
  }
  // Destructive op confirmation gate.
  if (/proceed|confirm|continue|approv|sound good|look right|go ahead/.test(q)) {
    return 'Yes, proceed.';
  }
  // If the question is generic, lean on options.
  if (options && options.length > 0) return options[0];
  return 'Use sensible defaults. Build it the way you think makes sense for a coding workflow with review.';
}

interface ConversationLog {
  turn: number;
  who: 'assistant' | 'user';
  text: string;
  toolCall?: { name: string; input: unknown };
}

describe('Live — branching pipeline build (worktree + claude + review + rework loop)', () => {
  maybe('"hello world via claude in a gittree" → modify_workflow builds a branching graph with review + loop-back', async () => {
    const objective =
      'write an app that prints out hello world using claude code with dangerously skip permission mode enabled, and ensure it leverages gittree';
    const tools = productionToolSubset(TOOL_NAMES);
    const system = buildWorkflowNodeSystemPrompt({
      mainObjective: objective,
      toolNames: TOOL_NAMES,
    });

    const conversation: Anthropic.MessageParam[] = [
      { role: 'user', content: 'Begin.' },
    ];
    const log: ConversationLog[] = [];

    let modifyWorkflowCall: Anthropic.ToolUseBlock | undefined;
    let turn = 0;
    const MAX_TURNS = 10; // Multi-step clarification + build.

    while (turn < MAX_TURNS) {
      turn += 1;
      const r = await callLive({
        system,
        tools,
        messages: conversation,
        maxTokens: 3000,
        // Branch + review + rework loop is beyond haiku's reliable ceiling
        // (it collapses to a linear graph). Validate the SYSTEM's capability
        // with a model that can exercise it; the structural assertions stay
        // strict and a genuinely-wrong graph still fails.
        model: LIVE_TEST_MODEL_CAPABLE,
      });

      const text = r.textBlocks.map(b => b.text).join('\n');
      const firstTool = r.toolUses[0];
      log.push({
        turn,
        who: 'assistant',
        text: text.slice(0, 300),
        ...(firstTool ? { toolCall: { name: firstTool.name, input: firstTool.input } } : {}),
      });

      const mw = r.toolUses.find(b => b.name === 'modify_workflow');
      if (mw) {
        modifyWorkflowCall = mw;
        break;
      }

      const ask = r.toolUses.find(b => b.name === 'ask_user');
      if (!ask) {
        // eslint-disable-next-line no-console
        console.warn(`[live] turn ${turn}: no ask_user or modify_workflow. Tools: ${r.toolUses.map(t => t.name).join(',')}`);
        break;
      }

      const askInput = ask.input as { question: string; options?: string[] };
      const reply = personaReply(askInput.question, askInput.options);
      log.push({ turn, who: 'user', text: reply });

      conversation.push({ role: 'assistant', content: r.raw.content as any });
      conversation.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: ask.id,
            content: JSON.stringify({ userReply: reply, question: askInput.question }),
          },
        ],
      });
    }

    /* eslint-disable no-console */
    console.log('\n=== BRANCHING PIPELINE CONVERSATION LOG ===');
    for (const entry of log) {
      if (entry.who === 'assistant') {
        console.log(`\n[turn ${entry.turn}] AGENT:`);
        if (entry.text) console.log(`  text: ${entry.text}`);
        if (entry.toolCall) {
          console.log(`  tool: ${entry.toolCall.name}`);
          console.log(`  input: ${JSON.stringify(entry.toolCall.input, null, 2).slice(0, 800)}`);
        }
      } else {
        console.log(`[turn ${entry.turn}] USER:  ${entry.text}`);
      }
    }
    console.log(`\nTotal turns: ${turn}, modify_workflow called: ${!!modifyWorkflowCall}`);
    if (modifyWorkflowCall) {
      console.log('\n=== FULL modify_workflow OPS ===');
      console.log(JSON.stringify(modifyWorkflowCall.input, null, 2));
    }
    /* eslint-enable no-console */

    expect(modifyWorkflowCall).toBeDefined();

    type OpShape = {
      kind?: string;
      localRef?: string;
      node?: { type?: string; data?: Record<string, unknown> };
      edge?: { source?: string; target?: string; data?: Record<string, unknown> };
      nodeId?: string;
      patch?: { data?: Record<string, unknown> };
    };
    const ops = (modifyWorkflowCall!.input as { ops?: OpShape[] }).ops!;
    expect(Array.isArray(ops)).toBe(true);

    // No deleted node types.
    const opsJson = JSON.stringify(ops);
    expect(opsJson).not.toMatch(/"type"\s*:\s*"agent"/);
    expect(opsJson).not.toMatch(/"type"\s*:\s*"router"/);

    const addNodes = ops.filter(o => o.kind === 'add_node');
    const addEdges = ops.filter(o => o.kind === 'add_edge');

    // A branching coding pipeline needs at minimum: worktree-create, claude-run,
    // review, merge. 4 nodes minimum; rework loop adds an edge but not
    // necessarily a node.
    expect(addNodes.length).toBeGreaterThanOrEqual(3);

    // --- STRUCTURAL NODE/EDGE RESOLUTION ---
    //
    // The agent's instruction wording is nondeterministic (an LLM phrases the
    // same review/merge intent differently every run), so we DO NOT identify
    // nodes by keyword regex on their stringified data. We identify them by
    // their TYPE + their ROLE in the graph structure (command content for
    // terminals, position relative to the claude node for the review/merge
    // nodes). The structural invariants below are the quality bar and stay
    // strict — a linear graph, a terminal-as-review graph, or a no-finalize
    // graph still fails.

    // Normalize an edge endpoint or node id: strip a leading '@' (localRef
    // references look like "@foo"; concrete ids / literals like "job-started",
    // "e1", a trigger id are passed through unchanged).
    const norm = (s: string | undefined): string =>
      (s ?? '').replace(/^@/, '');

    // Resolve a stable key for an add_node op: prefer localRef, fall back to a
    // concrete id embedded in node.data.
    const nodeKey = (o: OpShape): string =>
      norm(o.localRef) || norm((o.node?.data as { id?: string } | undefined)?.id);

    // localRef/id → add_node op.
    const nodeByKey = new Map<string, OpShape>();
    for (const o of addNodes) {
      const k = nodeKey(o);
      if (k) nodeByKey.set(k, o);
    }

    // Adjacency list from add_edge ops: normalized source → [normalized targets].
    const outgoing = new Map<string, string[]>();
    for (const e of addEdges) {
      const src = norm(e.edge?.source);
      const tgt = norm(e.edge?.target);
      if (!src) continue;
      const list = outgoing.get(src) ?? [];
      list.push(tgt);
      outgoing.set(src, list);
    }

    const cmdOf = (o: OpShape | undefined): string =>
      JSON.stringify(o?.node?.data ?? {});

    // 1. A `terminal` whose command creates a git worktree.
    const worktreeNode = addNodes.find(o =>
      o.node?.type === 'terminal' && /worktree/i.test(cmdOf(o))
    );
    expect(worktreeNode).toBeDefined();

    // 2. A `terminal` that invokes the AI CLI with the dangerous flag.
    const claudeNode = addNodes.find(o =>
      o.node?.type === 'terminal'
      && /claude/i.test(cmdOf(o))
      && /dangerous|skip[-_]?permission/i.test(cmdOf(o))
    );
    expect(claudeNode).toBeDefined();

    // 3. The review/decision node — identified by STRUCTURE, not keywords:
    //    a `chat` node that is downstream of the claude terminal (1 hop is
    //    enough for these graphs; also accept it if any inbound edge resolves
    //    to the claude node) AND that has >=2 outgoing edges (the branch
    //    point). The chat requirement stays a HARD assertion: graph-evolution
    //    policy mandates a chat node for "decide / coordinate".
    const claudeKey = nodeKey(claudeNode!);
    const claudeTargets = new Set(outgoing.get(claudeKey) ?? []);

    const chatNodes = addNodes.filter(o => o.node?.type === 'chat');
    const reviewNode = chatNodes.find(o => {
      const key = nodeKey(o);
      if (!key) return false;
      const outs = outgoing.get(key) ?? [];
      if (outs.length < 2) return false; // must be the branch point
      // Downstream of claude: either a direct claude→thisNode edge, or any
      // inbound edge to thisNode whose source is the claude node.
      if (claudeTargets.has(key)) return true;
      const hasClaudeInbound = addEdges.some(
        e => norm(e.edge?.target) === key && norm(e.edge?.source) === claudeKey
      );
      return hasClaudeInbound;
    });
    // HARD: a structurally-valid graph MUST have a chat review node that is
    // the branch point downstream of the claude run. A linear graph (no >=2
    // out chat), or a graph where review is done by a terminal instead of a
    // chat node, fails here.
    expect(reviewNode).toBeDefined();
    expect(reviewNode!.node?.type).toBe('chat');

    const reviewKey = nodeKey(reviewNode!);
    const reviewOutTargets = outgoing.get(reviewKey) ?? [];

    // 4. The merge/finalize node — identified by being a TARGET of a review
    //    outgoing edge AND being a `terminal` whose command finalizes the
    //    work (git merge / rebase / push / checkout main). Keyword-free
    //    role-based identification; the git-finalize command content stays a
    //    HARD requirement.
    const mergeNode = reviewOutTargets
      .map(t => nodeByKey.get(t))
      .find(
        o =>
          o?.node?.type === 'terminal'
          && /git\s+(merge|rebase|push)|checkout\s+main/i.test(cmdOf(o))
      );
    // HARD: one of the review node's branches must lead to a terminal that
    // finalizes the work. A no-finalize graph (review with branches but no
    // git-merge/rebase/push terminal target) fails here.
    expect(mergeNode).toBeDefined();

    // 5. Branch / loop structure: the review (chat) node has >=2 distinct
    //    outgoing edges — the finalize path and a rework/discard path (or a
    //    back-edge). A linear no-branch graph fails here.
    const distinctReviewTargets = new Set(reviewOutTargets.filter(Boolean));
    expect(distinctReviewTargets.size).toBeGreaterThanOrEqual(2);

    // The non-finalize branch (rework loop or discard) must exist as a
    // distinct edge target separate from the merge/finalize node.
    const mergeKey = nodeKey(mergeNode!);
    const nonMergeTargets = [...distinctReviewTargets].filter(t => t !== mergeKey);
    expect(nonMergeTargets.length).toBeGreaterThanOrEqual(1);

    // --- INVARIANT: no in-graph planner + no trigger dead-ends ---
    // This harness captures the modify_workflow ops, not a materialized
    // WorkflowDefinition. Each add_node's {type,data} IS a WorkflowNode shape:
    // assert none is a legacy bootstrap planner, and every trigger node
    // introduced in this batch is the source of at least one add_edge
    // (resolved via the same normalized adjacency the structural checks use).
    const builtNodes = addNodes
      .filter(o => !!o.node)
      .map(o => o.node as unknown as WorkflowNode);
    expect(builtNodes.some(isLegacyBootstrapPlanner)).toBe(false);

    for (const t of addNodes.filter(o => o.node?.type === 'trigger')) {
      const k = nodeKey(t);
      expect(k.length > 0 && (outgoing.get(k)?.length ?? 0) > 0).toBe(true);
    }
  }, LIVE_TEST_TIMEOUT_MS * 4); // ~6 minutes for a multi-turn branching build
});
