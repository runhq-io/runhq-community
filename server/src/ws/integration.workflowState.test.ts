import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from '../db/index.js';
import { agentEntities, jobs, workflowRuns } from '../db/schema.js';
import { ids } from '@runhq/server-shared';
import { WorkflowEventBus } from '../workflow/eventBus.js';
import { WorkflowRunEventsStore } from '../workflow/runEventsStore.js';
import { WorkflowStateChannel } from './workflowStateChannel.js';
import type { WorkflowEvent, ServerMessage } from '@runhq/server-protocol';

function seedRun(runId: string, jobId: string, channelId: string) {
  const db = getDb();
  const now = Date.now();
  const agentId = ids.agentEntity();
  db.insert(agentEntities).values({ id: agentId, serverId: 'srv_t', name: 'A', createdAt: now, updatedAt: now }).run();
  db.insert(jobs).values({
    id: jobId, serverId: 'srv_t', projectId: 'p', agentId,
    channelId, status: 'idle', sortOrder: 0, createdAt: now, updatedAt: now,
  } as any).run();
  db.insert(workflowRuns).values({
    id: runId, jobId, agentId,
    definitionSnapshot: '{}', status: 'queued', triggerNodeId: 't', startedAt: now,
  }).run();
}

describe('integration: bus → store → channel', () => {
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('end-to-end: published event lands in the WS frame with the assigned seq', () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    // Mirror the production wiring: persist subscriber registers BEFORE the
    // channel's internal subscriber so seq is assigned by the time fan-out runs.
    bus.subscribe(e => { store.append(e); });

    const sent: ServerMessage[] = [];
    const channel = new WorkflowStateChannel({
      bus, store,
      bufferLimit: 100,
      replayPageLimit: 100,
      checkPermission: () => true,
      send: (_id, m) => { sent.push(m); return true; },
    });

    seedRun('wrun_a', 'j_a', 'ch_a');
    channel.subscribe('client1', 'ch_a', []);
    sent.length = 0;

    const ev: WorkflowEvent = {
      type: 'workflow.run.started',
      runId: 'wrun_a', jobId: 'j_a', channelId: 'ch_a',
      triggerNodeId: 't', occurredAt: 100,
    };
    bus.publish(ev);

    const frames = sent.filter(m => m.type === 'workflow:state:event') as Array<ServerMessage & { type: 'workflow:state:event' }>;
    expect(frames).toHaveLength(1);
    expect(frames[0].channelId).toBe('ch_a');
    expect(frames[0].runId).toBe('wrun_a');
    expect(frames[0].seq).toBe(1);
    expect(frames[0].event).toEqual(ev);
  });

  it('a fresh subscribe with no lastSeenSeq does not replay history', () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    bus.subscribe(e => { store.append(e); });

    const sent: ServerMessage[] = [];
    const channel = new WorkflowStateChannel({
      bus, store, bufferLimit: 100, replayPageLimit: 100,
      checkPermission: () => true,
      send: (_id, m) => { sent.push(m); return true; },
    });

    seedRun('wrun_a', 'j_a', 'ch_a');
    bus.publish({ type: 'workflow.run.started', runId: 'wrun_a', jobId: 'j_a', channelId: 'ch_a', triggerNodeId: 't', occurredAt: 1 });

    sent.length = 0;
    channel.subscribe('client_late', 'ch_a', []);
    // No replay frames; only the replay_done.
    expect(sent.filter(m => m.type === 'workflow:state:event')).toHaveLength(0);
    expect(sent.filter(m => m.type === 'workflow:state:replay_done')).toHaveLength(1);
  });
});
