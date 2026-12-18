// @vitest-environment jsdom
// Reproduces React error #310 ("Rendered more hooks than during the previous render")
// triggered when WorkflowChannelView's `wf` prop transitions from undefined
// (loading) to defined (loaded). The bug: useCallback hooks declared after the
// `if (!wf) return ...` early-return change the hook count between renders.
//
// Also covers: definitionStale → fetchJobWorkflow → clearDefinitionStale flow.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import React from 'react';
import { WorkflowChannelView } from './WorkflowChannelView';
import { useWorkflowStore } from '@/stores/workflowStore';
import { useWorkflowStateStore } from '@/stores/useWorkflowStateStore';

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
  // Reset stores between tests
  useWorkflowStore.setState({ jobWorkflows: new Map() } as any);
  useWorkflowStateStore.setState({ definitionStale: false } as any);
});

// Mock WorkflowEditor + RunDrawer — the hooks-rules violation is in
// WorkflowChannelView itself, not the children.
vi.mock('./WorkflowEditor', () => ({
  WorkflowEditor: () => <div data-testid="editor" />,
}));
vi.mock('./RunDrawer', () => ({
  RunDrawer: () => <div data-testid="rundrawer" />,
}));
vi.mock('./NodePaletteModal', () => ({
  NodePaletteModal: () => null,
}));
vi.mock('./CanvasRuntimeContext', () => ({
  CanvasRuntimeProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('../../hooks/useWorkflowCanvasState', () => ({
  useWorkflowCanvasState: () => {},
}));

/** Populate the workflow store with a minimal workflow so wf is defined. */
function seedWorkflow(jobIdSeed: string, fetchFn = vi.fn(async () => {})) {
  useWorkflowStore.setState({
    jobWorkflows: new Map([
      [jobIdSeed, { jobId: jobIdSeed, agentId: 'ae_1', definition: { nodes: [], edges: [] } } as any],
    ]),
    fetchJobWorkflow: fetchFn,
  } as any);
}

describe('WorkflowChannelView — hooks order across loading→loaded transition', () => {
  it('does not throw React error #310 when wf transitions from undefined to defined', async () => {
    // Stub fetchJobWorkflow so the auto-fetch effect is a no-op.
    useWorkflowStore.setState({
      jobWorkflows: new Map(),
      fetchJobWorkflow: vi.fn(async () => {}),
    } as any);

    const errors: any[] = [];
    const errorSpy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args);
    });

    const { rerender } = render(<WorkflowChannelView jobId="job_1" />);

    // Now populate the store so wf becomes defined → second render passes
    // the early-return guard, and the useCallback hooks declared below it
    // try to register, changing the hook count.
    await act(async () => {
      useWorkflowStore.setState((s) => {
        const m = new Map(s.jobWorkflows);
        m.set('job_1', {
          jobId: 'job_1',
          agentId: 'ae_1',
          definition: { nodes: [], edges: [] },
        } as any);
        return { jobWorkflows: m };
      });
    });
    rerender(<WorkflowChannelView jobId="job_1" />);

    // Surface any React-thrown hooks errors as test failure.
    const hookErr = errors.find((args) =>
      String(args[0] || '').includes('Rendered more hooks') ||
      String(args[0] || '').includes('Minified React error #310') ||
      String(args[0] || '').includes('error #310'),
    );
    errorSpy.mockRestore();
    expect(hookErr, `React hook count violation: ${JSON.stringify(hookErr)}`).toBeUndefined();
  });
});

describe('WorkflowChannelView — definitionStale refetch', () => {
  it('calls fetchJobWorkflow and clearDefinitionStale when definitionStale becomes true', async () => {
    const fetchFn = vi.fn(async () => {});
    seedWorkflow('job_2', fetchFn);

    render(<WorkflowChannelView jobId="job_2" />);

    // Baseline: fetchFn was called once by the mount effect for jobId.
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // Simulate a workflow.graph.mutated event setting definitionStale.
    await act(async () => {
      useWorkflowStateStore.setState({ definitionStale: true } as any);
    });

    // The stale-watcher effect should have triggered a refetch.
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // After the promise resolves, the store flag should be cleared.
    // Give the microtask queue a tick to settle.
    await act(async () => {});
    expect(useWorkflowStateStore.getState().definitionStale).toBe(false);
  });
});
