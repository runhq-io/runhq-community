/**
 * The workflow canvas's replay (`workflow:subscribe` with `lastSeenSeq`): the client names the runs to replay, and the
 * server replayed any run id it was given onto whatever channel the client was allowed to subscribe to. Now only runs
 * stored under the subscribed channel, of a job the viewer may read, are replayed. A browser job is the team's to read:
 * its runs replay on its own channel to any member; never to a caller who may not read it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { closeDb, getDb } from '../../db/index.js';
import { workflowRuns } from '../../db/schema.js';
import { WorkflowEventBus } from '../../workflow/eventBus.js';
import { WorkflowRunEventsStore } from '../../workflow/runEventsStore.js';
import { WorkflowStateChannel } from '../../ws/workflowStateChannel.js';
import { privacyHarness, type PrivacyHarness } from './privacyHttpHarness.js';
import type { ServerMessage, WorkflowEvent } from '@runhq/server-protocol';

describe('a browser job’s workflow runs on the canvas replay', () => {
  let t: PrivacyHarness;
  let store: WorkflowRunEventsStore;
  const sent = new Map<string, ServerMessage[]>();
  const users: Record<string, { userId: string; isOwner: boolean }> = {
    alice: { userId: 'alice', isOwner: true }, dave: { userId: 'dave', isOwner: false }, charlie: { userId: 'charlie', isOwner: false },
  };

  const seedRun = (runId: string, jobId: string, channelId: string, secret: string) => {
    getDb().insert(workflowRuns).values({ id: runId, jobId, agentId: null, definitionSnapshot: '{}', status: 'running', triggerNodeId: 't', startedAt: Date.now() }).run();
    store.append({ type: 'workflow.run.started', runId, jobId, channelId, triggerNodeId: 't', occurredAt: 1 } as WorkflowEvent);
    store.append({ type: 'workflow.node.output', runId, jobId, channelId, nodeId: 'n1', output: secret, occurredAt: 2 } as unknown as WorkflowEvent);
  };

  beforeEach(async () => {
    t = await privacyHarness();
    sent.clear();
    store = new WorkflowRunEventsStore(getDb());
  });

  afterEach(() => closeDb());

  function channel() {
    // Wired as ws/server.ts wires it: view_channel through RoleService (privacy included), and the run's job through
    // JobPrivacy.
    return new WorkflowStateChannel({
      bus: new WorkflowEventBus(),
      store,
      checkPermission: (clientId, channelId) => t.roleService.hasPermission(t.config.serverId, users[clientId].userId, channelId, 'view_channel', users[clientId].isOwner),
      checkRunAccess: (clientId, jobId) => t.privacy.accessOf(jobId, users[clientId].userId) !== 'none',
      send: (clientId, msg) => { sent.set(clientId, [...(sent.get(clientId) ?? []), msg]); return true; },
    });
  }

  it('replays only runs stored under the subscribed channel, of a job the viewer may read', () => {
    seedRun('run_private', t.job.id, t.job.channelId, 'PRIVATE: cookie=abc');
    seedRun('run_team', t.teamJob.id, t.teamJob.channelId, 'team output');
    const ch = channel();
    for (const who of ['alice', 'dave']) {
      // Their own (team) channel, naming the private run as if it were one of its runs.
      expect(ch.subscribe(who, t.teamJob.channelId, [{ runId: 'run_private', seq: 0 }, { runId: 'run_team', seq: 0 }])).toBe(true);
      const events = (sent.get(who) ?? []).filter((m) => m.type === 'workflow:state:event') as Extract<ServerMessage, { type: 'workflow:state:event' }>[];
      expect(events.map((e) => e.runId)).toEqual(['run_team', 'run_team']);
      expect(JSON.stringify(sent.get(who))).not.toContain('PRIVATE');
    }
    // On its own channel, the team replays it, as its member does.
    for (const who of ['alice', 'dave', 'charlie']) {
      sent.clear();
      expect(ch.subscribe(who, t.job.channelId, [{ runId: 'run_private', seq: 0 }])).toBe(true);
      expect(JSON.stringify(sent.get(who))).toContain('PRIVATE');
    }
  });

  it('lets the job decide a run stored under another channel: the team reads a browser job’s run', () => {
    seedRun('run_private_on_team', t.job.id, t.teamJob.channelId, 'PRIVATE: token=xyz');
    const ch = channel();
    expect(ch.subscribe('dave', t.teamJob.channelId, [{ runId: 'run_private_on_team', seq: 0 }])).toBe(true);
    expect(JSON.stringify(sent.get('dave'))).toContain('PRIVATE');
    expect(t.privacy.accessOf(t.job.id, null)).toBe('none');
  });
});
