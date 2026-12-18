// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest';
import { renderHook, waitFor, cleanup } from '@testing-library/react';
import { useWorkflowCanvasState } from './useWorkflowCanvasState';
import { useWorkflowStateStore } from '../stores/useWorkflowStateStore';
import { useWorkflowStore } from '../stores/workflowStore';

beforeAll(() => {
  // @ts-ignore
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  // Stub the WS API surface the hook touches — we are NOT testing the live
  // event path here, only the REST-bootstrap branch.
  (window as any).server = {
    jobs: {
      subscribeWorkflowState: vi.fn(),
      unsubscribeWorkflowState: vi.fn(),
      onWorkflowStateEvent: vi.fn(() => () => {}),
      onWorkflowStateReplayDone: vi.fn(() => () => {}),
      onWorkflowStateLagged: vi.fn(() => () => {}),
    },
    connection: {
      buildUrl: (p: string) => p,
      getHeaders: () => ({}),
    },
  };
});

afterEach(() => {
  cleanup();
  delete (window as any).server;
  useWorkflowStateStore.setState({ byChannel: new Map(), lastSeen: new Map() });
  useWorkflowStore.setState({ runs: new Map(), steps: new Map() });
});

describe('useWorkflowCanvasState — REST bootstrap from latest run', () => {
  it('seeds node state from the latest failed run when the channel store is empty', async () => {
    useWorkflowStore.setState({
      runs: new Map(),
      steps: new Map(),
      fetchRuns: vi.fn(async (jobId: string) => {
        useWorkflowStore.setState((s) => {
          const m = new Map(s.runs);
          m.set('wrun_old', { id: 'wrun_old', jobId, status: 'completed', startedAt: 100 } as any);
          m.set('wrun_latest', { id: 'wrun_latest', jobId, status: 'failed', startedAt: 200 } as any);
          return { runs: m };
        });
      }),
      fetchSteps: vi.fn(async (runId: string) => {
        if (runId !== 'wrun_latest') return;
        useWorkflowStore.setState((s) => {
          const m = new Map(s.steps);
          m.set(runId, [
            { id: 's1', runId, nodeId: 'trigger_default', nodeType: 'trigger', status: 'completed', startedAt: 200 },
            { id: 's2', runId, nodeId: 'agent_default',   nodeType: 'agent',   status: 'failed',    startedAt: 201, error: 'boom' },
          ] as any);
          return { steps: m };
        });
      }),
    } as any);

    renderHook(() => useWorkflowCanvasState('chan_1', 'job_1'));

    await waitFor(() => {
      const inner = useWorkflowStateStore.getState().byChannel.get('chan_1');
      expect(inner?.get('agent_default')).toBe('error');
      expect(inner?.get('trigger_default')).toBe('success');
    });
  });

  it('does not bootstrap when the channel store already has live state', async () => {
    const fetchRuns = vi.fn(async () => {});
    useWorkflowStore.setState({ runs: new Map(), steps: new Map(), fetchRuns, fetchSteps: vi.fn() } as any);

    // Pre-seed the runtime state store as if live events had already
    // populated it — bootstrap must not run and clobber.
    useWorkflowStateStore.getState().setNodeState('chan_1', 'agent_default', 'running');

    renderHook(() => useWorkflowCanvasState('chan_1', 'job_1'));

    // Wait a tick for any async effect; nothing should have called fetchRuns.
    await new Promise((r) => setTimeout(r, 30));
    expect(fetchRuns).not.toHaveBeenCalled();
    expect(useWorkflowStateStore.getState().byChannel.get('chan_1')?.get('agent_default')).toBe('running');
  });

  it('is a no-op when jobId is not provided (preserves legacy callers)', async () => {
    const fetchRuns = vi.fn(async () => {});
    useWorkflowStore.setState({ runs: new Map(), steps: new Map(), fetchRuns, fetchSteps: vi.fn() } as any);

    renderHook(() => useWorkflowCanvasState('chan_1'));

    await new Promise((r) => setTimeout(r, 30));
    expect(fetchRuns).not.toHaveBeenCalled();
  });
});
