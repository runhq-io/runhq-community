import { describe, it, expect } from 'vitest';
import { ClaudeCliUpdater, initializeModels, type CommandResult } from './claudeCliUpdater.js';

/**
 * A fake native install: `--version` reports the active version, `install X`
 * switches to X (`latest` → `latestVersion`), unless told to fail.
 */
function fakeCli(opts: { active: string | null; latestVersion: string; installFails?: boolean; failInstallOf?: string }) {
  let active = opts.active;
  const calls: string[][] = [];
  const run = async (_bin: string, args: string[]): Promise<CommandResult> => {
    calls.push(args);
    if (args[0] === '--version') {
      return active ? { ok: true, stdout: `${active} (Claude Code)\n`, stderr: '' } : { ok: false, stdout: '', stderr: 'not found' };
    }
    if (args[0] === 'install') {
      const target = args[1] === 'latest' ? opts.latestVersion : args[1];
      if (opts.installFails || target === opts.failInstallOf) return { ok: false, stdout: '', stderr: 'download failed\nmore' };
      active = target;
      return { ok: true, stdout: 'installed', stderr: '' };
    }
    throw new Error(`unexpected ${args.join(' ')}`);
  };
  return { run, calls, active: () => active };
}

const quiet = () => {};
const FABLE_52 = [{ value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable', description: 'Fable 5.2' }];

describe('ClaudeCliUpdater', () => {
  it('installs the newer CLI and keeps it when it offers models', async () => {
    const cli = fakeCli({ active: '2.1.268', latestVersion: '2.1.322' });
    const updated: unknown[] = [];
    const updater = new ClaudeCliUpdater({
      claudeBin: 'claude', run: cli.run, log: quiet, onUpdated: (v) => updated.push(v),
      probeModels: async () => ({ models: FABLE_52 }),
    });
    expect(await updater.update()).toEqual({ kind: 'updated', from: '2.1.268', to: '2.1.322', models: FABLE_52 });
    expect(cli.active()).toBe('2.1.322');
    expect(updated).toEqual([{ version: '2.1.322', models: FABLE_52 }]);
  });

  it('reinstalls the previous version when the new one fails its check', async () => {
    const cli = fakeCli({ active: '2.1.268', latestVersion: '2.1.322' });
    const updater = new ClaudeCliUpdater({
      claudeBin: 'claude', run: cli.run, log: quiet,
      probeModels: async () => ({ error: 'exited 1 before answering initialize' }),
    });
    expect(await updater.update()).toEqual({ kind: 'rolled-back', from: '2.1.268', to: '2.1.322', reason: 'exited 1 before answering initialize' });
    expect(cli.active()).toBe('2.1.268');
  });

  it('does nothing more when already on the latest', async () => {
    const cli = fakeCli({ active: '2.1.322', latestVersion: '2.1.322' });
    let probed = false;
    const updater = new ClaudeCliUpdater({ claudeBin: 'claude', run: cli.run, log: quiet, probeModels: async () => { probed = true; return { models: [] }; } });
    expect(await updater.update()).toEqual({ kind: 'current', version: '2.1.322' });
    expect(probed).toBe(false);
  });

  it('leaves a missing CLI to the entrypoint', async () => {
    const cli = fakeCli({ active: null, latestVersion: '2.1.322' });
    const updater = new ClaudeCliUpdater({ claudeBin: 'claude', run: cli.run, log: quiet });
    expect(await updater.update()).toEqual({ kind: 'not-installed' });
    expect(cli.calls).toEqual([['--version']]);
  });

  it('reports a failed download and keeps the installed version', async () => {
    const cli = fakeCli({ active: '2.1.268', latestVersion: '2.1.322', installFails: true });
    const updater = new ClaudeCliUpdater({ claudeBin: 'claude', run: cli.run, log: quiet });
    expect(await updater.update()).toEqual({ kind: 'failed', version: '2.1.268', reason: 'install failed: download failed' });
    expect(cli.active()).toBe('2.1.268');
  });

  it('says so when even the rollback fails', async () => {
    const cli = fakeCli({ active: '2.1.268', latestVersion: '2.1.322', failInstallOf: '2.1.268' });
    const updater = new ClaudeCliUpdater({ claudeBin: 'claude', run: cli.run, log: quiet, probeModels: async () => ({ error: 'timeout' }) });
    const outcome = await updater.update();
    expect(outcome.kind).toBe('failed');
    expect(outcome).toMatchObject({ version: '2.1.322' });
  });

  it('runs one pass for concurrent callers', async () => {
    const cli = fakeCli({ active: '2.1.268', latestVersion: '2.1.322' });
    const updater = new ClaudeCliUpdater({ claudeBin: 'claude', run: cli.run, log: quiet, probeModels: async () => ({ models: FABLE_52 }) });
    const [a, b] = await Promise.all([updater.update(), updater.update()]);
    expect(a).toBe(b);
    expect(cli.calls.filter((c) => c[0] === 'install')).toHaveLength(1);
  });
});

describe('initializeModels', () => {
  it('reads the model entries from the probe answer, dropping malformed ones', () => {
    const line = JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: 'runhq-update-probe', response: { models: [
        { value: 'default', resolvedModel: 'claude-opus-5-5', displayName: 'Default', description: 'Opus 5.5' },
        { value: 'fable', resolvedModel: 'claude-fable-5-2', displayName: 'Fable', description: 'Fable 5.2' },
        { value: 'broken' },
      ] } },
    });
    expect(initializeModels(line)?.map((m) => m.resolvedModel)).toEqual(['claude-opus-5-5', 'claude-fable-5-2']);
  });

  it('ignores every other line', () => {
    expect(initializeModels('not json')).toBeNull();
    expect(initializeModels(JSON.stringify({ type: 'system', subtype: 'init' }))).toBeNull();
    expect(initializeModels(JSON.stringify({ type: 'control_response', response: { request_id: 'other' } }))).toBeNull();
  });

  it('treats an answer without models as empty', () => {
    expect(initializeModels(JSON.stringify({ type: 'control_response', response: { request_id: 'runhq-update-probe', response: {} } }))).toEqual([]);
  });
});
