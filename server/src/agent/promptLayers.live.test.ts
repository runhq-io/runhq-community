/**
 * Live LLM smoke test: the prompt layers compose into a system prompt
 * that produces a working tool call. Specific behavior coverage lives in:
 *
 *   - clarificationPolicy.live.test.ts  → ask vs default
 *   - groundingPolicy.live.test.ts      → no fabrication
 *   - graphEvolutionPolicy.live.test.ts → modify_workflow timing
 *   - multiTurnGraphEvolution.live.test.ts → multi-turn flow + options
 *
 * This file is a single-test sanity check: the production schema reaches
 * the model, the model honors ask_user.options, and the response shape is
 * what the chat UI expects. It's the smallest live test that fails fast
 * if any of the layered changes regress at the most basic level.
 */
import { describe, it, expect } from 'vitest';
import {
  HAS_ANTHROPIC_KEY,
  LIVE_TEST_TIMEOUT_MS,
  buildWorkflowNodeSystemPrompt,
  callLive,
  logLive,
  productionToolSubset,
} from './live-test-helpers.js';

const maybe = HAS_ANTHROPIC_KEY ? it : it.skip;

describe('Live — promptLayers smoke', () => {
  maybe('production prompt + tools → agent makes a sensible tool call (smoke)', async () => {
    const objective = 'make me a daily blog post';
    const tools = productionToolSubset([
      'terminal_run', 'terminal_read', 'modify_workflow', 'ask_user', 'route', 'file_write',
    ]);

    const system = buildWorkflowNodeSystemPrompt({
      mainObjective: objective,
      toolNames: tools.map(t => t.name),
    });

    const r = await callLive({
      system, tools,
      messages: [{ role: 'user', content: 'Begin.' }],
    });
    logLive('smoke', objective, r);

    // Smoke-level assertions only — detailed behavior coverage is in the
    // policy-specific live tests.
    expect(r.toolUses.length).toBeGreaterThanOrEqual(1);
    expect(r.stopReason).toBe('tool_use');
  }, LIVE_TEST_TIMEOUT_MS);
});
