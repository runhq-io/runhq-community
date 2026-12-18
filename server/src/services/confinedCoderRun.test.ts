/**
 * A prompt carrying untrusted input answered by the workspace's coder,
 * confined: the run gets a fresh empty directory and the strictest sandbox —
 * nothing of the workspace's data, projects or secrets — no tools, and none of
 * the account's own MCP servers or settings. The directory goes when it ends.
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SandboxUnavailableError } from './SandboxSpawnService.js';
import { HeadlessCoderUnconfinableError } from './headlessCoder.js';
import { ConfinedCoderUnconfinableError, runConfinedCoder, type ConfinedCoderRunDeps } from './confinedCoderRun.js';

function setup(over: { wrapThrows?: boolean } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'confined-data-'));
  const wrapCommand = vi.fn((input: { command: string; commandArgs: string[] }) => {
    if (over.wrapThrows) throw new SandboxUnavailableError('confined-prompt', 'untrusted');
    return { command: 'bwrap', args: ['--', input.command, ...input.commandArgs], wrapped: true };
  });
  const prepareCoderHome = vi.fn();
  let seenRun: Record<string, unknown> | null = null;
  let scratchExisted = false;
  const runCoder = vi.fn(async (run: Record<string, unknown>) => {
    seenRun = run;
    scratchExisted = fs.existsSync(run.cwd as string);
    (run.wrap as (s: { command: string; args: string[]; cwd: string }) => unknown)({ command: 'codex', args: ['exec'], cwd: run.cwd as string });
    return { ok: true };
  });
  // The sandbox and the coder stood in for: what is under test is what this module asks of them.
  const deps = { dataDir, ownerHome: '/home/owner', sandboxSpawnService: { wrapCommand }, prepareCoderHome, runCoder } as unknown as ConfinedCoderRunDeps;
  return { dataDir, deps, wrapCommand, prepareCoderHome, runCoder, run: () => seenRun!, scratchExisted: () => scratchExisted };
}

const RUN = { runId: 'run-1', kind: 'codex' as const, callSource: 'pr_audit' as const, prompt: 'Review this patch.\n\n{}', schema: { type: 'object' }, timeoutMs: 60_000 };

describe('runConfinedCoder', () => {
  it('runs the coder isolated and tool-less in a fresh empty directory, sandboxed strictly to it', async () => {
    const t = setup();
    expect(await runConfinedCoder(RUN, t.deps)).toEqual({ ok: true });
    const run = t.run();
    const scratch = path.join(t.dataDir, 'confined-runs', 'run-1');
    expect(run).toMatchObject({ kind: 'codex', tools: 'none', isolated: true, cwd: scratch, scratchDir: scratch, timeoutMs: 60_000 });
    expect(t.scratchExisted()).toBe(true);
    expect(t.wrapCommand).toHaveBeenCalledWith(expect.objectContaining({
      state: { projectId: 'confined-prompt', enabled: true, trusted: false, strict: true, projectFolder: scratch, allowlist: [], deniedGlobs: [] },
      command: 'codex', cwd: scratch, sessionDir: scratch, coderHomeDir: path.join(t.dataDir, 'coder-homes', 'confined-prompt'),
    }));
    expect(t.prepareCoderHome).toHaveBeenCalledWith(path.join(t.dataDir, 'coder-homes', 'confined-prompt'), '/home/owner', scratch);
  });

  it('passes the model and effort a caller pins (the PR audit pins its review model), and none when it pins none', async () => {
    const t = setup();
    await runConfinedCoder({ ...RUN, model: 'claude-sonnet-4-6', effort: 'high' }, t.deps);
    expect(t.run()).toMatchObject({ model: 'claude-sonnet-4-6', effort: 'high', isolated: true, tools: 'none' });
    const u = setup();
    await runConfinedCoder(RUN, u.deps);
    expect(u.run()).not.toHaveProperty('model');
    expect(u.run()).not.toHaveProperty('effort');
  });

  it('removes its directory however the run ends', async () => {
    const t = setup();
    t.runCoder.mockRejectedValueOnce(new Error('codex exited 1'));
    await expect(runConfinedCoder(RUN, t.deps)).rejects.toThrow('codex exited 1');
    expect(fs.existsSync(path.join(t.dataDir, 'confined-runs', 'run-1'))).toBe(false);
    await runConfinedCoder(RUN, setup().deps);
  });

  it('refuses to run unconfined: a workspace that cannot sandbox says so', async () => {
    const t = setup({ wrapThrows: true });
    await expect(runConfinedCoder(RUN, t.deps)).rejects.toThrow(ConfinedCoderUnconfinableError);
  });

  it('refuses as unconfinable a coder that cannot run without tools (a codex whose shell cannot be turned off)', async () => {
    const t = setup();
    t.runCoder.mockRejectedValueOnce(new HeadlessCoderUnconfinableError("This workspace's Codex has no feature named shell_tool to turn off"));
    await expect(runConfinedCoder(RUN, t.deps)).rejects.toThrow(ConfinedCoderUnconfinableError);
  });

  it('refuses a run id that would leave its directory', async () => {
    const t = setup();
    await expect(runConfinedCoder({ ...RUN, runId: '../../etc' }, t.deps)).rejects.toThrow(/run id/);
    expect(t.runCoder).not.toHaveBeenCalled();
  });
});
