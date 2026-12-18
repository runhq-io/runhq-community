// @vitest-environment jsdom
// The job pane keeps WorkflowChannelView mounted for every job it opens —
// it owns the Run/Resume gate the tool tab bar and the Run shortcut read —
// but the graph itself is hidden unless asked for. The canvas (the xyflow
// editor, the run drawer) must not be built for a graph nobody has opened,
// while the gate is still published from the stored workflow.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act, screen } from '@testing-library/react';
import React from 'react';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import { WorkflowChannelView } from './WorkflowChannelView';
import { useWorkflowStore } from '@/stores/workflowStore';
import { useWorkflowRunControlStore } from '@/stores/workflowRunControlStore';
import { useJobStore } from '@runhq/ui';

beforeAll(() => {
  // @ts-ignore
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;
});

afterEach(() => {
  cleanup();
  useWorkflowStore.setState({ jobWorkflows: new Map(), runs: new Map(), coderDispositions: new Map() } as any);
  useWorkflowRunControlStore.setState({ gates: new Map(), requestedTrigger: new Map() });
  useJobStore.setState({ jobs: new Map() } as any);
});

/** Live canvas state the stored definition cannot know: a local edit in flight. */
let editorReports: { triggerNodeId?: string; disabledReason?: string } = {};
vi.mock('./WorkflowEditor', () => ({
  WorkflowEditor: React.forwardRef(({ onRunGateChange }: any, _ref: any) => {
    React.useEffect(() => { onRunGateChange?.(editorReports); }, [onRunGateChange]);
    return <div data-testid="editor" />;
  }),
}));
vi.mock('./RunDrawer', () => ({ RunDrawer: () => <div data-testid="rundrawer" /> }));
vi.mock('./NodePaletteModal', () => ({ NodePaletteModal: () => null }));
vi.mock('./CanvasRuntimeContext', () => ({
  CanvasRuntimeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
const canvasState = vi.fn();
vi.mock('../../hooks/useWorkflowCanvasState', () => ({ useWorkflowCanvasState: (...args: unknown[]) => canvasState(...args) }));

const JOB = 'job_lazy';

const runnable: WorkflowDefinition = {
  nodes: [
    { id: 'cron_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'cron', schedule: '0 9 * * *' } } as any,
    { id: 'start_1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'a', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo' } },
  ],
  edges: [{ id: 'e1', source: 'start_1', target: 'a' }, { id: 'e2', source: 'cron_1', target: 'a' }],
};

function seed(definition: WorkflowDefinition, overrides: Record<string, unknown> = {}) {
  useWorkflowStore.setState({
    jobWorkflows: new Map([[JOB, { jobId: JOB, agentId: 'ae_1', definition } as any]]),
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

describe('WorkflowChannelView — a graph never shown builds no canvas', () => {
  it('mounts no editor, drawer or canvas subscription while hidden', async () => {
    seed(runnable);
    canvasState.mockClear();
    render(<WorkflowChannelView jobId={JOB} shown={false} />);
    await act(async () => {});
    expect(screen.queryByTestId('editor')).toBeNull();
    expect(screen.queryByTestId('rundrawer')).toBeNull();
    expect(canvasState).not.toHaveBeenCalled();
  });

  it('publishes the Run gate from the stored workflow — the job-started trigger first', async () => {
    seed(runnable);
    render(<WorkflowChannelView jobId={JOB} shown={false} />);
    await act(async () => {});
    expect(gate()).toEqual({ triggerNodeId: 'start_1', disabledReason: undefined, busy: false, resumes: undefined, error: undefined });
  });

  it('runs from outside the canvas with the graph never opened', async () => {
    seed(runnable);
    render(<WorkflowChannelView jobId={JOB} shown={false} />);
    await act(async () => {});
    await act(async () => { useWorkflowRunControlStore.getState().requestRun(JOB); });
    expect(useWorkflowStore.getState().runJobWorkflow).toHaveBeenCalledWith(JOB, 'start_1');
  });

  it('disables Run for a stored graph that does not validate, saying why', async () => {
    seed({
      nodes: [
        { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'e', type: 'end', position: { x: 0, y: 0 }, data: {} },
        { id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } },
      ],
      edges: [{ id: 'e0', source: 't', target: 'e' }, { id: 'e1', source: 'e', target: 'a' }],
    });
    render(<WorkflowChannelView jobId={JOB} shown={false} />);
    await act(async () => {});
    expect(gate()?.triggerNodeId).toBe('t');
    expect(gate()?.disabledReason).toMatch(/^Can't run: end node e must have zero outgoing edges/);
  });

  it('offers no Run for a stored graph without a trigger', async () => {
    seed({ nodes: [{ id: 'a', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo' } }], edges: [] });
    render(<WorkflowChannelView jobId={JOB} shown={false} />);
    await act(async () => {});
    expect(gate()?.triggerNodeId).toBeUndefined();
  });

  it('builds the canvas when first shown, keeps it once hidden again, and then follows the editor', async () => {
    seed(runnable);
    editorReports = { triggerNodeId: 'start_1', disabledReason: 'Saving changes…' };
    const { rerender } = render(<WorkflowChannelView jobId={JOB} shown={false} />);
    await act(async () => {});
    expect(screen.queryByTestId('editor')).toBeNull();

    rerender(<WorkflowChannelView jobId={JOB} shown />);
    await act(async () => {});
    expect(screen.getByTestId('editor')).toBeTruthy();
    // The live canvas knows what the stored copy cannot (a save in flight).
    expect(gate()?.disabledReason).toBe('Saving changes…');

    rerender(<WorkflowChannelView jobId={JOB} shown={false} />);
    await act(async () => {});
    expect(screen.getByTestId('editor')).toBeTruthy();
    expect(gate()?.disabledReason).toBe('Saving changes…');
    editorReports = {};
  });
});
