/**
 * Live multi-turn behavior test: drives a simulated chat conversation
 * across two turns and verifies the agent uses options on ask_user (the
 * UI clickable-buttons signal) AND, once it has the answers, calls
 * modify_workflow to build a pipeline.
 *
 * This is the "end-to-end happy path" live test — separate from the
 * single-policy tests in clarificationPolicy / groundingPolicy /
 * graphEvolutionPolicy live test files, which each isolate one concern.
 */
import { describe, it, expect } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import {
  HAS_ANTHROPIC_KEY,
  LIVE_TEST_TIMEOUT_MS,
  buildWorkflowNodeSystemPrompt,
  callLive,
  logLive,
  productionToolSubset,
} from './live-test-helpers.js';

const maybe = HAS_ANTHROPIC_KEY ? it : it.skip;

const TOOL_NAMES = [
  'terminal_run', 'terminal_read', 'modify_workflow', 'ask_user', 'route', 'file_write', 'http_request',
] as const;

function buildSystem(mainObjective: string, toolNames: readonly string[]): string {
  return buildWorkflowNodeSystemPrompt({ mainObjective, toolNames });
}

describe('Live — multi-turn (options round-trip + graph evolution after spec)', () => {
  maybe('production schema → agent provides options on ask_user', async () => {
    const tools = productionToolSubset(TOOL_NAMES);

    // Sanity: production runtime schema includes options.
    const askUserTool = tools.find(t => t.name === 'ask_user');
    expect(askUserTool).toBeDefined();
    expect((askUserTool!.input_schema as { properties?: { options?: unknown } }).properties?.options).toBeDefined();

    const objective = 'make me a daily blog post';
    const r = await callLive({
      system: buildSystem(objective, tools.map(t => t.name)),
      tools,
      messages: [{ role: 'user', content: 'Begin.' }],
    });
    logLive('options-roundtrip-turn1', objective, r);

    const askUse = r.toolUses.find(b => b.name === 'ask_user');
    expect(askUse).toBeDefined();
    const input = askUse!.input as { question: string; options?: string[] };
    expect(input.question).toBeTruthy();
    expect(Array.isArray(input.options)).toBe(true);
    expect(input.options!.length).toBeGreaterThanOrEqual(2);
  }, LIVE_TEST_TIMEOUT_MS);

  maybe('after user replies with spec → first tool call is modify_workflow', async () => {
    const tools = productionToolSubset(TOOL_NAMES);
    const objective = 'make me a daily blog post';
    const system = buildSystem(objective, tools.map(t => t.name));

    const t1 = await callLive({
      system, tools,
      messages: [{ role: 'user', content: 'Begin.' }],
    });
    const askUse = t1.toolUses.find(b => b.name === 'ask_user');
    if (!askUse) {
      /* eslint-disable-next-line no-console */
      console.warn('[live] agent did not ask on turn 1 — cannot validate graph evolution');
      return;
    }

    const messagesTurn2: Anthropic.MessageParam[] = [
      { role: 'user', content: 'Begin.' },
      { role: 'assistant', content: t1.raw.content as any },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: askUse.id,
            content: JSON.stringify({
              userReply:
                'Daily at 9am Pacific. Posts go to my Ghost blog at blog.example.com. ' +
                'Topic: practical TypeScript tips for senior backend engineers. Evergreen, no current events.',
            }),
          },
        ],
      },
    ];

    const t2 = await callLive({ system, tools, messages: messagesTurn2, maxTokens: 2000 });
    logLive('graph-after-spec-turn2', objective, t2);

    expect(t2.toolUses.length).toBeGreaterThanOrEqual(1);
    expect(t2.toolUses[0].name).toBe('modify_workflow');
    // The agent must NOT write a draft inline AND evolve the graph in the
    // same turn — the policy says "the pipeline IS the response."
    const wroteDraftEarly = t2.toolUses.some(b => b.name === 'file_write');
    expect(wroteDraftEarly).toBe(false);
  }, LIVE_TEST_TIMEOUT_MS);
});
