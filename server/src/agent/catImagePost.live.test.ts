/**
 * End-to-end live test for the media-generation + post scenario (Pattern C
 * from the seed / graph-evolution policy).
 *
 * User goal: generate an AI cat image daily and post it to X (Twitter).
 *
 * This validates the third flagship scenario the team has been driving
 * through real runs. The other two:
 *   - endToEndPipeline.live.test.ts          ← recurring + linear (blog)
 *   - branchingPipelineBuild.live.test.ts    ← delegate + review + rework
 *
 * The persona answers a small set of product-level preferences (credential
 * source, posting cadence, prompt rotation) — it never describes the graph
 * shape. The agent must infer that:
 *   - "generate an image" requires an `http` node POSTing to an image-gen API
 *     (chat is text-only and cannot produce media);
 *   - "post on X" requires a SECOND `http` node POSTing to the X API;
 *   - the daily cadence sets a cron trigger.
 *
 * Reasonable shapes the test will accept (no single-shape lock-in — the
 * agent can pick the best representation):
 *   trigger(cron) → chat(prompt picker) → http(image gen) → http(X post) → end
 *   trigger(cron) → chat(planner) → http(image gen) → chat(caption) → http(X post) → end
 *
 * The test asserts the structural primitives — cron trigger, OpenAI/image
 * generation HTTP, X/Twitter HTTP, in that order — not the exact node ids,
 * descriptions, or chat-node count.
 */
import { describe, it, expect } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import type { WorkflowNode } from '@runhq/server-protocol';
import {
  HAS_ANTHROPIC_KEY,
  LIVE_TEST_TIMEOUT_MS,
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
 * Persona for the X-cats scenario. Answers product-level questions only —
 * NEVER describes the graph shape. The agent must figure out node count
 * and types from the goal text.
 */
function personaReply(question: string, options: readonly string[] | undefined): string {
  const q = question.toLowerCase();

  // X credentials / API. Specific match before generic credentials block.
  if (/\bx\b.*(api|credential|key|token|auth|developer|secret)|twitter.*(api|credential|key|token|auth|developer|secret)|oauth.*(twitter|\bx\b)/.test(q)) {
    return 'X API credentials are in env vars: X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_SECRET. Use OAuth 1.0a user-context for POST /2/tweets.';
  }
  // Image generation API keys
  if (/(openai|image.*gen|dalle|stable|midjourney|gpt-image|replicate).*(api|key|token|credential|secret)|api.*key.*(image|openai)/.test(q)) {
    return 'OPENAI_API_KEY is set in env. Use the /v1/images/generations endpoint with model gpt-image-1.';
  }
  // Prompt style / variety
  if (/(prompt|style|image.*subject|what.*cat|cat.*type|theme.*image|variation|variety)/.test(q)) {
    return 'Rotate prompts each day: tabby with yarn, fluffy persian in sunbeam, black cat with green eyes, ginger cat sleeping, calico in basket. Photorealistic, studio lighting, square.';
  }
  // Tweet text style
  if (/(tweet.*text|caption|post.*text|tweet.*content|what.*say|message.*body)/.test(q)) {
    return 'Short caption (~80 chars) with a cat emoji and 1-2 hashtags like #caturday #cats. Vary the wording.';
  }
  // Generic credentials catch-all — MUST precede the schedule branch.
  // A credentials question often describes the pipeline ("set up the DAILY
  // cat image pipeline, I need your API keys"); the literal word "daily"
  // there must NOT be mis-answered with a schedule. Any mention of
  // keys/credentials/tokens is a credentials question first.
  if (/credential|auth|api[\s-]?key|token|password|secret|env var/.test(q)) {
    return 'All credentials are in env vars on the server: OPENAI_API_KEY for image generation, and X_API_KEY/X_API_SECRET/X_ACCESS_TOKEN/X_ACCESS_SECRET for posting to X (OAuth 1.0a).';
  }
  // Time / cadence
  if (/schedule|when|time|cadence|frequency|how often|cron|every day|each day|daily|9am|9 am/.test(q)) {
    return '9am UTC every day.';
  }
  // Destructive-op confirmation
  if (/proceed|confirm|continue|approv|sound good|look right|go ahead/.test(q)) {
    return 'Yes, proceed.';
  }
  if (options && options.length > 0) return options[0];
  return 'Use sensible defaults.';
}

interface ConversationLog {
  turn: number;
  who: 'assistant' | 'user';
  text: string;
  toolCall?: { name: string; input: unknown };
}

describe('Live — cat-image-to-X scenario (Pattern C: media-gen + post)', () => {
  maybe('"daily cat image on X" → modify_workflow with cron + image-gen http + X-post http', async () => {
    const objective =
      'every day at 9am, generate an AI cat image using OpenAI image generation API, then post it on X (Twitter) with a fun caption';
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
    const MAX_TURNS = 8;

    while (turn < MAX_TURNS) {
      turn += 1;
      const r = await callLive({
        system,
        tools,
        messages: conversation,
        maxTokens: 3000,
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
    console.log('\n=== CAT-IMAGE-X CONVERSATION LOG ===');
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

    // --- Cron trigger (the recurring daily fire) ---
    // Either added new as a cron OR the existing trigger was patched to cron.
    const cronTrigger = ops.find(o => {
      if (o.kind === 'add_node' && o.node?.type === 'trigger') {
        const data = JSON.stringify(o.node?.data ?? {});
        return /cron/i.test(data) && /9/.test(data);
      }
      if (o.kind === 'update_node') {
        const data = JSON.stringify(o.patch?.data ?? {});
        return /cron/i.test(data) && /9/.test(data);
      }
      return false;
    });
    expect(cronTrigger).toBeDefined();

    // --- Image-generation step ---
    // Capability assertion, not shape lock-in: the agent must add a node
    // that calls an image-generation surface. Pattern C prefers an `http`
    // node, but a `terminal` running `curl https://api.openai.com/v1/images
    // /generations` (or a chat node that hands off to one) achieves the
    // same outcome — model-dependent decomposition. We assert the
    // CAPABILITY (a node references the image-gen API) and which node type
    // is a soft preference, not a hard gate. A graph with NO image-gen
    // reference anywhere still fails (that's the real bar).
    // Only `http` (calls the API directly) or `terminal` (curls it) count as
    // the API-calling step. A `chat` node is EXCLUDED even if its
    // instructions mention "openai"/"X" — chat cannot make HTTP calls
    // (the Pattern C rule), so a caption-writing chat node that merely
    // references the destination is NOT the generation/post step.
    const IMG_RE = /openai|images?\/generations?|dall.?e|gpt.?image|replicate|stability|stable.?diffusion|fal\.ai|ideogram/i;
    const callsApi = (o: OpShape, re: RegExp) =>
      (o.node?.type === 'http' || o.node?.type === 'terminal')
      && re.test(JSON.stringify(o.node?.data ?? {}));
    const imageGenNode = addNodes.find(o => callsApi(o, IMG_RE));
    expect(imageGenNode, 'no http/terminal node calls an image-generation API').toBeDefined();
    if (imageGenNode?.node?.type !== 'http') {
      // eslint-disable-next-line no-console
      console.warn(`[live] image-gen step is type=${imageGenNode?.node?.type}, Pattern C prefers http — acceptable but flagged`);
    }

    // --- X / Twitter post step (same capability-not-shape principle) ---
    const X_RE = /api\.twitter\.com|api\.x\.com|\/2\/tweets|tweets\b|twitter.*oauth/i;
    const xPostNode = addNodes.find(o => callsApi(o, X_RE));
    expect(xPostNode, 'no http/terminal node posts to the X/Twitter API').toBeDefined();
    if (xPostNode?.node?.type !== 'http') {
      // eslint-disable-next-line no-console
      console.warn(`[live] X-post step is type=${xPostNode?.node?.type}, Pattern C prefers http — acceptable but flagged`);
    }

    // --- Ordering: the image-gen step must come before the X-post step
    //     (you can't post an image you haven't generated). When they're
    //     distinct nodes, image-gen must not be strictly after X-post in
    //     add_node order. When the agent crammed both into ONE node
    //     (imageGenNode === xPostNode), ordering is intrinsically satisfied. ---
    if (imageGenNode !== xPostNode) {
      const imgIdx = addNodes.indexOf(imageGenNode!);
      const xIdx = addNodes.indexOf(xPostNode!);
      expect(imgIdx, 'image-gen step must not come after the X-post step').toBeLessThan(xIdx);
    }

    // --- Connectivity sanity: at least 3 edges (a real multi-node pipeline,
    //     not a single orphaned node). ---
    const addEdges = ops.filter(o => o.kind === 'add_edge');
    expect(addEdges.length).toBeGreaterThanOrEqual(3);

    // --- INVARIANT: no in-graph planner + no trigger dead-ends ---
    // This harness captures the modify_workflow ops, not a materialized
    // WorkflowDefinition. Each add_node's {type,data} IS a WorkflowNode shape:
    // assert none is a legacy bootstrap planner, and every trigger node
    // introduced in this batch is the source of at least one add_edge.
    const builtNodes = addNodes
      .filter(o => !!o.node)
      .map(o => o.node as unknown as WorkflowNode);
    expect(builtNodes.some(isLegacyBootstrapPlanner)).toBe(false);

    const edgeRefStrings = addEdges.map(o => JSON.stringify(o.edge ?? {}));
    for (const t of addNodes.filter(o => o.node?.type === 'trigger')) {
      const ref = t.localRef ?? (t.node?.data as { id?: string } | undefined)?.id;
      const refClean = String(ref ?? '').replace(/^@/, '');
      expect(
        refClean.length > 0 && edgeRefStrings.some(s => s.includes(refClean)),
      ).toBe(true);
    }
  }, LIVE_TEST_TIMEOUT_MS * 3);
});
