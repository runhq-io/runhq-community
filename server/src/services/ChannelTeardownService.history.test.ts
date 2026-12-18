/**
 * Regression: tearing a channel down must RELEASE runtime state, not ERASE the
 * job's chat history.
 *
 * `ChannelTeardownService` step 6 is documented as "drop in-memory conversation
 * cache", but it called `ToolLoopRunner.clear()`, which additionally DELETEs
 * every persisted message row for the channel. Every job close therefore wiped
 * the agent conversation from the database — most visibly for jobs closed
 * automatically by the auto-close-deployed-jobs reaper, whose owners came back
 * to a finished job with an empty Agent tab ("agent lost").
 *
 * Real DB, real ChannelService/AgentService, real ToolLoopRunner: a stub runner
 * cannot show the delete, because the delete is inside the runner.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ChannelService } from './ChannelService.js';
import { AgentService } from './AgentService.js';
import { ToolLoopRunner } from './ToolLoopRunner.js';
import { ChannelTeardownService } from './ChannelTeardownService.js';
import { JobService } from './JobService.js';
import { JobLifecycleService } from './JobLifecycleService.js';

describe('ChannelTeardownService — persisted conversation', () => {
  let channelService: ChannelService;
  let agentService: AgentService;
  let runner: ToolLoopRunner;
  let channelId: string;

  beforeEach(() => {
    const db = initDb({ path: ':memory:' });
    channelService = new ChannelService(db);
    agentService = new AgentService(getDb(), channelService);
    runner = new ToolLoopRunner({ agentService } as any);

    const channel = channelService.create({
      serverId: 'ws_test',
      name: 'job-channel',
      enabledFeatures: ['agent'],
    } as any);
    channelId = channel.id;

    agentService.addMessage(channelId, 'user', 'add governance sellers.json validation');
    agentService.addMessage(channelId, 'assistant', 'Done — 515 tests green.');
  });

  afterEach(() => {
    closeDb();
  });

  it('keeps the job chat history when the channel is torn down', async () => {
    const teardown = new ChannelTeardownService({ agentRunner: runner });

    await teardown.teardown(channelId, channelService.get(channelId));

    const messages = agentService.getMessages(channelId);
    expect(messages.map((m) => m.content)).toEqual([
      'add governance sellers.json validation',
      'Done — 515 tests green.',
    ]);
  });

  it('still drops the runner in-memory state for the channel', async () => {
    (runner as any).conversations.set(channelId, [{ role: 'user', content: 'x' }]);
    (runner as any).activeJobIds.set(channelId, 'job_1');
    (runner as any).authTokens.set(channelId, 'tok');

    const teardown = new ChannelTeardownService({ agentRunner: runner });
    await teardown.teardown(channelId, channelService.get(channelId));

    expect((runner as any).conversations.has(channelId)).toBe(false);
    expect((runner as any).activeJobIds.has(channelId)).toBe(false);
    expect((runner as any).authTokens.has(channelId)).toBe(false);
    expect(runner.getActiveJobId(channelId)).toBeNull();
  });

  it('clear() still erases the conversation — that is what the reset paths want', () => {
    runner.clear(channelId);
    expect(agentService.getMessages(channelId)).toEqual([]);
  });

  /**
   * End-to-end on the real lifecycle stack: closing a job (what the auto-close
   * reaper does to a long-deployed task) must keep its chat, while deleting one
   * must still purge it — the delete path owns DB cleanup, teardown does not.
   */
  describe('job lifecycle', () => {
    function makeLifecycle() {
      const jobService = new JobService(getDb());
      const lifecycle = new JobLifecycleService({
        jobService,
        channelService,
        channelTeardown: new ChannelTeardownService({ agentRunner: runner }),
      });
      const job = jobService.create({ agentId: 'ae_test', projectId: 'p1', name: 'Test Job' }, 'ws_test');
      jobService.setChannelId(job.id, channelId);
      return { jobService, lifecycle, jobId: job.id };
    }

    it('close keeps the conversation', async () => {
      const { lifecycle, jobId } = makeLifecycle();

      const result = await lifecycle.close(jobId);

      expect(result?.won).toBe(true);
      expect(agentService.getMessages(channelId)).toHaveLength(2);
    });

    it('delete still purges the conversation', async () => {
      const { lifecycle, jobId } = makeLifecycle();

      await lifecycle.delete(jobId);

      expect(agentService.getMessages(channelId)).toEqual([]);
    });
  });
});
