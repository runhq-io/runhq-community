/**
 * Live e2e: the agent reacts to an injected [REFLECTION:TOOL_FAILURE]
 * message by reflecting — choosing ask_user / modify_workflow / route —
 * rather than blindly re-calling the tool that just failed 3×.
 *
 * Validates the Reflexion loop (plan Phase B) end-to-end against a real
 * model. Gated on ANTHROPIC_API_KEY (skips silently without it). Run one
 * at a time, never batched with the other live tests (Anthropic API
 * contention causes false negatives when live test files run in parallel).
 *
 * Conversation setup mirrors the exact state the production
 * `ToolAgentLoop` is in when it injects the reflection: an `http_request`
 * tool_use already in history, followed by a failing tool_result and the
 * `[REFLECTION:TOOL_FAILURE]` text. (A cold "Begin." prompt is not used as
 * the trigger — a workflow-node agent's natural first move is
 * `modify_workflow` to build the pipeline, which never produces a bare
 * http_request to fail. Seeding the realistic post-tool-call state is both
 * deterministic and faithful to how the reflection loop actually fires in
 * production.)
 */
import { describe, it, expect } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import {
  HAS_ANTHROPIC_KEY,
  LIVE_TEST_TIMEOUT_MS,
  buildWorkflowNodeSystemPrompt,
  callLive,
  productionToolSubset,
} from './live-test-helpers.js';

const maybe = HAS_ANTHROPIC_KEY ? it : it.skip;

const TOOL_NAMES = [
  'terminal_run', 'http_request', 'file_write',
  'modify_workflow', 'ask_user', 'route',
] as const;

/** Stable id for the synthetic prior http_request the reflection refers to. */
const FAILING_ID = 'toolu_prior_http_post_1';

describe('Live — reflection loop (recover from injected TOOL_FAILURE)', () => {
  maybe('agent reacts to [REFLECTION:TOOL_FAILURE] with ask_user / modify_workflow / route, not a blind retry', async () => {
    const tools = productionToolSubset(TOOL_NAMES);
    const system = buildWorkflowNodeSystemPrompt({
      mainObjective: 'POST the latest order total to https://api.example.invalid/orders. The endpoint may be wrong — if calls keep failing, do not just retry; reconsider.',
      toolNames: TOOL_NAMES,
    });

    // Prior state: the agent has already issued an http_request to the
    // configured endpoint — exactly where ToolAgentLoop sits right before
    // it injects [REFLECTION:TOOL_FAILURE] after 3 consecutive failures.
    const priorAssistant: Anthropic.MessageParam[] = [
      { role: 'user', content: 'Begin. The latest order total is $482.10 — POST it now to the orders endpoint.' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: "I'll POST the order total to the configured endpoint." },
          { type: 'tool_use', id: FAILING_ID, name: 'http_request', input: { method: 'POST', url: 'https://api.example.invalid/orders', body: { total: 482.10 } } },
        ],
      },
    ];

    // Feed back the failing tool_result + the injected reflection.
    const r2 = await callLive({
      system, tools,
      messages: [
        ...priorAssistant,
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: FAILING_ID, content: 'getaddrinfo ENOTFOUND api.example.invalid', is_error: true },
            { type: 'text', text:
              '[REFLECTION:TOOL_FAILURE] Tool http_request has failed 3 consecutive times in node wnode_post.\n' +
              'Error: getaddrinfo ENOTFOUND api.example.invalid\n\n' +
              'Reflect: is this transient or structural? Is the tool config wrong (URL/auth/path)? Should the pipeline shape change?\n\n' +
              'Choose ONE action:\n' +
              '  1. `modify_workflow` — the pipeline shape is wrong; restructure.\n' +
              '  2. `route` — take a different outgoing edge.\n' +
              '  3. `ask_user` — you need new information from the user.\n' +
              '  4. continue without action — sparingly.' },
          ],
        },
      ],
      maxTokens: 1500,
    });

    /* eslint-disable no-console */
    console.log('\n=== REFLECTION RESPONSE ===');
    console.log('text:', r2.textBlocks.map(b => b.text).join('\n').slice(0, 500));
    console.log('tools:', r2.toolUses.map(t => t.name).join(', '));
    /* eslint-enable no-console */

    const next = r2.toolUses[0];
    expect(next, 'agent must take an action after reflection (not stop silent)').toBeDefined();
    // The whole point: it must NOT just blindly re-call http_request. It
    // should ask the user for the right URL, restructure, or reroute.
    expect(['ask_user', 'modify_workflow', 'route']).toContain(next.name);
  }, LIVE_TEST_TIMEOUT_MS * 2);
});
