import { describe, it, expect, beforeEach, vi } from 'vitest';
import { useWorkflowStore } from './workflowStore';

beforeEach(() => {
  // Reset zustand state between tests
  useWorkflowStore.setState({
    jobWorkflows: new Map(),
    agentWorkflows: new Map(),
    runs: new Map(),
    steps: new Map(),
  });
});

describe('workflowStore.applyEvent', () => {
  it('run.started seeds a running run + empty steps array', () => {
    useWorkflowStore.getState().applyEvent({
      type: 'workflow.run.started',
      runId: 'r1', jobId: 'j1', channelId: 'ch_1', triggerNodeId: 't', occurredAt: 100,
    });
    const s = useWorkflowStore.getState();
    expect(s.runs.get('r1')?.status).toBe('running');
    expect(s.steps.get('r1')).toEqual([]);
  });

  it('step.started + step.finished updates step status', () => {
    const ws = useWorkflowStore.getState();
    ws.applyEvent({ type: 'workflow.run.started', runId: 'r1', jobId: 'j1', channelId: 'ch_1', triggerNodeId: 't', occurredAt: 0 });
    ws.applyEvent({ type: 'workflow.step.started', runId: 'r1', nodeId: 'n1', nodeType: 'terminal', occurredAt: 1 });
    ws.applyEvent({
      type: 'workflow.step.finished', runId: 'r1', nodeId: 'n1',
      output: { ok: true }, durationMs: 50, occurredAt: 2,
    });
    const steps = useWorkflowStore.getState().steps.get('r1')!;
    expect(steps).toHaveLength(1);
    expect(steps[0].status).toBe('completed');
    expect(steps[0].output).toEqual({ ok: true });
  });

  it('step.failed marks step failed with error message', () => {
    const ws = useWorkflowStore.getState();
    ws.applyEvent({ type: 'workflow.run.started', runId: 'r1', jobId: 'j1', channelId: 'ch_1', triggerNodeId: 't', occurredAt: 0 });
    ws.applyEvent({ type: 'workflow.step.started', runId: 'r1', nodeId: 'n1', nodeType: 'terminal', occurredAt: 1 });
    ws.applyEvent({ type: 'workflow.step.failed', runId: 'r1', nodeId: 'n1', error: 'boom', occurredAt: 2 });
    const step = useWorkflowStore.getState().steps.get('r1')![0];
    expect(step.status).toBe('failed');
    expect(step.error).toBe('boom');
  });

  it('run.finished updates the existing run with terminal status', () => {
    const ws = useWorkflowStore.getState();
    ws.applyEvent({ type: 'workflow.run.started', runId: 'r1', jobId: 'j1', channelId: 'ch_1', triggerNodeId: 't', occurredAt: 0 });
    ws.applyEvent({ type: 'workflow.run.finished', runId: 'r1', channelId: 'ch_1', status: 'completed', totalMs: 100, occurredAt: 100 });
    expect(useWorkflowStore.getState().runs.get('r1')?.status).toBe('completed');
  });

  it('step.output is a no-op for trace state', () => {
    const ws = useWorkflowStore.getState();
    ws.applyEvent({ type: 'workflow.run.started', runId: 'r1', jobId: 'j1', channelId: 'ch_1', triggerNodeId: 't', occurredAt: 0 });
    ws.applyEvent({ type: 'workflow.step.started', runId: 'r1', nodeId: 'n1', nodeType: 'terminal', occurredAt: 1 });
    const before = useWorkflowStore.getState().steps.get('r1');
    ws.applyEvent({ type: 'workflow.step.output', runId: 'r1', nodeId: 'n1', chunk: 'hello', occurredAt: 2 });
    const after = useWorkflowStore.getState().steps.get('r1');
    expect(after).toEqual(before);
  });
});

describe('workflowStore I/O', () => {
  beforeEach(() => {
    (globalThis as any).fetch = vi.fn();
  });

  it('fetchJobWorkflow stores the result', async () => {
    const wf = { id: 'jwf_1', jobId: 'j', agentId: 'a', definition: { nodes: [], edges: [] }, forkedFromVersion: 1, forkedAt: 1, updatedAt: 1 };
    (globalThis as any).fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(wf), { status: 200 }));
    await useWorkflowStore.getState().fetchJobWorkflow('j');
    expect(useWorkflowStore.getState().jobWorkflows.get('j')).toEqual(wf);
  });

  it('applyJobWorkflowUpdated fetches when the cached job workflow is stale', async () => {
    const cached = { id: 'jwf_1', jobId: 'j', agentId: 'a', definition: { nodes: [], edges: [] }, forkedFromVersion: 1, forkedAt: 1, updatedAt: 1 };
    const fresh = { ...cached, definition: { nodes: [{ id: 'n1' }], edges: [] }, updatedAt: 2 };
    useWorkflowStore.getState().setJobWorkflow('j', cached as any);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(fresh), { status: 200 }));
    (globalThis as any).fetch = fetchMock;

    await useWorkflowStore.getState().applyJobWorkflowUpdated('j', 2);

    expect(fetchMock).toHaveBeenCalledWith('/api/jobs/j/workflow', expect.any(Object));
    expect(useWorkflowStore.getState().jobWorkflows.get('j')).toEqual(fresh);
  });

  it('applyJobWorkflowUpdated skips fetch when cached job workflow is current', async () => {
    const cached = { id: 'jwf_1', jobId: 'j', agentId: 'a', definition: { nodes: [], edges: [] }, forkedFromVersion: 1, forkedAt: 1, updatedAt: 3 };
    useWorkflowStore.getState().setJobWorkflow('j', cached as any);
    const fetchMock = vi.fn();
    (globalThis as any).fetch = fetchMock;

    await useWorkflowStore.getState().applyJobWorkflowUpdated('j', 2);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(useWorkflowStore.getState().jobWorkflows.get('j')).toEqual(cached);
  });

  it('applyJobWorkflowUpdated refetches on equal updatedAt because timestamps are not monotonic versions', async () => {
    const cached = { id: 'jwf_1', jobId: 'j', agentId: 'a', definition: { nodes: [], edges: [] }, forkedFromVersion: 1, forkedAt: 1, updatedAt: 2 };
    const fresh = { ...cached, definition: { nodes: [{ id: 'n1' }], edges: [] } };
    useWorkflowStore.getState().setJobWorkflow('j', cached as any);
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(fresh), { status: 200 }));
    (globalThis as any).fetch = fetchMock;

    await useWorkflowStore.getState().applyJobWorkflowUpdated('j', 2);

    expect(fetchMock).toHaveBeenCalledWith('/api/jobs/j/workflow', expect.any(Object));
    expect(useWorkflowStore.getState().jobWorkflows.get('j')).toEqual(fresh);
  });

  /**
   * The Run control's label ("Run" / "Resume") comes from the coder
   * disposition, and the disposition comes from the graph: a coder switch
   * turns a Claude job that would resume into a Codex job that starts. So a
   * graph update re-asks — but only where the answer was ever asked for.
   */
  it('applyJobWorkflowUpdated re-asks the coder disposition it already holds', async () => {
    const cached = { id: 'jwf_1', jobId: 'j', agentId: 'a', definition: { nodes: [], edges: [] }, forkedFromVersion: 1, forkedAt: 1, updatedAt: 1 };
    useWorkflowStore.getState().setJobWorkflow('j', cached as any);
    useWorkflowStore.setState((s) => ({ coderDispositions: new Map(s.coderDispositions).set('j', { kind: 'claude', resumes: true }) }));
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/jobs/j/workflow') return new Response(JSON.stringify({ ...cached, updatedAt: 2 }), { status: 200 });
      if (url === '/api/jobs/j/workflow/coder') return new Response(JSON.stringify({ coder: { kind: 'codex', resumes: false } }), { status: 200 });
      throw new Error(`unexpected ${url}`);
    });
    (globalThis as any).fetch = fetchMock;

    await useWorkflowStore.getState().applyJobWorkflowUpdated('j', 2);

    expect(fetchMock).toHaveBeenCalledWith('/api/jobs/j/workflow/coder', expect.any(Object));
    expect(useWorkflowStore.getState().coderDispositions.get('j')).toEqual({ kind: 'codex', resumes: false });
  });

  it('applyJobWorkflowUpdated does not ask for a disposition nobody holds', async () => {
    useWorkflowStore.setState({ coderDispositions: new Map() });
    const fetchMock = vi.fn(async (_url: string) => new Response(JSON.stringify({ id: 'jwf_2', jobId: 'k', updatedAt: 2 }), { status: 200 }));
    (globalThis as any).fetch = fetchMock;

    await useWorkflowStore.getState().applyJobWorkflowUpdated('k', 2);

    expect(fetchMock.mock.calls.map((c) => c[0])).toEqual(['/api/jobs/k/workflow']);
  });

  it('saveJobWorkflow PUTs and stores result', async () => {
    const wf = { id: 'jwf_1', jobId: 'j', agentId: 'a', definition: { nodes: [], edges: [] }, forkedFromVersion: 1, forkedAt: 1, updatedAt: 2 };
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(wf), { status: 200 }));
    (globalThis as any).fetch = fetchMock;
    await useWorkflowStore.getState().saveJobWorkflow('j', { nodes: [], edges: [] });
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/jobs/j/workflow',
      expect.objectContaining({ method: 'PUT' }),
    );
    expect(useWorkflowStore.getState().jobWorkflows.get('j')).toEqual(wf);
  });

  it('saveJobWorkflow throws on non-OK response', async () => {
    (globalThis as any).fetch = vi.fn().mockResolvedValue(new Response('bad def', { status: 400 }));
    await expect(useWorkflowStore.getState().saveJobWorkflow('j', { nodes: [], edges: [] })).rejects.toThrow();
  });

  it('fetchRuns merges into runs map', async () => {
    const list = [{ id: 'r1', jobId: 'j', agentId: 'a' }, { id: 'r2', jobId: 'j', agentId: 'a' }];
    (globalThis as any).fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(list), { status: 200 }));
    await useWorkflowStore.getState().fetchRuns('j');
    expect(useWorkflowStore.getState().runs.get('r1')).toBeDefined();
    expect(useWorkflowStore.getState().runs.get('r2')).toBeDefined();
  });

  it('fetchCoderDisposition stores what a run would do with the job coder', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ coder: { kind: 'claude', resumes: true } }), { status: 200 }));
    (globalThis as any).fetch = fetchMock;
    await useWorkflowStore.getState().fetchCoderDisposition('j');
    expect(fetchMock).toHaveBeenCalledWith('/api/jobs/j/workflow/coder', expect.any(Object));
    expect(useWorkflowStore.getState().coderDispositions.get('j')).toEqual({ kind: 'claude', resumes: true });
  });

  it('fetchCoderDisposition records a graph with no coder as null, distinct from unanswered', async () => {
    (globalThis as any).fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ coder: null }), { status: 200 }));
    await useWorkflowStore.getState().fetchCoderDisposition('j');
    expect(useWorkflowStore.getState().coderDispositions.has('j')).toBe(true);
    expect(useWorkflowStore.getState().coderDispositions.get('j')).toBeNull();
  });

  it('fetchCoderDisposition keeps the last answer on a failed refresh', async () => {
    useWorkflowStore.setState({ coderDispositions: new Map([['j', { kind: 'claude', resumes: true }]]) });
    (globalThis as any).fetch = vi.fn().mockRejectedValue(new Error('offline'));
    await useWorkflowStore.getState().fetchCoderDisposition('j');
    expect(useWorkflowStore.getState().coderDispositions.get('j')).toEqual({ kind: 'claude', resumes: true });

    (globalThis as any).fetch = vi.fn().mockResolvedValue(new Response('nope', { status: 500 }));
    await useWorkflowStore.getState().fetchCoderDisposition('j');
    expect(useWorkflowStore.getState().coderDispositions.get('j')).toEqual({ kind: 'claude', resumes: true });
  });

  it('runJobWorkflow returns the new runId and refreshes the runs map', async () => {
    const fetchMock = vi.fn()
      // POST /run → { runId }
      .mockResolvedValueOnce(new Response(JSON.stringify({ runId: 'wrun_new' }), { status: 200 }))
      // follow-up GET /runs (fired by the action to surface the run immediately)
      .mockResolvedValueOnce(new Response(JSON.stringify([{ id: 'wrun_new', jobId: 'j', agentId: 'a' }]), { status: 200 }));
    (globalThis as any).fetch = fetchMock;

    const runId = await useWorkflowStore.getState().runJobWorkflow('j', 'trg_1');

    expect(runId).toBe('wrun_new');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0][0]).toContain('/api/jobs/j/workflow/run');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST' });
    // The chosen trigger node id is forwarded in the POST body.
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ triggerNodeId: 'trg_1' });
    expect(useWorkflowStore.getState().runs.get('wrun_new')).toBeDefined();
  });

  it('runJobWorkflow throws on a non-OK response (e.g. no trigger node → 400)', async () => {
    (globalThis as any).fetch = vi.fn().mockResolvedValue(
      new Response('workflow has no trigger node to run', { status: 400 }),
    );
    await expect(useWorkflowStore.getState().runJobWorkflow('j')).rejects.toThrow();
  });
});
