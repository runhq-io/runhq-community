/**
 * Shared helpers for live LLM tests.
 *
 * Live tests (`*.live.test.ts`) drive real Anthropic API calls to verify
 * that prompt + tool composition changes actually produce the intended
 * behavior. They're a permanent part of the test suite — not one-off
 * validation — and run via `pnpm test:live` (cost: a few cents per run).
 *
 * Without ANTHROPIC_API_KEY, every live test skips silently. With the key,
 * each test exercises one specific LLM behavior the prompt is supposed to
 * elicit and asserts on the actual tool call / structured output, not on
 * the exact text (which varies run-to-run).
 *
 * Design principles for live tests:
 *
 *   1. Assert on STRUCTURE, not text. "First tool call is X" or "options
 *      array length >= 2" — never "the question matches this regex".
 *   2. Use the cheapest viable model (claude-haiku-4-5). Test the prompt's
 *      stickiness, not the model's max capability.
 *   3. Log full input/output to stdout so failures are debuggable without
 *      a second run.
 *   4. One concern per test. "default for reversible" is one test;
 *      "ask for irreversible" is another. Don't bundle.
 *   5. Wrap calls in a 60-90s timeout; haiku usually responds in ~2-15s.
 */
import Anthropic from '@anthropic-ai/sdk';
import { AGENT_TOOLS } from '@runhq/server-runtime';
import { appendAgentRunLayers } from './promptLayers.js';
import {
  defaultCapabilities,
  defaultClarificationPolicy,
  defaultGraphEvolutionPolicy,
  defaultGroundingPolicy,
  defaultReflectionPolicy,
  defaultWorkflowNodeRoutePolicy,
} from './policies/index.js';

export const LIVE_TEST_MODEL = 'claude-haiku-4-5-20251001';
export const LIVE_TEST_MAX_TOKENS = 1500;
export const LIVE_TEST_TIMEOUT_MS = 90_000;

/** True when ANTHROPIC_API_KEY is set — gate live tests with this. */
export const HAS_ANTHROPIC_KEY = !!process.env.ANTHROPIC_API_KEY;

/**
 * Pick a subset of production tool definitions matching the names provided.
 * Adapts the runtime tool list to Anthropic SDK's Tool shape (the schema
 * objects are compatible by construction; this just narrows the type).
 *
 * Use this so live tests exercise the exact tool descriptions the
 * production agent sees — not stripped-down test versions that pass
 * trivially but tell us nothing about how the production prompts actually
 * behave.
 */
export function productionToolSubset(names: readonly string[]): Anthropic.Tool[] {
  const want = new Set(names);
  return AGENT_TOOLS
    .filter(t => want.has(t.name))
    .map(t => ({
      name: t.name,
      description: t.description,
      input_schema: t.input_schema as Anthropic.Tool['input_schema'],
    }));
}

/**
 * Construct a lazily-initialized Anthropic client. Reading ANTHROPIC_API_KEY
 * at module load time would fail-fast in dev shells without the key; lazy
 * keeps live tests skippable.
 */
export function getAnthropicClient(): Anthropic {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) throw new Error('ANTHROPIC_API_KEY required for live test');
  return new Anthropic({ apiKey: key });
}

export interface LiveCallResult {
  toolUses: Anthropic.ToolUseBlock[];
  textBlocks: Anthropic.TextBlock[];
  stopReason: string | null;
  usage: { inputTokens: number; outputTokens: number };
  raw: Anthropic.Message;
}

/**
 * Make a single Claude call and decompose the response into tool uses + text.
 * The structured return shape makes assertions readable in tests.
 */
/**
 * Model capable of the hardest graph-evolution scenarios (branch + review +
 * rework loop; multi-http media pipelines). Haiku (LIVE_TEST_MODEL) reliably
 * handles linear/recurring shapes but collapses the branch+loop scenario to a
 * linear graph — a model-capability ceiling, not a system bug (verified: same
 * degenerate output at the pre-Phase-A baseline). Tests that assert the
 * branching/media capability pass `model: LIVE_TEST_MODEL_CAPABLE` so the
 * structural assertions validate the SYSTEM's capability, not haiku's ceiling.
 */
export const LIVE_TEST_MODEL_CAPABLE = 'claude-sonnet-4-6';

export async function callLive(args: {
  system: string;
  messages: Anthropic.MessageParam[];
  tools: Anthropic.Tool[];
  maxTokens?: number;
  /** Override the default test model (LIVE_TEST_MODEL = haiku). Use
   * LIVE_TEST_MODEL_CAPABLE for scenarios beyond haiku's reliable ceiling. */
  model?: string;
}): Promise<LiveCallResult> {
  const client = getAnthropicClient();
  const resp = await client.messages.create({
    model: args.model ?? LIVE_TEST_MODEL,
    max_tokens: args.maxTokens ?? LIVE_TEST_MAX_TOKENS,
    // Temperature 0 for behavioral determinism. The live tests assert on
    // structure (which tool is called first, options-array length), so the
    // model's tendency to vary phrasing is fine — but its tendency to flip
    // between asking-once and asking-twice across runs makes tests flaky.
    // Pinning temperature to 0 cuts that variance materially.
    temperature: 0,
    system: args.system,
    tools: args.tools,
    messages: args.messages,
  });
  return {
    toolUses: resp.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use'),
    textBlocks: resp.content.filter((b): b is Anthropic.TextBlock => b.type === 'text'),
    stopReason: resp.stop_reason,
    usage: { inputTokens: resp.usage.input_tokens, outputTokens: resp.usage.output_tokens },
    raw: resp,
  };
}

/**
 * Compose the production workflow-node system prompt for a live test.
 *
 * Centralizes the prompt-layer composition each live test used to rebuild
 * inline. Mirrors `AgentRun.start`'s workflow-node defaults: capabilities
 * (with optional NOT-available list for grounding-policy scenarios),
 * clarification, grounding, graph evolution (when modify_workflow is
 * available), and a route policy for the supplied outgoing edges.
 *
 * Live tests should NOT hand-build prompts — using this helper guarantees
 * tests see the same prompt the production agent does. When the prompt
 * changes in production, every live test recomposes automatically.
 */
export function buildWorkflowNodeSystemPrompt(args: {
  mainObjective: string;
  toolNames: readonly string[];
  outgoingEdges?: readonly { id: string; source: string; target: string; data?: { description?: string; isDefault?: boolean } }[];
  notAvailableTools?: readonly string[];
}): string {
  const base = `You are operating in an agentic workflow node. Complete the task described below.

STEP INSTRUCTIONS:
Complete the task the user has provided.

MAIN OBJECTIVE:
${args.mainObjective}`;

  const edges = (args.outgoingEdges ?? [{ id: 'e1', source: 'a', target: 'b', data: { description: 'task complete' } }]) as any;
  const supportsGraphEvolution = args.toolNames.includes('modify_workflow');

  return appendAgentRunLayers(base, {
    capabilities: defaultCapabilities({
      available: args.toolNames,
      ...(args.notAvailableTools && args.notAvailableTools.length > 0
        ? { notAvailable: args.notAvailableTools }
        : {}),
    }),
    clarificationPolicy: defaultClarificationPolicy(),
    groundingPolicy: defaultGroundingPolicy(),
    ...(supportsGraphEvolution ? { graphEvolutionPolicy: defaultGraphEvolutionPolicy() } : {}),
    // Mirror AgentRun's WORKFLOW_NODE_DEFAULT_LAYERS: reflectionPolicy is
    // gated on modify_workflow availability (same predicate as
    // graphEvolutionPolicy). Including it here keeps live tests faithful
    // to the production workflow-node prompt — the agent sees the same
    // [REFLECTION:*] guidance it gets at runtime.
    ...(supportsGraphEvolution ? { reflectionPolicy: defaultReflectionPolicy() } : {}),
    routePolicy: defaultWorkflowNodeRoutePolicy(edges),
  });
}

/**
 * Log a live result in a readable form. Always called so failed assertions
 * can be diagnosed without a re-run. Output goes to stdout via console.log
 * — Vitest surfaces it when the test fails.
 */
export function logLive(label: string, mainObjective: string, r: LiveCallResult): void {
  /* eslint-disable no-console */
  console.log(`\n=== LIVE: ${label} ===`);
  console.log(`Task: "${mainObjective}"`);
  console.log(`Stop reason: ${r.stopReason}`);
  console.log(`Tool calls (ordered): ${JSON.stringify(r.toolUses.map(t => t.name))}`);
  if (r.toolUses.length > 0) {
    console.log(`First tool input: ${JSON.stringify(r.toolUses[0].input, null, 2).slice(0, 800)}`);
  }
  if (r.textBlocks.length > 0) {
    const text = r.textBlocks.map(b => b.text).join('\n');
    console.log(`Text (first 500 chars): ${text.slice(0, 500)}`);
  }
  console.log(`Tokens: ${r.usage.inputTokens} in / ${r.usage.outputTokens} out`);
  /* eslint-enable no-console */
}
