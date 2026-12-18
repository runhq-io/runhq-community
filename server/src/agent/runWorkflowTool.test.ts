import { describe, it, expect, vi } from 'vitest';
import { handleRunWorkflow } from './runWorkflowTool.js';

describe('handleRunWorkflow', () => {
  it('invokes the injected run closure and returns its runId', async () => {
    const fireRun = vi.fn().mockResolvedValue('run_123');
    expect(await handleRunWorkflow({ reason: 'user said run it' }, { fireRun }))
      .toEqual({ ok: true, runId: 'run_123' });
    expect(fireRun).toHaveBeenCalledOnce();
  });
  it('reports cleanly when the closure cannot fire (no trigger)', async () => {
    expect(await handleRunWorkflow({ reason: 'run' }, { fireRun: async () => null }))
      .toEqual({ ok: false, error: 'workflow could not be started (no trigger node)' });
  });
});
