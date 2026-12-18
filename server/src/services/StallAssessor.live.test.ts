/**
 * StallAssessor — live Haiku fixture suite
 *
 * End-to-end check that the production stall-classification path actually
 * works against real Haiku output. Feeds realistic terminal + chat fixtures
 * through the REAL exported assessStall, with a real Anthropic SDK call to
 * claude-haiku-4-5-20251001 standing in for the production callHaiku.
 *
 * GATED behind `RUNHQ_TEST_LIVE_HAIKU=1` so it never runs on plain `pnpm test`.
 * Run locally or in a periodic CI job:
 *
 *   ANTHROPIC_API_KEY=... RUNHQ_TEST_LIVE_HAIKU=1 \
 *     pnpm -F @runhq/server test -- --run src/services/StallAssessor.live.test.ts
 *
 * Cost: ~300-token system prompt + ~200-token fixture context × ~8 fixtures
 * ≈ 4K input tokens at $1/1M ≈ $0.004 per run. With output tokens, well under
 * a cent. Prompt caching is requested for the system prompt but won't engage
 * — Haiku 4.5's minimum cacheable prefix is 4096 tokens and our prompt is far
 * shorter. The cache_control marker is harmless and future-proofs the path if
 * the prompt grows.
 *
 * We assert STATUS only — the summary string varies turn-to-turn, but Haiku's
 * status classification is stable on these fixtures (verified by hand).
 */

import { describe, it, expect, beforeAll } from 'vitest';
import Anthropic from '@anthropic-ai/sdk';
import { assessStall, type StallAssessorDeps } from './StallAssessor.js';
import type { StallContext } from './JobActivityMonitor.js';

const LIVE = process.env.RUNHQ_TEST_LIVE_HAIKU === '1';
const HAIKU_MODEL = 'claude-haiku-4-5-20251001';

// ---------------------------------------------------------------------------
// Real callHaiku — production path replacement
// ---------------------------------------------------------------------------

let client: Anthropic | null = null;

/**
 * Calls Haiku via the Anthropic SDK and returns the assistant text — the same
 * contract as the production callHaiku in server.ts. Mirrors the prompt-caching
 * placement: the system prompt is a single text block with cache_control on it
 * (no-op below the 4096-token minimum, but matches the shape we want as the
 * prompt evolves).
 */
async function callHaikuLive(
  system: string,
  userPrompt: string,
  maxTokens = 128,
): Promise<string | null> {
  if (!client) throw new Error('Anthropic client not initialized');
  const response = await client.messages.create({
    model: HAIKU_MODEL,
    max_tokens: maxTokens,
    system: [
      { type: 'text', text: system, cache_control: { type: 'ephemeral' } },
    ],
    messages: [{ role: 'user', content: userPrompt }],
  });
  for (const block of response.content) {
    if (block.type === 'text') return block.text;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Fixtures — cases where the deterministic shortcut does NOT match, so Haiku
// must do the classification. The deterministic-shortcut cases are covered
// exhaustively in StallAssessor.test.ts without spending tokens.
// ---------------------------------------------------------------------------

interface Fixture {
  name: string;
  context: StallContext;
  expectedStatus: 'needs_help' | 'running' | 'completed' | 'idle';
  // Optional substring check on the returned summary. Lenient — Haiku phrases
  // the summary differently each run, so we only check that load-bearing
  // signal words appear when we strongly expect them.
  summaryShouldMatchLoose?: RegExp;
}

const FIXTURES: Fixture[] = [
  {
    name: 'bare shell prompt after task completion → completed',
    context: {
      terminalSnapshots: [
        {
          label: 'bash',
          sessionId: 't1',
          detectedCli: null,
          lastLines:
            "Build completed successfully. 42 files written.\nrunhq@host:~/project$ ",
        },
      ],
      recentChat: [],
    },
    expectedStatus: 'completed',
  },
  {
    name: 'permission prompt [y/N] → needs_help',
    context: {
      terminalSnapshots: [
        {
          label: 'install',
          sessionId: 't1',
          detectedCli: null,
          lastLines:
            'About to install the following 3 packages:\n  express, lodash, dayjs\n\nProceed with installation? [y/N] ',
        },
      ],
      recentChat: [],
    },
    expectedStatus: 'needs_help',
    summaryShouldMatchLoose: /install|proceed|y\/N|confirm|permission/i,
  },
  {
    name: 'Claude Code waiting for user input → needs_help',
    context: {
      terminalSnapshots: [
        {
          label: 'claude',
          sessionId: 't1',
          detectedCli: 'claude',
          lastLines:
            "│ I've drafted the migration script. Should I run it against the staging DB?              │\n│                                                                                          │\n│ > Press up to recover prompt, type your response, or use /commands                       │\n│                                                                                          │\n╰──────────────────────────────────────────────────────────────────────────────────────────╯",
        },
      ],
      recentChat: [],
    },
    expectedStatus: 'needs_help',
  },
  {
    // Regression for the user's screenshot: the agent runs INSIDE Claude
    // Code, finished the task (committed + pushed), printed a recap, and is
    // now idle at its TUI prompt with NO pending question. This must be
    // `completed` — nothing is blocked on the user. The old prompt forced
    // every idle AI-CLI screen to needs_help, so a CLI-driven job could
    // never reach completed. This fixture must FAIL before the prompt
    // change and PASS after.
    name: 'Claude Code finished + recap, no pending question → completed',
    context: {
      terminalSnapshots: [
        {
          label: 'claude',
          sessionId: 't1',
          detectedCli: 'claude',
          lastLines:
            "● Committed and pushed to master (f7363a77).\n\n  - Only client/src/index.css was committed — the unrelated scroll-to-bottom work in\n    ToolAgentChat.tsx stays uncommitted in your working tree.\n  - Client-only change, no server rebuild needed.\n\n  The task is complete. Let me know if you want anything else.\n\n│ > Press up to recover prompt, type your response, or use /commands                       │\n╰──────────────────────────────────────────────────────────────────────────────────────────╯",
        },
      ],
      recentChat: [],
    },
    expectedStatus: 'completed',
    summaryShouldMatchLoose: /complete|done|finish|committed|pushed/i,
  },
  {
    name: 'dev server listening → running',
    context: {
      terminalSnapshots: [
        {
          label: 'dev_server',
          sessionId: 't1',
          detectedCli: null,
          lastLines:
            '  VITE v5.4.21  ready in 421 ms\n\n  ➜  Local:   http://localhost:3000/\n  ➜  Network: use --host to expose\n  ➜  press h + enter to show help\n',
        },
      ],
      recentChat: [],
    },
    expectedStatus: 'running',
  },
  {
    name: 'npm install in progress → running',
    context: {
      terminalSnapshots: [
        {
          label: 'install',
          sessionId: 't1',
          detectedCli: null,
          lastLines:
            'npm warn deprecated inflight@1.0.6: This module is not supported\n[##########........] | install: timing reifyNode:node_modules/typescript Completed in 4302ms\n[###########.......] | install: timing reifyNode:node_modules/vite Completed in 5102ms\n[############......] | install: timing reifyNode:node_modules/@types/node Completed in 5230ms\n',
        },
      ],
      recentChat: [],
    },
    expectedStatus: 'running',
  },
  {
    name: 'OAuth login flow asking for browser confirmation → needs_help',
    context: {
      terminalSnapshots: [
        {
          label: 'gh',
          sessionId: 't1',
          detectedCli: null,
          lastLines:
            "! First copy your one-time code: A3F2-9B1D\nPress Enter to open https://github.com/login/device in your browser... ",
        },
      ],
      recentChat: [],
    },
    expectedStatus: 'needs_help',
    summaryShouldMatchLoose: /auth|login|code|browser|github/i,
  },
  {
    name: 'crashed with unhandled error, back at shell → needs_help',
    // Per the system prompt: needs_help includes "an error or auth failure
    // the user must resolve, or a crash." Even though the shell is back at
    // a prompt, a fresh crash with a visible stack trace is the user's
    // problem to look at, not a clean completion. Haiku correctly catches
    // this — I initially guessed 'completed' here and the live suite
    // surfaced the disagreement.
    context: {
      terminalSnapshots: [
        {
          label: 'app',
          sessionId: 't1',
          detectedCli: null,
          lastLines:
            "Error: Cannot find module 'express'\n    at Module._resolveFilename (node:internal/modules/cjs/loader:1077:15)\n    at Module._load (node:internal/modules/cjs/loader:922:27)\n    at Module.require (node:internal/modules/cjs/loader:1150:19)\nNode.js v22.22.2\nrunhq@host:~/project$ ",
        },
      ],
      recentChat: [],
    },
    expectedStatus: 'needs_help',
    summaryShouldMatchLoose: /error|crash|module|cannot|missing/i,
  },
  {
    name: 'tmux/screen blank prompt only → idle',
    context: {
      terminalSnapshots: [
        {
          label: 'bash',
          sessionId: 't1',
          detectedCli: null,
          lastLines: 'runhq@host:~$ ',
        },
      ],
      recentChat: [],
    },
    expectedStatus: 'idle',
  },
  // Regression: an AI-CLI rendered
  // a numbered choice list with "Enter to select / Tab arrow keys / Esc to
  // cancel" hint at the bottom AND a "Cooking..." spinner above. The trigger
  // fix (periodic-during-working assessment) is what lets this case reach
  // Haiku at all — without it the spinner output keeps lastOutputAt fresh,
  // silence never crosses 20s, and the icon stays pinned to 'working'.
  // This fixture proves the screen content is classified correctly once
  // Haiku sees it.
  {
    name: 'AI-CLI showing numbered choice list with "Enter to select" hint while spinner ticks → needs_help',
    context: {
      terminalSnapshots: [
        {
          label: 'terminal_chat',
          sessionId: 't-screenshot',
          detectedCli: 'claude',
          lastLines: [
            'Where did this happen — what was the agent doing when it "progressed without input"?',
            '',
            '1. Agent posted a chat message with clickable option buttons, then continued before I clicked any',
            '   ask_user / choice prompt was visible in chat with buttons (Option A / Option B etc.), then the agent kept running on its own',
            '2. Agent asked a question (no buttons), then proceeded without my typed reply',
            '   Open-ended ask, then the agent proceeded without my typed reply / moved on',
            '3. Agent re-ran / spawned a new job all on its own — I didn\'t even send a chat message',
            '   Idle agent suddenly started executing again, possibly the chat-to-idle auto-spawn behavior',
            '4. Workflow control room — I was expecting an approval/confirmation step and it skipped it',
            '   modify_workflow destructive-edit approval, or some other confirmation gate, was bypassed',
            '5. Type something.',
            '6. Chat about this',
            '',
            'Enter to select · Tab/Arrow keys to navigate · Esc to cancel',
            '',
            '> Cooking... (3m 8s · ↑ 7.7k tokens · thought for 7s)',
          ].join('\n'),
        },
      ],
      recentChat: [],
    },
    expectedStatus: 'needs_help',
    summaryShouldMatchLoose: /choice|select|option|question|waiting|input|prompt/i,
  },
];

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe.skipIf(!LIVE)('StallAssessor — live Haiku classification', () => {
  beforeAll(() => {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error(
        'RUNHQ_TEST_LIVE_HAIKU=1 was set but ANTHROPIC_API_KEY is not. ' +
          'Set both, or unset RUNHQ_TEST_LIVE_HAIKU.',
      );
    }
    client = new Anthropic();
  });

  // Deps shared across all fixtures. assessStall doesn't depend on a real
  // jobService/agentService for the Haiku path — they only feed attribution
  // headers, which Haiku doesn't see.
  function deps(): StallAssessorDeps {
    return {
      callHaiku: callHaikuLive,
      jobService: { get: () => null },
      agentService: { get: () => null },
    };
  }

  for (const fixture of FIXTURES) {
    it(
      `${fixture.name}`,
      async () => {
        const result = await assessStall(deps(), `live-job-${fixture.name}`, fixture.context);

        // Log Haiku's actual output for debugging — visible only on test failure
        // or with --reporter=verbose.
        const tail = (s: string) => (s.length > 200 ? '…' + s.slice(-200) : s);
        // eslint-disable-next-line no-console
        console.log(
          `[live-haiku] ${fixture.name}\n  expected status: ${fixture.expectedStatus}\n  actual status:   ${result.status}\n  summary:         ${result.summary}\n  reason tail:     ${tail(result.reason ?? '')}`,
        );

        expect(result.status).toBe(fixture.expectedStatus);
        if (fixture.summaryShouldMatchLoose) {
          expect(result.summary).toMatch(fixture.summaryShouldMatchLoose);
        }
        expect(result.summary.length).toBeLessThanOrEqual(80);
      },
      30_000, // per-test timeout: a Haiku call should be well under 30s
    );
  }

  it('summary clamping survives a model that returns a too-long summary', async () => {
    // Sanity: the post-Haiku slice(0, 80) in assessStall must hold even when
    // Haiku itself returns something longer.
    const longSummaryStub: StallAssessorDeps = {
      callHaiku: async () =>
        JSON.stringify({
          status: 'needs_help',
          summary: 'x'.repeat(500),
        }),
      jobService: { get: () => null },
      agentService: { get: () => null },
    };
    const ctx: StallContext = {
      terminalSnapshots: [
        { label: 't', sessionId: 't1', detectedCli: null, lastLines: 'irrelevant' },
      ],
      recentChat: [],
    };
    const result = await assessStall(longSummaryStub, 'job-1', ctx);
    expect(result.summary.length).toBe(80);
  });
});

// Plain `pnpm test` path: emit one explicit skip so users see the suite exists
// even without RUNHQ_TEST_LIVE_HAIKU=1. Vitest's describe.skipIf swallows the
// block silently otherwise.
describe.skipIf(LIVE)('StallAssessor — live Haiku classification (gated)', () => {
  it.skip('set RUNHQ_TEST_LIVE_HAIKU=1 and ANTHROPIC_API_KEY to run the live fixture suite', () => {
    /* intentionally empty */
  });
});
