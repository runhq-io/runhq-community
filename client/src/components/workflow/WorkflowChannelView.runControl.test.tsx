// @vitest-environment jsdom
// The Run button also lives outside the canvas, in the job's tool tab bar (next
// to the graph toggle), so a Run press now originates outside WorkflowChannelView.
// These tests pin the contract that makes that work: the mounted graph publishes
// a run gate, and a `requestRun` from anywhere fires the same runJobWorkflow call
// the canvas button does — immediately, with no confirmation step in between.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, screen } from '@testing-library/react';
import React from 'react';
import { WorkflowChannelView } from './WorkflowChannelView';
import { useWorkflowStore } from '@/stores/workflowStore';
import { useWorkflowRunControlStore } from '@/stores/workflowRunControlStore';
import { useJobStore } from '@runhq/ui';

beforeAll(() => {
  // @ts-ignore
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
  if (typeof global.ResizeObserver === 'undefined') {
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
});

afterEach(() => {
  cleanup();
  useWorkflowStore.setState({ jobWorkflows: new Map(), runs: new Map(), coderDispositions: new Map() } as any);
  useWorkflowRunControlStore.setState({ gates: new Map(), requestedTrigger: new Map() });
  useJobStore.setState({ jobs: new Map() } as any);
});

// Stand-in for the canvas: reports the trigger the toolbar Run button would
// fire, exactly as the real editor does via its onRunGateChange effect.
vi.mock('./WorkflowEditor', () => ({
  WorkflowEditor: React.forwardRef(({ onRunGateChange }: any, _ref: any) => {
    React.useEffect(() => {
      onRunGateChange?.({ triggerNodeId: 'trigger_1', disabledReason: undefined });
    }, [onRunGateChange]);
    return <div data-testid="editor" />;
  }),
}));
vi.mock('./RunDrawer', () => ({ RunDrawer: () => <div data-testid="rundrawer" /> }));
vi.mock('./NodePaletteModal', () => ({ NodePaletteModal: () => null }));
vi.mock('./CanvasRuntimeContext', () => ({
  CanvasRuntimeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../hooks/useWorkflowCanvasState', () => ({ useWorkflowCanvasState: () => {} }));

const JOB = 'job_run';

function seed(overrides: Record<string, unknown> = {}) {
  useWorkflowStore.setState({
    jobWorkflows: new Map([
      [JOB, { jobId: JOB, agentId: 'ae_1', definition: { nodes: [], edges: [] } } as any],
    ]),
    runs: new Map(),
    coderDispositions: new Map(),
    fetchJobWorkflow: vi.fn(async () => {}),
    fetchRuns: vi.fn(async () => {}),
    fetchCoderDisposition: vi.fn(async () => {}),
    runJobWorkflow: vi.fn(async () => 'run_1'),
    ...overrides,
  } as any);
}

const gate = () => useWorkflowRunControlStore.getState().gates.get(JOB);

describe('WorkflowChannelView — shared run control', () => {
  it('publishes the editor gate while mounted and retracts it on unmount', async () => {
    seed();
    const { unmount } = render(<WorkflowChannelView jobId={JOB} />);
    await act(async () => {});

    expect(gate()).toEqual({ triggerNodeId: 'trigger_1', disabledReason: undefined, busy: false, resumes: undefined, error: undefined });

    unmount();
    expect(gate()).toBeUndefined();
  });

  it('marks the gate busy while a run is already running or queued', async () => {
    seed();
    render(<WorkflowChannelView jobId={JOB} />);
    await act(async () => {});
    expect(gate()?.busy).toBe(false);

    await act(async () => {
      useWorkflowStore.setState({
        runs: new Map([['run_1', { runId: 'run_1', jobId: JOB, status: 'running' } as any]]),
      } as any);
    });

    expect(gate()?.busy).toBe(true);
  });

  it('fires an out-of-canvas requestRun straight into runJobWorkflow, with no confirmation', async () => {
    seed();
    render(<WorkflowChannelView jobId={JOB} />);
    await act(async () => {});

    // What the tab bar's Run button does — it never touches the canvas.
    await act(async () => {
      useWorkflowRunControlStore.getState().requestRun(JOB);
    });

    // A Run press runs. No dialog stands between the click and the run.
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(useWorkflowStore.getState().runJobWorkflow).toHaveBeenCalledWith(JOB, 'trigger_1');
    // The request is consumed once dispatched, so it can't fire a second time.
    expect(useWorkflowRunControlStore.getState().requestedTrigger.has(JOB)).toBe(false);
  });

  it('fires exactly once per Run press, and again on the next one', async () => {
    seed();
    render(<WorkflowChannelView jobId={JOB} />);
    await act(async () => {});

    await act(async () => { useWorkflowRunControlStore.getState().requestRun(JOB); });
    expect(useWorkflowStore.getState().runJobWorkflow).toHaveBeenCalledTimes(1);

    await act(async () => { useWorkflowRunControlStore.getState().requestRun(JOB); });
    expect(useWorkflowStore.getState().runJobWorkflow).toHaveBeenCalledTimes(2);
  });

  // Regression: Resume on a merged job was accepted — the
  // request returned a run id — and the run then failed on its own, after the
  // press had "succeeded". With the graph closed nothing said so: the press
  // looked like it did nothing.
  it('reports a run the press started that then fails, not just a refused request', async () => {
    let n = 0;
    seed({ runJobWorkflow: vi.fn(async () => `run_${++n}`) });
    render(<WorkflowChannelView jobId={JOB} />);
    await act(async () => {});

    await act(async () => { useWorkflowRunControlStore.getState().requestRun(JOB); });
    expect(gate()?.error).toBeUndefined();

    const why = "This job's worktree /home/user/worktrees/ticket-e0000016 no longer exists and could not be restored";
    await act(async () => {
      useWorkflowStore.setState({
        runs: new Map([['run_1', { id: 'run_1', jobId: JOB, status: 'failed', error: { nodeId: 'terminal_1', message: why } } as any]]),
      } as any);
    });

    expect(gate()?.error).toBe(why);
    expect(gate()?.busy).toBe(false);

    // The next press starts over: its own outcome, not the last one's.
    await act(async () => { useWorkflowRunControlStore.getState().requestRun(JOB); });
    expect(gate()?.error).toBeUndefined();
  });

  it('does not report a failure of a run the press did not start', async () => {
    seed();
    render(<WorkflowChannelView jobId={JOB} />);
    await act(async () => {});
    await act(async () => {
      useWorkflowStore.setState({
        runs: new Map([['run_old', { id: 'run_old', jobId: JOB, status: 'failed', error: { nodeId: 'n', message: 'old' } } as any]]),
      } as any);
    });
    expect(gate()?.error).toBeUndefined();
  });

  it('surfaces a failed run without leaving the gate stuck busy', async () => {
    seed({ runJobWorkflow: vi.fn(async () => { throw new Error('boom'); }) });
    render(<WorkflowChannelView jobId={JOB} />);
    await act(async () => {});

    await act(async () => {
      useWorkflowRunControlStore.getState().requestRun(JOB);
    });

    expect(screen.getByRole('alert').textContent).toContain('boom');
    expect(gate()?.busy).toBe(false);
    // Published too: a Run pressed from the tab bar leaves the graph closed,
    // so the canvas banner above may never be on screen.
    expect(gate()?.error).toContain('boom');
  });

  it('clears a previous failure when the next run is requested', async () => {
    const failing = vi.fn(async () => { throw new Error('boom'); });
    seed({ runJobWorkflow: failing });
    render(<WorkflowChannelView jobId={JOB} />);
    await act(async () => {});

    await act(async () => { useWorkflowRunControlStore.getState().requestRun(JOB); });
    expect(gate()?.error).toContain('boom');

    // The next run succeeds — the stale error must not outlive it.
    useWorkflowStore.setState({ runJobWorkflow: vi.fn(async () => 'run_2') } as any);
    await act(async () => { useWorkflowRunControlStore.getState().requestRun(JOB); });
    expect(gate()?.error).toBeUndefined();
  });

  // --- Run vs Resume: the gate carries the server's start-or-resume answer ---

  it('asks what a press would do with the coder on mount and publishes the answer into the gate', async () => {
    seed({
      fetchCoderDisposition: vi.fn(async (jobId: string) => {
        useWorkflowStore.setState({ coderDispositions: new Map([[jobId, { kind: 'claude', resumes: true }]]) } as any);
      }),
    });
    render(<WorkflowChannelView jobId={JOB} />);
    await act(async () => {});

    expect(useWorkflowStore.getState().fetchCoderDisposition).toHaveBeenCalledWith(JOB);
    expect(gate()?.resumes).toBe(true);
  });

  it('asks again when a run finishes and when the job status moves — not while a run is in flight', async () => {
    seed();
    render(<WorkflowChannelView jobId={JOB} />);
    await act(async () => {});
    const asks = useWorkflowStore.getState().fetchCoderDisposition as ReturnType<typeof vi.fn>;
    expect(asks).toHaveBeenCalledTimes(1);

    // A run starts: nothing to ask yet — the coder it launches has written nothing.
    await act(async () => {
      useWorkflowStore.setState({ runs: new Map([['run_1', { id: 'run_1', jobId: JOB, status: 'running' } as any]]) } as any);
    });
    expect(asks).toHaveBeenCalledTimes(1);

    // The run finishes: the coder is up — ask.
    await act(async () => {
      useWorkflowStore.setState({ runs: new Map([['run_1', { id: 'run_1', jobId: JOB, status: 'completed' } as any]]) } as any);
    });
    expect(asks).toHaveBeenCalledTimes(2);

    // The job's status moves (the coder went to work / came back): ask again.
    await act(async () => {
      useJobStore.setState({ jobs: new Map([[JOB, { id: JOB, status: 'running' } as any]]) } as any);
    });
    expect(asks).toHaveBeenCalledTimes(3);
    await act(async () => {
      useJobStore.setState({ jobs: new Map([[JOB, { id: JOB, status: 'idle' } as any]]) } as any);
    });
    expect(asks).toHaveBeenCalledTimes(4);
  });

  it('asks again when the graph itself changes — a coder node may have come or gone', async () => {
    seed();
    render(<WorkflowChannelView jobId={JOB} />);
    await act(async () => {});
    const asks = useWorkflowStore.getState().fetchCoderDisposition as ReturnType<typeof vi.fn>;
    expect(asks).toHaveBeenCalledTimes(1);

    await act(async () => {
      useWorkflowStore.setState({
        jobWorkflows: new Map([[JOB, { jobId: JOB, agentId: 'ae_1', definition: { nodes: [], edges: [] }, updatedAt: 2 } as any]]),
      } as any);
    });
    expect(asks).toHaveBeenCalledTimes(2);
  });
});
