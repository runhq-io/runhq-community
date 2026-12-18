/**
 * Ask a read-only coder CLI to propose how to bring up a live preview for a
 * project: a one-time setup command (install/build) plus one or more
 * dev-server start commands bound to the sandbox's `$PORT`.
 *
 * This is the "propose" half of the preview-setup loop: it reads the repo
 * (never writes — `tools: 'readonly'`) and returns JSON shaped by
 * `SETUP_SCHEMA`. The caller (a later task) is responsible for actually
 * running the proposed commands in the sandbox, watching for a live server,
 * and — on failure — calling back in here with `prior` (the commands that
 * didn't work, plus the boot logs) so the next attempt can revise instead of
 * repeating the same mistake blind.
 *
 * A schema-constrained `runHeadlessCoder` call, `deps.run` injected for tests.
 */
import { runHeadlessCoder, type CoderKind } from '../headlessCoder.js';
import * as os from 'node:os';
import { isMemoryBudgetFailure, SETUP_TIMEOUT_MS } from './previewPipeline.js';
import { computeSetupMemoryLimitBytes, formatBytes } from '../memoryScope.js';
import type { PreviewStartCommandSuggestion } from '@runhq/server-protocol';

/**
 * Strict output schema — every prop required, optionals nullable via
 * `type: ['string', 'null']`. This is the `codex --output-schema` gotcha:
 * codex's structured-output validator rejects a schema that omits an
 * optional prop from `required` (unlike a merely-optional JSON Schema prop),
 * so "optional" has to be spelled as "required, but null is a valid value."
 */
export const SETUP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['setupCommand', 'startCommands'],
  properties: {
    setupCommand: { type: ['string', 'null'], description: 'One-time install/build command run once per worktree (e.g. "pnpm i"), or null.' },
    startCommands: {
      type: 'array',
      description: 'Commands that each start a dev-server process bound to $PORT. Multiple for a monorepo (client + backend), using $((PORT+1)) for extra processes.',
      items: { type: 'object', additionalProperties: false, required: ['name', 'command'], properties: { name: { type: 'string' }, command: { type: 'string' } } },
    },
  },
} as const;

const DEFAULT_TIMEOUT_MS = 5 * 60_000;

/**
 * What the setup command may cost. Sourced from the same figures that ENFORCE
 * it, so the prompt can never promise a budget the runtime does not honour.
 */
export interface SetupBudget {
  /** Human-readable memory cap, e.g. "6.4 GB". */
  memoryLabel: string;
  timeoutMinutes: number;
}

function buildPrompt(
  prior?: { setupCommand: string | null; startCommands: PreviewStartCommandSuggestion[]; logs: string },
  budget?: SetupBudget,
): string {
  const parts = [
    'You are configuring live preview commands for this project. Read the repo (package manager, scripts, framework) and output how to run it.',
    'Return: setupCommand (one-time install/build, e.g. "pnpm i", or null) and startCommands — each starts a dev server that MUST bind the port from the $PORT env var.',
    'Framework-correct binding: Next → `next dev -p $PORT`; Vite → `vite --port $PORT`; CRA/other env-port → `PORT=$PORT <cmd>`; custom node → ensure it reads process.env.PORT.',
    'If it is a monorepo needing multiple processes (e.g. client + backend), emit multiple startCommands; secondary processes bind $((PORT+1)), $((PORT+2)), … (guaranteed free).',
    // The three rules below replace a single "prefer the existing dev script,
    // do NOT invent build steps the repo does not have". That rule failed on a
    // real monorepo because nothing was invented: `build:engine`,
    // `build:client` and `build:editor` were all real scripts, and the repo's
    // own `dev` script began with one of them. The coder needed to be told
    // what setup is FOR and what it COSTS, not merely to avoid fabrication.
    'setupCommand installs DEPENDENCIES. The only build it may contain is a single prerequisite the dev server genuinely cannot start without — e.g. a workspace library the dev server imports from `dist`. If the repo has a `dev` script, use it, and do not invent steps the repo does not have.',
    'Do NOT put a production/release build in setupCommand — no `build`, `build:prod`, `next build`, no bundling or minification, and never a CHAIN of build scripts, even when every one of them exists in the repo. A dev server compiles what it needs ON DEMAND, so a production build is many minutes of work the preview then throws away.',
    ...(budget
      ? [`This runs on the user's live workspace under a hard budget: ${budget.memoryLabel} of memory and ${budget.timeoutMinutes} min. Exceeding either kills the run and the workspace slows down for everyone using it. Choose the cheapest commands that get a server listening on $PORT.`]
      : []),
  ];
  if (prior) {
    parts.push('', 'A PREVIOUS attempt did NOT bring up a server on $PORT. Revise it. Previous:',
      `  setupCommand: ${JSON.stringify(prior.setupCommand)}`,
      `  startCommands: ${JSON.stringify(prior.startCommands)}`);
    if (isMemoryBudgetFailure(prior.logs)) {
      // Without this the natural reading of "it didn't come up" is "try
      // something else", and a coder will happily swap one heavy command for
      // another heavy command until the rounds run out.
      parts.push(
        'That attempt was KILLED for exceeding the memory budget: it was too big, not wrong. Return a STRICTLY CHEAPER setupCommand — drop build steps, install only — rather than a different heavy one.',
      );
    }
    parts.push('Boot logs (tail):', prior.logs.slice(-2000));
  }
  return parts.join('\n');
}

/**
 * The budget this workspace will actually hold the setup command to, read from
 * the same source as the enforcement: {@link computeSetupMemoryLimitBytes} is
 * what `defaultRunSetup`'s scope is built from, and {@link SETUP_TIMEOUT_MS} is
 * the timeout it applies. Null memory (a box too small to confine) simply omits
 * the budget line rather than quoting a figure nothing enforces.
 */
export function currentSetupBudget(memTotalBytes: number = os.totalmem()): SetupBudget | undefined {
  const limit = computeSetupMemoryLimitBytes(memTotalBytes, Number(process.env.RUNHQ_PREVIEW_SETUP_MEMORY_MB));
  if (limit === null) return undefined;
  return { memoryLabel: formatBytes(limit), timeoutMinutes: Math.round(SETUP_TIMEOUT_MS / 60_000) };
}

export async function proposePreviewCommands(
  deps: { run?: typeof runHeadlessCoder },
  input: {
    cwd: string;
    kind: CoderKind;
    prior?: { setupCommand: string | null; startCommands: PreviewStartCommandSuggestion[]; logs: string };
    timeoutMs?: number;
    /** Defaults to this workspace's real budget; injectable for tests. */
    budget?: SetupBudget;
  },
): Promise<{ setupCommand: string | null; startCommands: PreviewStartCommandSuggestion[] }> {
  const run = deps.run ?? runHeadlessCoder;
  const budget = input.budget ?? currentSetupBudget();
  const raw = await run({ kind: input.kind, callSource: 'preview_setup', prompt: buildPrompt(input.prior, budget), schema: SETUP_SCHEMA, cwd: input.cwd, tools: 'readonly', timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS });
  const setupRaw = typeof raw.setupCommand === 'string' ? raw.setupCommand.trim() : '';
  const setupCommand = setupRaw || null;
  const startCommands: PreviewStartCommandSuggestion[] = Array.isArray(raw.startCommands)
    ? (raw.startCommands as unknown[])
        .map((c) => c as { name?: unknown; command?: unknown })
        .filter((c) => typeof c.command === 'string' && (c.command as string).trim())
        .map((c) => ({ name: (typeof c.name === 'string' && c.name.trim()) ? (c.name as string).trim() : 'start', command: (c.command as string).trim() }))
    : [];
  return { setupCommand, startCommands };
}
