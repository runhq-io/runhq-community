import { describe, it, expect, vi } from 'vitest';
import type { WorkflowEvent, WorkflowDefinition } from '@runhq/server-protocol';
import { translateEvent, ChatLogBroadcaster, isTrivialGraph } from './chatLogBroadcaster.js';

const snap: WorkflowDefinition = {
  nodes: [
    { id: 't1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'cron', schedule: '* * * * *' } },
    { id: 'h1', type: 'http', position: { x: 100, y: 0 }, data: { method: 'GET', url: 'https://x' } },
    { id: 'a1', type: 'terminal', position: { x: 200, y: 0 }, data: { command: 'echo ok' } },
  ],
  edges: [
    { id: 'e1', source: 't1', target: 'h1' },
    { id: 'e2', source: 'h1', target: 'a1' },
  ],
};

function tr(event: WorkflowEvent) {
  return translateEvent(event, snap);
}

describe('translateEvent — translation table', () => {
  it('run.started → templated body with triggerKindLabel key + nodeId metadata', () => {
    const r = tr({
      type: 'workflow.run.started',
      runId: 'wrun_a', jobId: 'j', channelId: 'c',
      triggerNodeId: 't1', occurredAt: 1,
    });
    expect(r).toEqual({
      i18nKey: 'workflow_event.run_started',
      params: { triggerKindLabel: { key: 'workflow_event.trigger_kind.cron' } },
      nodeId: 't1',
    });
  });

  it('node.pending → suppressed', () => {
    expect(tr({ type: 'workflow.node.pending', runId: 'r', nodeId: 'h1', nodeType: 'http', occurredAt: 1 })).toBeNull();
  });

  it('step.input → suppressed', () => {
    expect(tr({ type: 'workflow.step.input', runId: 'r', nodeId: 'h1', inputRedacted: {}, occurredAt: 1 })).toBeNull();
  });

  it('step.started → resolves nodeLabel from snapshot', () => {
    const r = tr({ type: 'workflow.step.started', runId: 'r', nodeId: 'h1', nodeType: 'http', occurredAt: 1 });
    expect(r).toEqual({
      i18nKey: 'workflow_event.step_started',
      params: { nodeLabel: 'http' },
      nodeId: 'h1',
    });
  });

  it('step.started — unknown nodeId falls back to the raw id', () => {
    const r = tr({ type: 'workflow.step.started', runId: 'r', nodeId: 'ghost', nodeType: 'http', occurredAt: 1 });
    expect(r?.params.nodeLabel).toBe('ghost');
  });

  it('step.output → suppressed', () => {
    expect(tr({ type: 'workflow.step.output', runId: 'r', nodeId: 'h1', chunk: 'x', occurredAt: 1 })).toBeNull();
  });

  it('agent.thought → translated (surfaces thinking to chat)', () => {
    expect(tr({
      type: 'workflow.agent.thought',
      runId: 'r', nodeId: 'a1', chunkSeq: 0, thoughtChunk: 'planning the next step', occurredAt: 1,
    })).toEqual({
      i18nKey: 'workflow_event.agent_thought',
      params: { thought: 'planning the next step' },
      nodeId: 'a1',
    });
  });

  it('agent.thought with empty chunk → suppressed (no visual noise for whitespace)', () => {
    expect(tr({
      type: 'workflow.agent.thought',
      runId: 'r', nodeId: 'a1', chunkSeq: 0, thoughtChunk: '   ', occurredAt: 1,
    })).toBeNull();
  });

  it('executor.stderr → translated (surfaces stderr to chat)', () => {
    expect(tr({ type: 'workflow.executor.stderr', runId: 'r', nodeId: 'h1', chunk: 'oops', occurredAt: 1 })).toEqual({
      i18nKey: 'workflow_event.stderr',
      params: { chunk: 'oops' },
      nodeId: 'h1',
    });
  });

  it('step.tool phase=start → posts indented tool name', () => {
    const r = tr({
      type: 'workflow.step.tool',
      runId: 'r', nodeId: 'a1', phase: 'start', toolName: 'web_search', occurredAt: 1,
    });
    expect(r).toEqual({
      i18nKey: 'workflow_event.step_tool',
      params: { toolName: 'web_search' },
      nodeId: 'a1',
    });
  });

  it('step.tool phase=end → suppressed (start already shown)', () => {
    expect(tr({
      type: 'workflow.step.tool',
      runId: 'r', nodeId: 'a1', phase: 'end', toolName: 'web_search', occurredAt: 1,
    })).toBeNull();
  });

  it('step.finished → posts duration', () => {
    const r = tr({
      type: 'workflow.step.finished',
      runId: 'r', nodeId: 'h1', output: null, durationMs: 1234, occurredAt: 1,
    });
    expect(r).toEqual({
      i18nKey: 'workflow_event.step_finished',
      params: { nodeLabel: 'http', durationMs: 1234 },
      nodeId: 'h1',
    });
  });

  it('step.failed → posts error message (truncated to 240 chars)', () => {
    const long = 'x'.repeat(500);
    const r = tr({ type: 'workflow.step.failed', runId: 'r', nodeId: 'h1', error: long, occurredAt: 1 });
    expect(r?.i18nKey).toBe('workflow_event.step_failed');
    expect((r?.params.errorMessage as string).length).toBeLessThanOrEqual(240);
    expect(r?.params.nodeLabel).toBe('http');
  });

  it('node.skipped → suppressed in M3 (verbose-mode only, M5+)', () => {
    expect(tr({
      type: 'workflow.node.skipped',
      runId: 'r', nodeId: 'h1', reason: 'route_not_taken', occurredAt: 1,
    })).toBeNull();
  });

  it('router.decided → suppressed (canvas-only)', () => {
    expect(tr({
      type: 'workflow.router.decided',
      runId: 'r', nodeId: 'a1', chosenEdgeId: 'e2', candidateEdgeIds: ['e2'], occurredAt: 1,
    })).toBeNull();
  });

  it('run.finished success → completion line with totalMs', () => {
    const r = tr({
      type: 'workflow.run.finished',
      runId: 'r', channelId: 'c', status: 'completed', totalMs: 5500, occurredAt: 1,
    });
    expect(r).toEqual({
      i18nKey: 'workflow_event.run_finished_success',
      params: { totalMs: 5500 },
      nodeId: null,
    });
  });

  it('run.finished failed → failure line with errorNodeLabel', () => {
    const r = tr({
      type: 'workflow.run.finished',
      runId: 'r', channelId: 'c', status: 'failed',
      error: { nodeId: 'h1', message: 'boom' },
      totalMs: 5500, occurredAt: 1,
    });
    expect(r).toEqual({
      i18nKey: 'workflow_event.run_finished_failed',
      params: { errorNodeLabel: 'http' },
      nodeId: 'h1',
    });
  });

  it('run.finished cancelled → cancelled line, no node', () => {
    const r = tr({
      type: 'workflow.run.finished',
      runId: 'r', channelId: 'c', status: 'cancelled', totalMs: 0, occurredAt: 1,
    });
    expect(r).toEqual({
      i18nKey: 'workflow_event.run_finished_cancelled',
      params: {},
      nodeId: null,
    });
  });
});

describe('translateEvent — edge.traversed (state-change + reasoning)', () => {
  // t1 (trigger) → h1 (http): exercises both-ends node-label resolution.
  const base = {
    type: 'workflow.edge.traversed' as const,
    runId: 'r', edgeId: 'e1', fromNodeId: 't1', toNodeId: 'h1', occurredAt: 1,
  };

  it('agent route WITH reason → agent line; nodeId is the target node', () => {
    const r = tr({ ...base, routing: { kind: 'agent', reason: 'draft complete, posting it' } });
    expect(r).toEqual({
      i18nKey: 'workflow_event.edge_traversed_agent',
      params: { fromLabel: 'trigger', toLabel: 'http', reason: 'draft complete, posting it' },
      nodeId: 'h1',
    });
  });

  it('agent route WITHOUT reason → bare line (never invent a rationale)', () => {
    const r = tr({ ...base, routing: { kind: 'agent' } });
    expect(r).toEqual({
      i18nKey: 'workflow_event.edge_traversed_bare',
      params: { fromLabel: 'trigger', toLabel: 'http' },
      nodeId: 'h1',
    });
  });

  it('legacy event with no routing metadata → bare line (back-compat)', () => {
    const r = tr({ ...base });
    expect(r?.i18nKey).toBe('workflow_event.edge_traversed_bare');
    expect(r?.nodeId).toBe('h1');
  });

  it('only-path (single outgoing edge) → only-path line', () => {
    const r = tr({ ...base, routing: { kind: 'only-path' } });
    expect(r).toEqual({
      i18nKey: 'workflow_event.edge_traversed_only_path',
      params: { fromLabel: 'trigger', toLabel: 'http' },
      nodeId: 'h1',
    });
  });

  it('condition WITH edge description → quoted-label line (label wins over expr)', () => {
    const r = tr({ ...base, routing: { kind: 'condition', label: 'on success', expression: 'status == 200' } });
    expect(r).toEqual({
      i18nKey: 'workflow_event.edge_traversed_condition_labeled',
      params: { fromLabel: 'trigger', toLabel: 'http', label: 'on success' },
      nodeId: 'h1',
    });
  });

  it('condition WITHOUT description → matched-expression line', () => {
    const r = tr({ ...base, routing: { kind: 'condition', expression: 'status == 200' } });
    expect(r).toEqual({
      i18nKey: 'workflow_event.edge_traversed_condition_expr',
      params: { fromLabel: 'trigger', toLabel: 'http', expression: 'status == 200' },
      nodeId: 'h1',
    });
  });

  it('default fallback → default-path line', () => {
    const r = tr({ ...base, routing: { kind: 'default' } });
    expect(r).toEqual({
      i18nKey: 'workflow_event.edge_traversed_default',
      params: { fromLabel: 'trigger', toLabel: 'http' },
      nodeId: 'h1',
    });
  });

  it('prefers node.data.label over node.type for both ends', () => {
    const labeled: WorkflowDefinition = {
      nodes: [
        { id: 'h1', type: 'http', position: { x: 0, y: 0 }, data: { method: 'GET', url: 'https://x', label: 'Fetch article' } },
        { id: 'a1', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo ok', label: 'Publish' } },
      ],
      edges: [{ id: 'e2', source: 'h1', target: 'a1' }],
    };
    const r = translateEvent(
      { type: 'workflow.edge.traversed', runId: 'r', edgeId: 'e2', fromNodeId: 'h1', toNodeId: 'a1', routing: { kind: 'only-path' }, occurredAt: 1 },
      labeled,
    );
    expect(r?.params).toMatchObject({ fromLabel: 'Fetch article', toLabel: 'Publish' });
  });
});

describe('translateEvent — trivial-graph collapse', () => {
  // trigger → single terminal step: one executable node, no routing story.
  // This is the "launch Claude Code" archetype that spammed the report's chat.
  const trivialSnap: WorkflowDefinition = {
    nodes: [
      { id: 't1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
      { id: 'term1', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'claude ...' } },
    ],
    edges: [{ id: 'e1', source: 't1', target: 'term1' }],
  };
  const trv = (event: WorkflowEvent) => translateEvent(event, trivialSnap);

  it('isTrivialGraph: trigger + 1 executable node → trivial; trigger + 2 → not', () => {
    expect(isTrivialGraph(trivialSnap)).toBe(true);
    expect(isTrivialGraph(snap)).toBe(false); // trigger + http + terminal
    // trigger-only (degenerate) is also trivial.
    expect(isTrivialGraph({ nodes: [trivialSnap.nodes[0]], edges: [] })).toBe(true);
  });

  it('suppresses the structural lifecycle scaffolding (run.started/step.started/step.finished/edge/run.finished-success)', () => {
    expect(trv({ type: 'workflow.run.started', runId: 'r', jobId: 'j', channelId: 'c', triggerNodeId: 't1', occurredAt: 1 })).toBeNull();
    expect(trv({ type: 'workflow.step.started', runId: 'r', nodeId: 'term1', nodeType: 'terminal', occurredAt: 1 })).toBeNull();
    expect(trv({ type: 'workflow.step.finished', runId: 'r', nodeId: 'term1', output: null, durationMs: 34, occurredAt: 1 })).toBeNull();
    expect(trv({ type: 'workflow.edge.traversed', runId: 'r', edgeId: 'e1', fromNodeId: 't1', toNodeId: 'term1', routing: { kind: 'only-path' }, occurredAt: 1 })).toBeNull();
    expect(trv({ type: 'workflow.run.finished', runId: 'r', channelId: 'c', status: 'completed', totalMs: 363, occurredAt: 1 })).toBeNull();
  });

  it('still surfaces failures, stderr, thoughts, and tool calls on a trivial graph', () => {
    // A broken trivial run must NOT be swallowed.
    expect(trv({ type: 'workflow.run.finished', runId: 'r', channelId: 'c', status: 'failed', error: { nodeId: 'term1', message: 'boom' }, totalMs: 5, occurredAt: 1 })?.i18nKey)
      .toBe('workflow_event.run_finished_failed');
    expect(trv({ type: 'workflow.run.finished', runId: 'r', channelId: 'c', status: 'cancelled', totalMs: 0, occurredAt: 1 })?.i18nKey)
      .toBe('workflow_event.run_finished_cancelled');
    expect(trv({ type: 'workflow.step.failed', runId: 'r', nodeId: 'term1', error: 'exit 1', occurredAt: 1 })?.i18nKey)
      .toBe('workflow_event.step_failed');
    expect(trv({ type: 'workflow.executor.stderr', runId: 'r', nodeId: 'term1', chunk: 'err', occurredAt: 1 })?.i18nKey)
      .toBe('workflow_event.stderr');
    expect(trv({ type: 'workflow.agent.thought', runId: 'r', nodeId: 'term1', chunkSeq: 0, thoughtChunk: 'thinking', occurredAt: 1 })?.i18nKey)
      .toBe('workflow_event.agent_thought');
    expect(trv({ type: 'workflow.step.tool', runId: 'r', nodeId: 'term1', phase: 'start', toolName: 'web_search', occurredAt: 1 })?.i18nKey)
      .toBe('workflow_event.step_tool');
  });
});

describe('ChatLogBroadcaster', () => {
  function makeFakes() {
    const inserted: Array<{ channelId: string; role: string; content: string; metadata: Record<string, unknown> }> = [];
    const emitted: Array<{ topic: string; channelId: string; message: unknown }> = [];

    const channelService = {
      addConversationMessage: (channelId: string, role: 'user' | 'assistant' | 'system', content: string, metadata?: Record<string, unknown>) => {
        const seq = inserted.filter(m => m.channelId === channelId).length + 1;
        inserted.push({ channelId, role, content, metadata: metadata ?? {} });
        return {
          id: `m_${seq}`, role, content, metadata: metadata ?? {},
          seq,
          createdAt: new Date().toISOString(),
          senderId: undefined, senderName: undefined,
        };
      },
    };

    const runService = {
      get: (runId: string) => {
        if (runId !== 'wrun_a') return null;
        return {
          id: 'wrun_a', jobId: 'j_a', agentId: 'ae_a',
          definitionSnapshot: snap,
          status: 'running' as const,
          triggerNodeId: 't1',
          triggerInput: {},
          ctx: {}, resources: [], startedAt: 0,
        };
      },
    };

    const jobService = {
      get: (jobId: string) => jobId === 'j_a' ? { id: 'j_a', channelId: 'ch_a' } : undefined,
    };

    const eventBus = {
      emit: (topic: string, channelId: string, message: unknown) => {
        emitted.push({ topic, channelId, message });
      },
    };

    return { channelService, runService, jobService, eventBus, inserted, emitted };
  }

  it('posts a system message for run.started', () => {
    const f = makeFakes();
    const b = new ChatLogBroadcaster({
      channelService: f.channelService as never,
      runService: f.runService as never,
      jobService: f.jobService as never,
      eventBus: f.eventBus as never,
    });
    b.handle({
      type: 'workflow.run.started',
      runId: 'wrun_a', jobId: 'j_a', channelId: 'ch_a',
      triggerNodeId: 't1', occurredAt: 1,
    });
    expect(f.inserted).toHaveLength(1);
    expect(f.inserted[0]).toMatchObject({
      channelId: 'ch_a',
      role: 'system',
      metadata: {
        workflowEvent: { runId: 'wrun_a', nodeId: 't1', type: 'workflow.run.started' },
        i18nKey: 'workflow_event.run_started',
        senderId: 'system:workflow',
        senderName: 'Workflow',
      },
    });
  });

  it('emits agent:message after persisting (live push)', () => {
    const f = makeFakes();
    const b = new ChatLogBroadcaster({
      channelService: f.channelService as never,
      runService: f.runService as never,
      jobService: f.jobService as never,
      eventBus: f.eventBus as never,
    });
    b.handle({
      type: 'workflow.run.started',
      runId: 'wrun_a', jobId: 'j_a', channelId: 'ch_a',
      triggerNodeId: 't1', occurredAt: 1,
    });
    expect(f.emitted).toHaveLength(1);
    expect(f.emitted[0]).toMatchObject({
      topic: 'agent:message',
      channelId: 'ch_a',
      message: { role: 'system' },
    });
  });

  it('suppressed events do not persist or emit', () => {
    const f = makeFakes();
    const b = new ChatLogBroadcaster({
      channelService: f.channelService as never,
      runService: f.runService as never,
      jobService: f.jobService as never,
      eventBus: f.eventBus as never,
    });
    // Canvas/inspector-only events that intentionally do not mirror to chat.
    b.handle({ type: 'workflow.node.pending', runId: 'wrun_a', nodeId: 'h1', nodeType: 'http', occurredAt: 1 });
    b.handle({ type: 'workflow.step.input', runId: 'wrun_a', nodeId: 'h1', inputRedacted: {}, occurredAt: 1 });
    expect(f.inserted).toHaveLength(0);
    expect(f.emitted).toHaveLength(0);
  });

  it('edge.traversed DOES persist + emit a both-ends transition line (state-change visibility)', () => {
    const f = makeFakes();
    const b = new ChatLogBroadcaster({
      channelService: f.channelService as never,
      runService: f.runService as never,
      jobService: f.jobService as never,
      eventBus: f.eventBus as never,
    });
    b.handle({
      type: 'workflow.edge.traversed',
      runId: 'wrun_a', edgeId: 'e1', fromNodeId: 't1', toNodeId: 'h1',
      routing: { kind: 'agent', reason: 'draft complete' }, occurredAt: 1,
    });
    expect(f.inserted).toHaveLength(1);
    expect(f.inserted[0].content).toBe('➜ trigger → http — agent: draft complete');
    expect(f.inserted[0]).toMatchObject({
      role: 'system',
      metadata: {
        i18nKey: 'workflow_event.edge_traversed_agent',
        // nodeId is the target so a click focuses the node we moved to.
        workflowEvent: { runId: 'wrun_a', nodeId: 'h1', type: 'workflow.edge.traversed' },
      },
    });
    expect(f.emitted).toHaveLength(1);
  });

  it('agent.thought and stderr DO persist + emit (transparency for the run)', () => {
    const f = makeFakes();
    const b = new ChatLogBroadcaster({
      channelService: f.channelService as never,
      runService: f.runService as never,
      jobService: f.jobService as never,
      eventBus: f.eventBus as never,
    });
    b.handle({ type: 'workflow.agent.thought', runId: 'wrun_a', nodeId: 'a1', chunkSeq: 0, thoughtChunk: 'planning', occurredAt: 1 });
    b.handle({ type: 'workflow.executor.stderr', runId: 'wrun_a', nodeId: 'h1', chunk: 'oops', occurredAt: 2 });
    expect(f.inserted.length).toBeGreaterThanOrEqual(2);
    expect(f.emitted.length).toBeGreaterThanOrEqual(2);
  });

  it('skips when run is unknown (silent)', () => {
    const f = makeFakes();
    const b = new ChatLogBroadcaster({
      channelService: f.channelService as never,
      runService: f.runService as never,
      jobService: f.jobService as never,
      eventBus: f.eventBus as never,
    });
    b.handle({
      type: 'workflow.run.started',
      runId: 'wrun_does_not_exist', jobId: 'j_a', channelId: 'ch_a',
      triggerNodeId: 't1', occurredAt: 1,
    });
    expect(f.inserted).toHaveLength(0);
  });

  it('skips when job has no channel (headless run)', () => {
    const f = makeFakes();
    f.jobService.get = () => ({ id: 'j_a', channelId: undefined as unknown as string });
    const b = new ChatLogBroadcaster({
      channelService: f.channelService as never,
      runService: f.runService as never,
      jobService: f.jobService as never,
      eventBus: f.eventBus as never,
    });
    b.handle({
      type: 'workflow.run.started',
      runId: 'wrun_a', jobId: 'j_a', channelId: 'ch_a',
      triggerNodeId: 't1', occurredAt: 1,
    });
    expect(f.inserted).toHaveLength(0);
  });

  it('errors in ChannelService do not propagate (logged + swallowed)', () => {
    const f = makeFakes();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    f.channelService.addConversationMessage = () => { throw new Error('disk full'); };
    const b = new ChatLogBroadcaster({
      channelService: f.channelService as never,
      runService: f.runService as never,
      jobService: f.jobService as never,
      eventBus: f.eventBus as never,
    });
    expect(() => b.handle({
      type: 'workflow.run.started',
      runId: 'wrun_a', jobId: 'j_a', channelId: 'ch_a',
      triggerNodeId: 't1', occurredAt: 1,
    })).not.toThrow();
    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });
});
