import { describe, it, expect, vi } from 'vitest';
import type { HeadlessCoderRun } from '../headlessCoder.js';
import { proposePreviewCommands, SETUP_SCHEMA } from './proposePreviewCommands.js';
import { memoryBudgetNote } from './previewPipeline.js';

describe('proposePreviewCommands', () => {
  it('calls the read-only coder with the strict schema and normalizes the result', async () => {
    const run = vi.fn(async (_r: HeadlessCoderRun) => ({ setupCommand: 'pnpm i', startCommands: [{ name: 'dev', command: 'pnpm dev --port $PORT' }] }));
    const out = await proposePreviewCommands({ run: run as never }, { cwd: '/proj', kind: 'claude' });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ kind: 'claude', callSource: 'preview_setup', tools: 'readonly', schema: SETUP_SCHEMA, cwd: '/proj' }));
    expect(out).toEqual({ setupCommand: 'pnpm i', startCommands: [{ name: 'dev', command: 'pnpm dev --port $PORT' }] });
  });

  it('drops blank/invalid start commands and coerces a blank setup to null', async () => {
    const run = vi.fn(async (_r: HeadlessCoderRun) => ({ setupCommand: '   ', startCommands: [{ name: 'dev', command: 'x' }, { name: '', command: '   ' }, { command: 'no name' }] }));
    const out = await proposePreviewCommands({ run: run as never }, { cwd: '/p', kind: 'codex' });
    expect(out.setupCommand).toBeNull();
    expect(out.startCommands).toEqual([{ name: 'dev', command: 'x' }, { name: 'start', command: 'no name' }]); // blank dropped, missing name defaulted
  });

  it('on a retry, the prompt carries the prior attempt + logs', async () => {
    const run = vi.fn(async (_r: HeadlessCoderRun) => ({ setupCommand: null, startCommands: [{ name: 'dev', command: 'y --port $PORT' }] }));
    await proposePreviewCommands({ run: run as never }, {
      cwd: '/p', kind: 'claude',
      prior: { setupCommand: 'pnpm i', startCommands: [{ name: 'dev', command: 'bad' }], logs: 'EADDRINUSE / no server' },
    });
    const prompt = (run.mock.calls[0][0] as HeadlessCoderRun).prompt;
    expect(prompt).toMatch(/bad/);            // prior command echoed
    expect(prompt).toMatch(/EADDRINUSE/);     // prior logs echoed
    expect(prompt).toMatch(/\$PORT/);         // still instructs $PORT binding
  });
});

/**
 * The regression: the coder proposed
 *   `npm install && npm install --prefix packages/engine && npm run build:engine
 *    && npm run build:client && npm run build:editor`
 * as SETUP for a live workspace. The old rule — "prefer the existing dev
 * script, do NOT invent build steps the repo does not have" — did not stop it,
 * and could not: every one of those scripts was real, and the repo's own `dev`
 * script genuinely begins `npm run build:editor`. The coder followed the repo
 * faithfully; nothing told it what setup COSTS or what it is FOR.
 */
describe('the proposal prompt keeps setup cheap', () => {
  const capture = () => vi.fn(async (_r: HeadlessCoderRun) => ({ setupCommand: null, startCommands: [] }));
  const promptOf = (run: ReturnType<typeof capture>) => (run.mock.calls[0][0] as HeadlessCoderRun).prompt;

  it('says what setupCommand is FOR — dependencies, not builds', async () => {
    const run = capture();
    await proposePreviewCommands({ run: run as never }, { cwd: '/p', kind: 'claude' });
    const prompt = promptOf(run);

    expect(prompt).toMatch(/install/i);
    expect(prompt).toMatch(/dependenc/i);
  });

  it('rules out production builds by name, and says why they are unnecessary', async () => {
    const run = capture();
    await proposePreviewCommands({ run: run as never }, { cwd: '/p', kind: 'claude' });
    const prompt = promptOf(run);

    // Named, because "do not invent build steps" did not cover REAL ones.
    expect(prompt).toMatch(/production/i);
    expect(prompt).toMatch(/on demand/i);
    // and the chain shape that actually happened
    expect(prompt).toMatch(/chain/i);
  });

  it('states the real budget the run will be held to', async () => {
    const run = capture();
    await proposePreviewCommands({ run: run as never }, {
      cwd: '/p', kind: 'claude',
      budget: { memoryLabel: '6.4 GB', timeoutMinutes: 10 },
    });

    expect(promptOf(run)).toContain('6.4 GB');
    expect(promptOf(run)).toContain('10 min');
  });

  it('tells a coder whose last attempt was KILLED for memory to go strictly cheaper', async () => {
    const run = capture();
    await proposePreviewCommands({ run: run as never }, {
      cwd: '/p', kind: 'claude',
      prior: {
        setupCommand: 'npm i && npm run build',
        startCommands: [{ name: 'web', command: 'next dev -p $PORT' }],
        logs: `installing…${memoryBudgetNote('own', 6.4 * 1024 ** 3)}`,
      },
    });
    const prompt = promptOf(run);

    expect(prompt).toMatch(/too big, not wrong/i);
    expect(prompt).toMatch(/cheaper/i);
  });

  it('does not give that advice when the failure was something else', async () => {
    const run = capture();
    await proposePreviewCommands({ run: run as never }, {
      cwd: '/p', kind: 'claude',
      prior: { setupCommand: 'pnpm i', startCommands: [], logs: 'Missing script: dev' },
    });

    expect(promptOf(run)).not.toMatch(/too big, not wrong/i);
  });
});
