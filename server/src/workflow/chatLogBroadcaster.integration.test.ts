import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from '../db/index.js';
import { ids } from '@runhq/server-shared';
import { ChannelService } from '../services/ChannelService.js';
import { ServerEventBus } from '../events/ServerEventBus.js';
import { WorkflowEventBus } from './eventBus.js';
import { WorkflowRunService } from './runService.js';
import { ChatLogBroadcaster } from './chatLogBroadcaster.js';
import { agentEntities, jobs, workflowRuns } from '../db/schema.js';
import type { WorkflowEvent, WorkflowDefinition } from '@runhq/server-protocol';

// Non-trivial graph (two executable nodes) so the structural lifecycle
// scaffolding still posts — the trivial-graph collapse (see chatLogBroadcaster
// isTrivialGraph) only suppresses it for single-step trigger→step runs. These
// tests exercise the bus→ChannelService plumbing + ordering of lifecycle
// events, which only matters for graphs that actually have a multi-step story.
const sampleSnap: WorkflowDefinition = {
  nodes: [
    { id: 't1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
    { id: 'h1', type: 'http', position: { x: 100, y: 0 }, data: { method: 'GET', url: 'https://x' } },
    { id: 'h2', type: 'http', position: { x: 200, y: 0 }, data: { method: 'GET', url: 'https://y' } },
  ],
  edges: [
    { id: 'e1', source: 't1', target: 'h1' },
    { id: 'e2', source: 'h1', target: 'h2' },
  ],
};

describe('ChatLogBroadcaster — bus to ChannelService integration', () => {
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('every translatable event lands as a system message with seq + metadata', () => {
    const db = getDb();
    const now = Date.now();
    const channelService = new ChannelService(db);
    const channel = channelService.create({ name: 'agent-x', serverId: 'srv_t', enabledFeatures: ['agent'] });
    const agentId = ids.agentEntity();
    const jobId = ids.job();
    db.insert(agentEntities).values({ id: agentId, serverId: 'srv_t', name: 'A', createdAt: now, updatedAt: now }).run();
    db.insert(jobs).values({ id: jobId, serverId: 'srv_t', projectId: 'p', agentId, channelId: channel.id, createdAt: now, updatedAt: now }).run();

    const runId = ids.workflowRun();
    db.insert(workflowRuns).values({
      id: runId, jobId, agentId,
      definitionSnapshot: JSON.stringify(sampleSnap),
      status: 'running',
      triggerNodeId: 't1',
      startedAt: now,
    }).run();

    const runService = new WorkflowRunService(db);
    const jobService = { get: (id: string) => id === jobId ? { id: jobId, channelId: channel.id } : undefined };
    const eventBus = new ServerEventBus();
    const workflowEventBus = new WorkflowEventBus();
    const broadcaster = new ChatLogBroadcaster({ channelService, runService, jobService, eventBus });
    workflowEventBus.subscribe(e => broadcaster.handle(e));

    const events: WorkflowEvent[] = [
      { type: 'workflow.run.started',    runId, jobId, channelId: channel.id, triggerNodeId: 't1', occurredAt: 1 },
      { type: 'workflow.node.pending',   runId, nodeId: 'h1', nodeType: 'http', occurredAt: 2 },
      { type: 'workflow.step.input',     runId, nodeId: 'h1', inputRedacted: {}, occurredAt: 3 },
      { type: 'workflow.step.started',   runId, nodeId: 'h1', nodeType: 'http', occurredAt: 4 },
      { type: 'workflow.step.output',    runId, nodeId: 'h1', chunk: 'data', occurredAt: 5 },
      { type: 'workflow.step.finished',  runId, nodeId: 'h1', output: null, durationMs: 250, occurredAt: 6 },
      { type: 'workflow.run.finished',   runId, channelId: channel.id, status: 'completed', totalMs: 300, occurredAt: 7 },
    ];
    for (const e of events) workflowEventBus.publish(e);

    const msgs = channelService.getConversationMessages(channel.id);
    // Expected to land: run.started, step.started, step.finished, run.finished (4 messages).
    // Suppressed: node.pending, step.input, step.output (3 events).
    expect(msgs.map(m => m.metadata?.workflowEvent && (m.metadata.workflowEvent as { type: string }).type)).toEqual([
      'workflow.run.started',
      'workflow.step.started',
      'workflow.step.finished',
      'workflow.run.finished',
    ]);
    expect(msgs.every(m => m.role === 'system')).toBe(true);
    expect(msgs.map(m => m.seq)).toEqual([1, 2, 3, 4]);
    expect(msgs[0].metadata).toMatchObject({
      i18nKey: 'workflow_event.run_started',
      senderId: 'system:workflow',
      senderName: 'Workflow',
    });
  });

  it('orders correctly when interleaved with user messages', () => {
    const db = getDb();
    const now = Date.now();
    const channelService = new ChannelService(db);
    const channel = channelService.create({ name: 'agent-y', serverId: 'srv_t', enabledFeatures: ['agent'] });
    const agentId = ids.agentEntity();
    const jobId = ids.job();
    db.insert(agentEntities).values({ id: agentId, serverId: 'srv_t', name: 'A', createdAt: now, updatedAt: now }).run();
    db.insert(jobs).values({ id: jobId, serverId: 'srv_t', projectId: 'p', agentId, channelId: channel.id, createdAt: now, updatedAt: now }).run();
    const runId = ids.workflowRun();
    db.insert(workflowRuns).values({
      id: runId, jobId, agentId,
      definitionSnapshot: JSON.stringify(sampleSnap),
      status: 'running', triggerNodeId: 't1', startedAt: now,
    }).run();
    const runService = new WorkflowRunService(db);
    const jobService = { get: (id: string) => id === jobId ? { id: jobId, channelId: channel.id } : undefined };
    const eventBus = new ServerEventBus();
    const workflowEventBus = new WorkflowEventBus();
    const broadcaster = new ChatLogBroadcaster({ channelService, runService, jobService, eventBus });
    workflowEventBus.subscribe(e => broadcaster.handle(e));

    // Interleave: user message, run.started, user message, step.finished, run.finished
    channelService.addConversationMessage(channel.id, 'user', 'kick it off');
    workflowEventBus.publish({ type: 'workflow.run.started', runId, jobId, channelId: channel.id, triggerNodeId: 't1', occurredAt: 1 });
    channelService.addConversationMessage(channel.id, 'user', 'what is happening');
    workflowEventBus.publish({ type: 'workflow.step.finished', runId, nodeId: 'h1', output: null, durationMs: 80, occurredAt: 2 });
    workflowEventBus.publish({ type: 'workflow.run.finished', runId, channelId: channel.id, status: 'completed', totalMs: 90, occurredAt: 3 });

    const msgs = channelService.getConversationMessages(channel.id);
    expect(msgs.map(m => `${m.role}:${m.seq}`)).toEqual([
      'user:1',
      'system:2',
      'user:3',
      'system:4',
      'system:5',
    ]);
  });

  it('surfaces agent thoughts, tool inputs, and stderr to chat (transparency)', () => {
    const db = getDb();
    const now = Date.now();
    const channelService = new ChannelService(db);
    const channel = channelService.create({ name: 'agent-z', serverId: 'srv_t', enabledFeatures: ['agent'] });
    const agentId = ids.agentEntity();
    const jobId = ids.job();
    db.insert(agentEntities).values({ id: agentId, serverId: 'srv_t', name: 'A', createdAt: now, updatedAt: now }).run();
    db.insert(jobs).values({ id: jobId, serverId: 'srv_t', projectId: 'p', agentId, channelId: channel.id, createdAt: now, updatedAt: now }).run();

    const agenticSnap: WorkflowDefinition = {
      nodes: [
        { id: 't1', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } },
        { id: 'term', type: 'terminal', position: { x: 100, y: 0 }, data: { command: '', instructions: 'do the thing' } },
      ],
      edges: [{ id: 'e1', source: 't1', target: 'term' }],
    };

    const runId = ids.workflowRun();
    db.insert(workflowRuns).values({
      id: runId, jobId, agentId,
      definitionSnapshot: JSON.stringify(agenticSnap),
      status: 'running', triggerNodeId: 't1', startedAt: now,
    }).run();

    const runService = new WorkflowRunService(db);
    const jobService = { get: (id: string) => id === jobId ? { id: jobId, channelId: channel.id } : undefined };
    const eventBus = new ServerEventBus();
    const workflowEventBus = new WorkflowEventBus();
    const broadcaster = new ChatLogBroadcaster({ channelService, runService, jobService, eventBus });
    workflowEventBus.subscribe(e => broadcaster.handle(e));

    // Simulate the full event stream an agentic terminal run produces.
    const events: WorkflowEvent[] = [
      { type: 'workflow.run.started',     runId, jobId, channelId: channel.id, triggerNodeId: 't1', occurredAt: 1 },
      { type: 'workflow.step.started',    runId, nodeId: 'term', nodeType: 'terminal', occurredAt: 2 },
      { type: 'workflow.agent.thought',   runId, nodeId: 'term', chunkSeq: 0, thoughtChunk: 'I should list the files first.', occurredAt: 3 },
      { type: 'workflow.step.tool',       runId, nodeId: 'term', phase: 'start', toolName: 'terminal_run', payload: { command: 'ls -la' }, occurredAt: 4 },
      { type: 'workflow.step.tool',       runId, nodeId: 'term', phase: 'end',   toolName: 'terminal_run', payload: 'file1\nfile2', occurredAt: 5 },
      { type: 'workflow.executor.stderr', runId, nodeId: 'term', chunk: 'permission denied', occurredAt: 6 },
      { type: 'workflow.agent.thought',   runId, nodeId: 'term', chunkSeq: 1, thoughtChunk: 'Working as expected.', occurredAt: 7 },
      { type: 'workflow.step.finished',   runId, nodeId: 'term', output: null, durationMs: 100, occurredAt: 8 },
      { type: 'workflow.run.finished',    runId, channelId: channel.id, status: 'completed', totalMs: 120, occurredAt: 9 },
    ];
    for (const e of events) workflowEventBus.publish(e);

    const msgs = channelService.getConversationMessages(channel.id);
    const types = msgs.map(m => (m.metadata?.workflowEvent as { type: string } | undefined)?.type);

    // This is the trivial-graph (trigger → single terminal step) archetype, so
    // the structural lifecycle scaffolding (run.started, step.started,
    // step.finished, run.finished-success) is collapsed away — see
    // chatLogBroadcaster isTrivialGraph. What MUST survive is the real signal:
    // agent thoughts, the tool call, and stderr. step.tool phase=end is always
    // suppressed (start already shown).
    expect(types).toEqual([
      'workflow.agent.thought',
      'workflow.step.tool',
      'workflow.executor.stderr',
      'workflow.agent.thought',
    ]);

    // The thought messages should reference the agent_thought i18n key and
    // carry the thought text in params so the chat UI renders it visibly.
    const thoughts = msgs.filter(m => m.metadata?.i18nKey === 'workflow_event.agent_thought');
    expect(thoughts).toHaveLength(2);
    expect((thoughts[0].metadata?.i18nParams as { thought: string }).thought).toBe('I should list the files first.');
    expect((thoughts[1].metadata?.i18nParams as { thought: string }).thought).toBe('Working as expected.');

    // The tool-call message should include the tool input (the actual command).
    const toolCalls = msgs.filter(m =>
      m.metadata?.i18nKey === 'workflow_event.step_tool_with_input' ||
      m.metadata?.i18nKey === 'workflow_event.step_tool'
    );
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].metadata?.i18nKey).toBe('workflow_event.step_tool_with_input');
    const toolParams = toolCalls[0].metadata?.i18nParams as { toolName: string; input: string };
    expect(toolParams.toolName).toBe('terminal_run');
    expect(toolParams.input).toContain('ls -la');

    // Stderr should surface as a visible warning.
    const stderr = msgs.filter(m => m.metadata?.i18nKey === 'workflow_event.stderr');
    expect(stderr).toHaveLength(1);
    expect((stderr[0].metadata?.i18nParams as { chunk: string }).chunk).toBe('permission denied');
  });
});
