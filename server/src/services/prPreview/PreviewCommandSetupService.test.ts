import { describe, it, expect, vi } from 'vitest';
import { PreviewCommandSetupService, MAX_ROUNDS } from './PreviewCommandSetupService.js';

const base = { projectId: 'p1', startingFolder: '/proj', baseBranch: 'main', kind: 'claude' as const };

describe('PreviewCommandSetupService', () => {
  it('round 1 verify passes → ok with the working commands', async () => {
    const propose = vi.fn(async () => ({ setupCommand: 'pnpm i', startCommands: [{ name: 'dev', command: 'x --port $PORT' }] }));
    const verify = vi.fn(async () => ({ ok: true, port: 3300, logs: '' }));
    const svc = new PreviewCommandSetupService({ propose: propose as never, verify: verify as never });
    const r = await svc.setup(base);
    expect(r).toMatchObject({ ok: true, rounds: 1, setupCommand: 'pnpm i' });
    expect(propose).toHaveBeenCalledTimes(1);
  });

  it('fail then pass → 2 rounds, and the retry proposal receives the prior attempt + logs', async () => {
    const propose = vi.fn()
      .mockResolvedValueOnce({ setupCommand: 'pnpm i', startCommands: [{ name: 'dev', command: 'bad' }] })
      .mockResolvedValueOnce({ setupCommand: 'pnpm i', startCommands: [{ name: 'dev', command: 'good --port $PORT' }] });
    const verify = vi.fn()
      .mockResolvedValueOnce({ ok: false, port: null, logs: 'boom' })
      .mockResolvedValueOnce({ ok: true, port: 3300, logs: '' });
    const svc = new PreviewCommandSetupService({ propose: propose as never, verify: verify as never });
    const stages: string[] = [];
    const r = await svc.setup({ ...base, onProgress: (p) => stages.push(`${p.stage}:${p.round}`) });
    expect(r).toMatchObject({ ok: true, rounds: 2 });
    expect(propose.mock.calls[1][1].prior).toMatchObject({ startCommands: [{ command: 'bad' }], logs: 'boom' });
    expect(stages).toContain('retry:1');
  });

  it('all rounds fail → ok:false with the last attempt + logs', async () => {
    const propose = vi.fn(async () => ({ setupCommand: null, startCommands: [{ name: 'dev', command: 'nope' }] }));
    const verify = vi.fn(async () => ({ ok: false, port: null, logs: 'still broken' }));
    const svc = new PreviewCommandSetupService({ propose: propose as never, verify: verify as never });
    const r = await svc.setup(base);
    expect(r).toMatchObject({ ok: false, rounds: MAX_ROUNDS, logs: 'still broken', startCommands: [{ command: 'nope' }] });
    expect(propose).toHaveBeenCalledTimes(MAX_ROUNDS);
  });

  it('rejects a concurrent run for the same project', async () => {
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const propose = vi.fn(async () => { await gate; return { setupCommand: null, startCommands: [{ name: 'dev', command: 'x --port $PORT' }] }; });
    const verify = vi.fn(async () => ({ ok: true, port: 3300, logs: '' }));
    const svc = new PreviewCommandSetupService({ propose: propose as never, verify: verify as never });
    const p1 = svc.setup(base);
    await expect(svc.setup(base)).rejects.toThrow(/already running/i);
    release(); await p1;
  });
});
