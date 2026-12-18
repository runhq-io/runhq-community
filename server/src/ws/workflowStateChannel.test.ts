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

const baseEvent = (runId: string, jobId: string, channelId: string, occurredAt = 1): WorkflowEvent => ({
  type: 'workflow.run.started',
  runId, jobId, channelId,
  triggerNodeId: 't1',
  occurredAt,
});

interface FakeClient {
  id: string;
  channelId: string | null;
  hasViewPermission: boolean;
  sent: ServerMessage[];
  isOpen: boolean;
}

function makeClient(overrides: Partial<FakeClient> = {}): FakeClient {
  return {
    id: overrides.id ?? 'c_' + Math.random().toString(36).slice(2, 8),
    channelId: overrides.channelId ?? 'ch_a',
    hasViewPermission: overrides.hasViewPermission ?? true,
    sent: [],
    isOpen: overrides.isOpen ?? true,
  };
}

function makeChannel(bus: WorkflowEventBus, store: WorkflowRunEventsStore) {
  return new WorkflowStateChannel({
    bus,
    store,
    bufferLimit: 1000,
    replayPageLimit: 500,
    checkPermission: (clientId, channelId) => {
      const c = clients.get(clientId);
      return !!c && c.channelId === channelId && c.hasViewPermission;
    },
    send: (clientId, msg) => {
      const c = clients.get(clientId);
      if (c?.isOpen) c.sent.push(msg);
      return c?.isOpen ?? false;
    },
  });
}

let clients: Map<string, FakeClient>;

describe('WorkflowStateChannel', () => {
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); clients = new Map(); });
  afterEach(() => { closeDb(); });

  it('rejects subscribe without view_channel permission', () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    const channel = makeChannel(bus, store);
    const c = makeClient({ hasViewPermission: false });
    clients.set(c.id, c);

    const ok = channel.subscribe(c.id, c.channelId!, []);
    expect(ok).toBe(false);
    expect(c.sent).toEqual([]);  // no replay messages emitted
  });

  it('replays existing events from the store before going live', async () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    seedRun('wrun_x', 'j_x', 'ch_a');
    store.append(baseEvent('wrun_x', 'j_x', 'ch_a', 100));
    store.append({
      type: 'workflow.step.started',
      runId: 'wrun_x', nodeId: 'n1', nodeType: 'terminal', occurredAt: 110,
    });

    const channel = makeChannel(bus, store);
    const c = makeClient({ channelId: 'ch_a' });
    clients.set(c.id, c);

    // Replay is per-run-id-keyed: client supplies the runIds it wants resumed
    // via lastSeenSeq. seq=0 means "I have seen nothing for this run, replay
    // everything." (Subscribe with [] is the "first-time view" path and does
    // NOT replay — see the integration test in `integration.workflowState.test.ts`.)
    channel.subscribe(c.id, 'ch_a', [{ runId: 'wrun_x', seq: 0 }]);

    const events = c.sent.filter(m => m.type === 'workflow:state:event') as Array<ServerMessage & { type: 'workflow:state:event' }>;
    expect(events.map(e => e.seq)).toEqual([1, 2]);
    expect(events[0].event.type).toBe('workflow.run.started');
    expect(events[1].event.type).toBe('workflow.step.started');
    const done = c.sent.find(m => m.type === 'workflow:state:replay_done');
    expect(done).toBeTruthy();
  });

  it('replay respects per-run lastSeenSeq (skips already-observed events)', async () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    seedRun('wrun_x', 'j_x', 'ch_a');
    for (let i = 0; i < 5; i++) {
      store.append({
        ...baseEvent('wrun_x', 'j_x', 'ch_a', i + 100),
        type: i === 0 ? 'workflow.run.started' : 'workflow.step.started',
        nodeId: i === 0 ? undefined : `n${i}`,
        nodeType: 'terminal',
      } as WorkflowEvent);
    }

    const channel = makeChannel(bus, store);
    const c = makeClient({ channelId: 'ch_a' });
    clients.set(c.id, c);

    // Client says it has already seen up to seq=3 for wrun_x
    channel.subscribe(c.id, 'ch_a', [{ runId: 'wrun_x', seq: 3 }]);

    const events = c.sent.filter(m => m.type === 'workflow:state:event') as Array<ServerMessage & { type: 'workflow:state:event' }>;
    expect(events.map(e => e.seq)).toEqual([4, 5]);
  });

  it('forwards live events for the subscribed channel only', () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    seedRun('wrun_a', 'j_a', 'ch_a');
    seedRun('wrun_b', 'j_b', 'ch_b');

    const channel = makeChannel(bus, store);
    const ca = makeClient({ id: 'ca', channelId: 'ch_a' });
    const cb = makeClient({ id: 'cb', channelId: 'ch_b' });
    clients.set(ca.id, ca);
    clients.set(cb.id, cb);
    channel.subscribe(ca.id, 'ch_a', []);
    channel.subscribe(cb.id, 'ch_b', []);

    // Reset captured messages from the replay phase (none in store)
    ca.sent.length = 0; cb.sent.length = 0;

    // Persist + publish a fresh event on channel ch_a
    const evA = baseEvent('wrun_a', 'j_a', 'ch_a', 200);
    store.append(evA);
    bus.publish(evA);

    expect(ca.sent.filter(m => m.type === 'workflow:state:event')).toHaveLength(1);
    expect(cb.sent.filter(m => m.type === 'workflow:state:event')).toHaveLength(0);
  });

  it('disconnects the subscriber and emits {lagged: true} when WS_BUFFER_LIMIT exceeded', () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    seedRun('wrun_a', 'j_a', 'ch_a');

    const channel = new WorkflowStateChannel({
      bus, store,
      bufferLimit: 3,           // tiny cap so we can exercise the path
      replayPageLimit: 10,
      checkPermission: () => true,
      send: (clientId, msg) => {
        const c = clients.get(clientId);
        if (!c) return false;
        if (!c.isOpen) return false;
        c.sent.push(msg);
        return true;
      },
    });

    // Simulate a slow client by closing the socket so each subsequent
    // `send` returns false; the channel must count failed sends toward
    // the lag budget and disconnect once the cap trips.
    const c = makeClient({ id: 'slow', channelId: 'ch_a' });
    clients.set(c.id, c);
    channel.subscribe(c.id, 'ch_a', []);
    c.isOpen = false;
    c.sent.length = 0;

    for (let i = 0; i < 5; i++) {
      const ev = baseEvent('wrun_a', 'j_a', 'ch_a', 1000 + i);
      store.append(ev);
      bus.publish(ev);
    }

    // The channel should have evicted the lagging subscriber.
    expect(channel.subscriberCount('ch_a')).toBe(0);
    // Re-open the socket and verify nothing further is sent.
    c.isOpen = true;
    bus.publish(baseEvent('wrun_a', 'j_a', 'ch_a', 9999));
    expect(c.sent.filter(m => m.type === 'workflow:state:event')).toHaveLength(0);
  });

  it('unsubscribe removes the subscriber and stops fan-out', () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    seedRun('wrun_a', 'j_a', 'ch_a');

    const channel = makeChannel(bus, store);
    const c = makeClient({ id: 'c1', channelId: 'ch_a' });
    clients.set(c.id, c);
    channel.subscribe(c.id, 'ch_a', []);
    c.sent.length = 0;

    channel.unsubscribe(c.id, 'ch_a');
    expect(channel.subscriberCount('ch_a')).toBe(0);

    const ev = baseEvent('wrun_a', 'j_a', 'ch_a', 5);
    store.append(ev);
    bus.publish(ev);
    expect(c.sent.filter(m => m.type === 'workflow:state:event')).toHaveLength(0);
  });

  it('routes run.finished to the channel even when no prior run.started fired', () => {
    // Reproduces the engine's run-start-validation failure path: the run is
    // finalized before any other event is emitted, so the channelByRun cache
    // is empty. The resolver must fall back to the channelId carried on the
    // finished event itself, otherwise subscribed canvas clients see nothing.
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    seedRun('wrun_v', 'j_v', 'ch_v');

    const channel = makeChannel(bus, store);
    const c = makeClient({ channelId: 'ch_v' });
    clients.set(c.id, c);
    channel.subscribe(c.id, 'ch_v', []);
    c.sent.length = 0; // drop the replay_done from subscribe

    const finished: WorkflowEvent = {
      type: 'workflow.run.finished',
      runId: 'wrun_v', channelId: 'ch_v',
      status: 'failed',
      error: { nodeId: 'engine', message: 'workflow validation failed at run start: inescapable cycle' },
      totalMs: 0, occurredAt: 1,
    };
    store.append(finished);
    bus.publish(finished);

    const delivered = c.sent.filter(m => m.type === 'workflow:state:event') as Array<{
      type: 'workflow:state:event'; channelId: string; runId: string; event: WorkflowEvent;
    }>;
    expect(delivered).toHaveLength(1);
    expect(delivered[0].channelId).toBe('ch_v');
    expect(delivered[0].runId).toBe('wrun_v');
    expect((delivered[0].event as { type: string }).type).toBe('workflow.run.finished');
    expect((delivered[0].event as { status: string }).status).toBe('failed');
  });

  it('disconnect (clear all subscriptions for a client) is safe even with multiple channels', () => {
    const bus = new WorkflowEventBus();
    const store = new WorkflowRunEventsStore(getDb());
    seedRun('wrun_a', 'j_a', 'ch_a');
    seedRun('wrun_b', 'j_b', 'ch_b');

    const channel = makeChannel(bus, store);
    // A single client subscribing to two channels is unusual but legal —
    // the controller must release both.
    const c = makeClient({ id: 'c1' });
    clients.set(c.id, c);
    c.channelId = 'ch_a';
    channel.subscribe(c.id, 'ch_a', []);
    c.channelId = 'ch_b';
    channel.subscribe(c.id, 'ch_b', []);

    channel.disconnect(c.id);
    expect(channel.subscriberCount('ch_a')).toBe(0);
    expect(channel.subscriberCount('ch_b')).toBe(0);
  });
});
