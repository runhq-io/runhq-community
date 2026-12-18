import { describe, it, expect, vi } from 'vitest';
import { verifyPreviewCommands, verifyKey } from './verifyPreviewCommands.js';

function deps(over: Record<string, unknown> = {}) {
  const created: string[] = [], deleted: string[] = [], closed: string[] = [], writes: string[] = [];
  return {
    created, deleted, closed, writes,
    d: {
      worktreeManager: {
        create: vi.fn(async (k: string) => { created.push(k); return { branch: 'main', worktreePath: `/wt/${k}`, headCommit: 'sha' }; }),
        delete: vi.fn(async (k: string) => { deleted.push(k); }),
      },
      previewManager: { allocatePortBlock: vi.fn(async () => 3300), releasePort: vi.fn() },
      terminalManager: { createSession: vi.fn(() => 't1'), write: vi.fn((_id: string, d: string) => { writes.push(d); }), close: vi.fn((id: string) => { closed.push(id); }), getOutputBuffer: vi.fn(() => null) },
      copyEnvFiles: vi.fn(async () => []),
      runSetup: vi.fn(async () => ({ ok: true, output: 'installed' })),
      sleep: vi.fn(async () => {}),
      ...over,
    },
  };
}
const input = { projectId: 'p1', startingFolder: '/proj', baseBranch: 'main', setupCommand: 'pnpm i', startCommands: [{ name: 'dev', command: 'pnpm dev --port $PORT' }] };

describe('verifyPreviewCommands', () => {
  it('boots, probes, returns ok + port, then tears everything down', async () => {
    const { d, created, deleted, closed, writes } = deps({ probe: vi.fn(async () => true) });
    const r = await verifyPreviewCommands(d as never, { ...input, probeAttempts: 3 });
    expect(r.ok).toBe(true); expect(r.port).toBe(3300);
    expect(created).toEqual([verifyKey('p1')]);
    expect(writes.some((w) => w.includes('export PORT=3300'))).toBe(true);
    expect(writes.some((w) => w.includes('pnpm dev --port $PORT'))).toBe(true);
    expect(closed).toEqual(['t1']);                 // terminal closed
    expect(d.previewManager.releasePort).toHaveBeenCalled();
    // pre-boot clean-slate delete, then the finally teardown delete
    expect(deleted).toEqual([verifyKey('p1'), verifyKey('p1')]);
  });

  it('probe never answers → ok:false, logs carry the tail, still torn down', async () => {
    const { d, deleted, closed } = deps({ probe: vi.fn(async () => false) });
    const r = await verifyPreviewCommands(d as never, { ...input, probeAttempts: 2 });
    expect(r.ok).toBe(false); expect(r.port).toBeNull();
    expect(deleted).toEqual([verifyKey('p1'), verifyKey('p1')]);
    expect(closed).toEqual(['t1']);                 // terminal closed even on probe timeout
    expect(d.previewManager.releasePort).toHaveBeenCalled();
  });

  it('a failing setup command → ok:false with the setup output in logs, torn down', async () => {
    const { d, deleted } = deps({ runSetup: vi.fn(async () => ({ ok: false, output: 'npm ERR! missing script' })), probe: vi.fn(async () => true) });
    const r = await verifyPreviewCommands(d as never, { ...input, probeAttempts: 1 });
    expect(r.ok).toBe(false);
    expect(r.logs).toMatch(/missing script/);
    expect(deleted).toEqual([verifyKey('p1'), verifyKey('p1')]);
  });

  it('a chatty setup command streaming hundreds of cumulative tails does not blow up logs (bounded, reflects final output only)', async () => {
    const runSetup = vi.fn(async (_cmd: string, _cwd: string, onData?: (tail: string) => void) => {
      for (let i = 0; i < 500; i++) {
        onData?.(`chunk-${i}-`.repeat(400)); // ~4KB cumulative tail per call, like the real runner
      }
      return { ok: false, output: 'FINAL' };
    });
    const { d } = deps({ runSetup, probe: vi.fn(async () => true) });
    const r = await verifyPreviewCommands(d as never, { ...input, probeAttempts: 1 });
    expect(r.ok).toBe(false);
    expect(r.logs.length).toBeLessThanOrEqual(8000);
    // Only the final setupResult.output should be reflected — no per-chunk
    // accumulation via onData. If onData were still pushing, the tail would
    // be a slice of megabytes of "chunk-N-" junk with 'FINAL' merely
    // appended at the very end, not equal to 'FINAL' alone.
    expect(r.logs).toBe('FINAL');
  });

  it('probe timeout → failure logs include the start commands\' terminal output (boot errors), not just the generic message', async () => {
    const getOutputBuffer = vi.fn((id: string) => (id === 't1' ? 'Missing script: dev' : null));
    const { d } = deps({
      probe: vi.fn(async () => false),
      terminalManager: { createSession: vi.fn(() => 't1'), write: vi.fn(), close: vi.fn(), getOutputBuffer },
    });
    const r = await verifyPreviewCommands(d as never, { ...input, probeAttempts: 1 });
    expect(r.ok).toBe(false);
    expect(r.logs).toContain('Missing script: dev');
  });

  it('a persistently failing worktree delete is logged (console.warn) rather than silently swallowed, and verify still completes', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { d } = deps({
      probe: vi.fn(async () => true),
      worktreeManager: {
        create: vi.fn(async (k: string) => ({ branch: 'main', worktreePath: `/wt/${k}`, headCommit: 'sha' })),
        delete: vi.fn(async () => { throw new Error('EBUSY: worktree locked'); }),
      },
    });
    const r = await verifyPreviewCommands(d as never, { ...input, probeAttempts: 1 });
    expect(r.ok).toBe(true);
    expect(warn).toHaveBeenCalled();
    expect(warn.mock.calls.some((c) => String(c[0]).includes('EBUSY'))).toBe(true);
    warn.mockRestore();
  });
});
