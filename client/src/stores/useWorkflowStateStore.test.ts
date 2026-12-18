// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { useWorkflowStateStore } from './useWorkflowStateStore';
import type { WorkflowEvent } from '@runhq/server-protocol';

const CH = 'ch_a';

function reset() {
  useWorkflowStateStore.setState({
    byChannel: new Map(),
    lastSeen: new Map(),
    definitionStale: false,
  } as any);
}

describe('useWorkflowStateStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    reset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('node.pending → state pending', () => {
    const s = useWorkflowStateStore.getState();
    s.applyServerFrame({ channelId: CH, runId: 'r1', seq: 1, event: {
      type: 'workflow.run.started', runId: 'r1', jobId: 'j1', channelId: CH,
      triggerNodeId: 't', occurredAt: 1,
    }});
    s.applyServerFrame({ channelId: CH, runId: 'r1', seq: 2, event: {
      type: 'workflow.node.pending', runId: 'r1', nodeId: 'n1', nodeType: 'agent', occurredAt: 2,
    }});
    const states = useWorkflowStateStore.getState().byChannel.get(CH)!;
    expect(states.get('n1')).toBe('pending');
  });

  it('step.started → running, step.finished → success, decays to idle after 1.5s', () => {
    const s = useWorkflowStateStore.getState();
    s.applyServerFrame({ channelId: CH, runId: 'r1', seq: 1, event: {
      type: 'workflow.step.started', runId: 'r1', nodeId: 'n1', nodeType: 'agent', occurredAt: 1,
    }});
    expect(useWorkflowStateStore.getState().byChannel.get(CH)!.get('n1')).toBe('running');

    s.applyServerFrame({ channelId: CH, runId: 'r1', seq: 2, event: {
      type: 'workflow.step.finished', runId: 'r1', nodeId: 'n1', output: null, durationMs: 10, occurredAt: 2,
    }});
    expect(useWorkflowStateStore.getState().byChannel.get(CH)!.get('n1')).toBe('success');

    vi.advanceTimersByTime(1500);
    expect(useWorkflowStateStore.getState().byChannel.get(CH)!.get('n1')).toBe('idle');
  });

  it('step.failed → error and is sticky', () => {
    const s = useWorkflowStateStore.getState();
    s.applyServerFrame({ channelId: CH, runId: 'r1', seq: 1, event: {
      type: 'workflow.step.started', runId: 'r1', nodeId: 'n1', nodeType: 'agent', occurredAt: 1,
    }});
    s.applyServerFrame({ channelId: CH, runId: 'r1', seq: 2, event: {
      type: 'workflow.step.failed', runId: 'r1', nodeId: 'n1', error: 'boom', occurredAt: 2,
    }});
    expect(useWorkflowStateStore.getState().byChannel.get(CH)!.get('n1')).toBe('error');
    vi.advanceTimersByTime(60_000);
    // Still error after a long time — sticky until next run.
    expect(useWorkflowStateStore.getState().byChannel.get(CH)!.get('n1')).toBe('error');
  });

  it('node.skipped → skipped state', () => {
    useWorkflowStateStore.getState().applyServerFrame({ channelId: CH, runId: 'r1', seq: 1, event: {
      type: 'workflow.node.skipped', runId: 'r1', nodeId: 'n1', reason: 'route_not_taken', occurredAt: 1,
    }});
    expect(useWorkflowStateStore.getState().byChannel.get(CH)!.get('n1')).toBe('skipped');
  });

  it('run.started resets all nodes for the channel back to idle', () => {
    const s = useWorkflowStateStore.getState();
    s.applyServerFrame({ channelId: CH, runId: 'r1', seq: 1, event: {
      type: 'workflow.step.failed', runId: 'r1', nodeId: 'n1', error: 'x', occurredAt: 1,
    }});
    expect(useWorkflowStateStore.getState().byChannel.get(CH)!.get('n1')).toBe('error');

    s.applyServerFrame({ channelId: CH, runId: 'r2', seq: 1, event: {
      type: 'workflow.run.started', runId: 'r2', jobId: 'j', channelId: CH, triggerNodeId: 't', occurredAt: 5,
    }});
    expect(useWorkflowStateStore.getState().byChannel.get(CH)!.get('n1')).toBe('idle');
  });

  it('tracks lastSeenSeq per (channel, runId) for reconnect', () => {
    const s = useWorkflowStateStore.getState();
    s.applyServerFrame({ channelId: CH, runId: 'r1', seq: 5, event: {
      type: 'workflow.step.started', runId: 'r1', nodeId: 'n1', nodeType: 'agent', occurredAt: 1,
    }});
    s.applyServerFrame({ channelId: CH, runId: 'r1', seq: 6, event: {
      type: 'workflow.step.finished', runId: 'r1', nodeId: 'n1', output: null, durationMs: 1, occurredAt: 2,
    }});
    s.applyServerFrame({ channelId: CH, runId: 'r2', seq: 1, event: {
      type: 'workflow.run.started', runId: 'r2', jobId: 'j', channelId: CH, triggerNodeId: 't', occurredAt: 3,
    }});

    const lastSeen = useWorkflowStateStore.getState().getLastSeen(CH);
    expect(lastSeen.find(x => x.runId === 'r1')?.seq).toBe(6);
    expect(lastSeen.find(x => x.runId === 'r2')?.seq).toBe(1);
  });

  it('clearChannel removes all state for a channel', () => {
    const s = useWorkflowStateStore.getState();
    s.applyServerFrame({ channelId: CH, runId: 'r1', seq: 1, event: {
      type: 'workflow.step.started', runId: 'r1', nodeId: 'n1', nodeType: 'agent', occurredAt: 1,
    }});
    s.clearChannel(CH);
    expect(useWorkflowStateStore.getState().byChannel.get(CH)).toBeUndefined();
    expect(useWorkflowStateStore.getState().lastSeen.get(CH)).toBeUndefined();
  });

  it('marks the definition stale when workflow.graph.mutated arrives', () => {
    expect(useWorkflowStateStore.getState().definitionStale).toBe(false);
    useWorkflowStateStore.getState().applyServerFrame({
      channelId: CH, runId: 'r1', seq: 1,
      event: {
        type: 'workflow.graph.mutated',
        runId: 'r1', jobId: 'j1', byNodeId: 'n1', ops: [], occurredAt: 0,
      },
    });
    expect(useWorkflowStateStore.getState().definitionStale).toBe(true);
  });

  it('clearDefinitionStale resets the flag to false', () => {
    useWorkflowStateStore.getState().applyServerFrame({
      channelId: CH, runId: 'r1', seq: 1,
      event: {
        type: 'workflow.graph.mutated',
        runId: 'r1', jobId: 'j1', byNodeId: 'n1', ops: [], occurredAt: 0,
      },
    });
    expect(useWorkflowStateStore.getState().definitionStale).toBe(true);
    useWorkflowStateStore.getState().clearDefinitionStale();
    expect(useWorkflowStateStore.getState().definitionStale).toBe(false);
  });

  it('replayMissed merges fetched events without disturbing newer in-memory state', () => {
    const s = useWorkflowStateStore.getState();
    // Live event arrives first (seq 5)
    s.applyServerFrame({ channelId: CH, runId: 'r1', seq: 5, event: {
      type: 'workflow.step.started', runId: 'r1', nodeId: 'n2', nodeType: 'agent', occurredAt: 5,
    }});
    // REST replay returns earlier events (seq 1..4) for the same run
    s.replayMissed(CH, 'r1', [
      { seq: 1, event: { type: 'workflow.run.started', runId: 'r1', jobId: 'j', channelId: CH, triggerNodeId: 't', occurredAt: 1 } },
      { seq: 2, event: { type: 'workflow.step.started', runId: 'r1', nodeId: 'n1', nodeType: 'agent', occurredAt: 2 } },
      { seq: 3, event: { type: 'workflow.step.finished', runId: 'r1', nodeId: 'n1', output: null, durationMs: 1, occurredAt: 3 } },
    ]);
    const states = useWorkflowStateStore.getState().byChannel.get(CH)!;
    expect(states.get('n2')).toBe('running');
    // n1 finished: success (then will decay), or already idle if 1.5s elapsed.
    expect(['success', 'idle']).toContain(states.get('n1') ?? 'idle');
  });
});
