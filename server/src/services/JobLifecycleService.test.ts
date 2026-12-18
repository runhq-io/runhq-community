/**
 * Tests for JobLifecycleService.
 *
 * Uses a real JobService against in-memory SQLite so the close-race test
 * exercises real atomic state transitions (not mocked semantics).
 *
 * Other dependencies (ChannelService, ChannelTeardownService, etc.) are
 * stubbed so we can assert post-state on shared in-memory bookkeeping
 * without spinning up real PTYs or browsers.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { JobService } from './JobService.js';
import { JobLifecycleService } from './JobLifecycleService.js';
import type { ChannelTeardownReport } from './ChannelTeardownService.js';

const SERVER_ID = 'ws_test_lifecycle_svc';

function makeJob(svc: JobService, overrides?: { channelId?: string }) {
  const job = svc.create({
    agentId: 'ae_test',
    projectId: 'project_test',
    name: 'Test Job',
  }, SERVER_ID);
  if (overrides?.channelId !== undefined) {
    svc.setChannelId(job.id, overrides.channelId);
  }
  return svc.get(job.id)!;
}

function makeStubs() {
  const teardownCalls: string[] = [];
  const channels = new Map<string, { id: string; agentConfig: { runtime: string } }>();
  const releasedPorts = new Set<string>();
  const untrackedJobs = new Set<string>();
  const deletedScrollbacks = new Set<string>();
  const events: Array<[string, unknown, string?]> = [];
  const deletedChannels = new Set<string>();

  return {
    state: { teardownCalls, channels, releasedPorts, untrackedJobs, deletedScrollbacks, events, deletedChannels },

    channelService: {
      get: vi.fn((id: string) => channels.get(id) ?? null),
      delete: vi.fn((id: string) => {
        channels.delete(id);
        deletedChannels.add(id);
        return true;
      }),
    } as any,

    channelTeardown: {
      teardown: vi.fn(async (channelId: string): Promise<ChannelTeardownReport> => {
        teardownCalls.push(channelId);
        return { channelId, steps: [], failures: 0, durationMs: 1 };
      }),
    } as any,

    jobActivityMonitor: {
      untrack: vi.fn((jobId: string) => { untrackedJobs.add(jobId); }),
      listTrackedJobIds: vi.fn(() => []),
    } as any,

    previewManager: {
      releasePort: vi.fn((jobId: string) => { releasedPorts.add(jobId); }),
    } as any,

    terminalManager: {
      deleteJobScrollback: vi.fn((jobId: string) => { deletedScrollbacks.add(jobId); }),
    } as any,

    eventBus: {
      emit: vi.fn((name: string, payload: unknown, action?: string) => {
        events.push([name, payload, action]);
      }),
    } as any,
  };
}

function makeChannel(stubs: ReturnType<typeof makeStubs>, channelId: string, runtime: 'peonbot' | 'openclaw' = 'peonbot') {
  const channel = { id: channelId, agentConfig: { runtime } };
  stubs.state.channels.set(channelId, channel);
  return channel;
}

describe('JobLifecycleService', () => {
  let jobSvc: JobService;
  let stubs: ReturnType<typeof makeStubs>;
  let svc: JobLifecycleService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    jobSvc = new JobService(getDb());
    stubs = makeStubs();
    svc = new JobLifecycleService({
      jobService: jobSvc,
      channelService: stubs.channelService,
      channelTeardown: stubs.channelTeardown,
      jobActivityMonitor: stubs.jobActivityMonitor,
      previewManager: stubs.previewManager,
      terminalManager: stubs.terminalManager,
      eventBus: stubs.eventBus,
    });
  });

  afterEach(() => {
    closeDb();
  });

  // ============================================================
  // close
  // ============================================================
  describe('close', () => {
    it('returns null when job does not exist', async () => {
      const result = await svc.close('job_nonexistent');
      expect(result).toBeNull();
    });

    it('transitions job to completed and runs teardown', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');

      const result = await svc.close(job.id);

      expect(result).not.toBeNull();
      expect(result!.won).toBe(true);
      if (result && result.won === true) {
        expect(result.job.status).toBe('completed');
      }
      // Channel teardown ran with the job's channelId
      expect(stubs.state.teardownCalls).toEqual(['ch_x']);
    });

    // A person ending the session and the agent finishing its round both land on
    // `completed`; only the first is a person saying "stop". The automatic GitHub
    // follow-ups read `endedAt` to tell them apart, so it must be stamped HERE and
    // nowhere else.
    it('records that a person ended the session (endedAt), unlike an agent completing its round', async () => {
      const ended = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      jobSvc.updateStatus(ended.id, 'working');
      await svc.close(ended.id);
      expect(jobSvc.get(ended.id)!.endedAt).toEqual(expect.any(Number));

      const finished = makeJob(jobSvc);
      jobSvc.updateStatus(finished.id, 'working');
      jobSvc.updateStatus(finished.id, 'completed');
      expect(jobSvc.get(finished.id)!.endedAt).toBeNull();
    });

    // The common case: the agent said ready-for-review (status `completed`), its
    // coder still sits at its prompt, and the person presses End / Ctrl+Delete.
    // Refusing that as "already completed" left the job in the list with
    // nothing ended and nothing archived.
    it('ends a job whose agent already finished its round', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      jobSvc.updateStatus(job.id, 'working');
      jobSvc.updateStatus(job.id, 'completed');

      const result = await svc.close(job.id);

      expect(result?.won).toBe(true);
      expect(stubs.state.teardownCalls).toEqual(['ch_x']);
      const after = jobSvc.get(job.id)!;
      expect(after.status).toBe('completed');
      expect(after.endedAt).toEqual(expect.any(Number));
      expect(stubs.state.events.find(e => e[0] === 'job:change')?.[2]).toBe('closed');
    });

    it('an ended job worked again is no longer ended; resting does not clear it', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      await svc.close(job.id);
      const endedAt = jobSvc.get(job.id)!.endedAt;

      // The completed → idle cleanup (and any rest → rest write) is not new work.
      jobSvc.updateStatus(job.id, 'idle');
      expect(jobSvc.get(job.id)!.endedAt).toBe(endedAt);

      // A person messaging it / resuming it puts a coder back to work.
      jobSvc.updateStatus(job.id, 'working');
      expect(jobSvc.get(job.id)!.endedAt).toBeNull();
    });

    it('releases preview port', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');

      await svc.close(job.id);

      expect(stubs.state.releasedPorts.has(job.id)).toBe(true);
    });

    it('clears previewPort and previewUrl in DB after teardown', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      // Simulate a preview allocation in the DB before teardown.
      jobSvc.setPreview(job.id, 'http://localhost:3000', 3000);
      expect(jobSvc.get(job.id)!.previewPort).toBe(3000);
      expect(jobSvc.get(job.id)!.previewUrl).toBe('http://localhost:3000');

      await svc.close(job.id);

      // DB row must be cleared so the port→projectId resolver never surfaces
      // a stale allocation for a closed job.
      expect(jobSvc.get(job.id)!.previewPort).toBeNull();
      expect(jobSvc.get(job.id)!.previewUrl).toBeNull();
    });

    it('untracks the job from JobActivityMonitor', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');

      await svc.close(job.id);

      expect(stubs.state.untrackedJobs.has(job.id)).toBe(true);
    });

    it('deletes scrollback files', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');

      await svc.close(job.id);

      expect(stubs.state.deletedScrollbacks.has(job.id)).toBe(true);
    });

    it("emits job:change action='closed'", async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');

      await svc.close(job.id);

      const emit = stubs.state.events.find(e => e[0] === 'job:change');
      expect(emit).toBeDefined();
      expect(emit![2]).toBe('closed');
    });

    it('returns won:false when called twice (race)', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');

      // Two callers race. SQLite serializes the UPDATE so exactly one wins.
      const [r1, r2] = await Promise.all([svc.close(job.id), svc.close(job.id)]);

      const wins = [r1, r2].filter(r => r && r.won === true);
      const losses = [r1, r2].filter(r => r && r.won === false);
      expect(wins.length).toBe(1);
      expect(losses.length).toBe(1);
    });

    it('still completes (not stuck in closing) when channel teardown fails', async () => {
      stubs.channelTeardown.teardown = vi.fn(async (channelId: string) => ({
        channelId, steps: [], failures: 2, durationMs: 0,
      }));
      svc = new JobLifecycleService({
        jobService: jobSvc,
        channelService: stubs.channelService,
        channelTeardown: stubs.channelTeardown,
        jobActivityMonitor: stubs.jobActivityMonitor,
        previewManager: stubs.previewManager,
        terminalManager: stubs.terminalManager,
        eventBus: stubs.eventBus,
      });

      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');

      const result = await svc.close(job.id);

      expect(result!.won).toBe(true);
      if (result && result.won === true) {
        expect(result.job.status).toBe('completed');
        expect(result.report.totalFailures).toBe(2);
      }
    });

    it('handles missing channelId without throwing', async () => {
      const job = makeJob(jobSvc); // no channelId set

      const result = await svc.close(job.id);

      expect(result!.won).toBe(true);
      expect(stubs.state.teardownCalls).toEqual([]); // no channel to tear down
    });

    it('emits job:teardown_failed when teardown has failures', async () => {
      stubs.channelTeardown.teardown = vi.fn(async (channelId: string) => ({
        channelId, steps: [], failures: 1, durationMs: 0,
      }));
      svc = new JobLifecycleService({
        jobService: jobSvc,
        channelService: stubs.channelService,
        channelTeardown: stubs.channelTeardown,
        jobActivityMonitor: stubs.jobActivityMonitor,
        previewManager: stubs.previewManager,
        terminalManager: stubs.terminalManager,
        eventBus: stubs.eventBus,
      });

      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');

      await svc.close(job.id);

      const failedEmit = stubs.state.events.find(e => e[0] === 'job:teardown_failed');
      expect(failedEmit).toBeDefined();
    });
  });

  // ============================================================
  // delete
  // ============================================================
  describe('delete', () => {
    it('returns null when job does not exist', async () => {
      const result = await svc.delete('job_nonexistent');
      expect(result).toBeNull();
    });

    it('runs teardown and removes job + channel from DB', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');

      const result = await svc.delete(job.id);

      expect(result).not.toBeNull();
      expect(jobSvc.get(job.id)).toBeNull();
      expect(stubs.state.deletedChannels.has('ch_x')).toBe(true);
      expect(stubs.state.teardownCalls).toEqual(['ch_x']);
    });

    it("emits channel:change deleted, then job:change deleted", async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');

      await svc.delete(job.id);

      const channelEmit = stubs.state.events.find(e => e[0] === 'channel:change');
      const jobEmit = stubs.state.events.find(e => e[0] === 'job:change' && e[2] === 'deleted');
      expect(channelEmit).toBeDefined();
      expect(channelEmit![2]).toBe('deleted');
      expect(jobEmit).toBeDefined();
    });

    it('does not auto-delete the worktree', async () => {
      // The lifecycle service has no worktreeManager dep on purpose.
      // This test asserts that contract: deleting a job does not call any
      // worktree-deletion path. Since we don't pass a worktree manager,
      // this is structurally enforced — but we still create a job with
      // a worktree path to make the intent explicit in the test.
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      jobSvc.setGitBranch(job.id, 'feature-x', '/tmp/wt');
      makeChannel(stubs, 'ch_x');

      const result = await svc.delete(job.id);

      expect(result).not.toBeNull();
      // No worktree manager wired — deletion can't happen accidentally.
      // (Defensive: confirm the report has only the expected steps.)
      expect(result!.won).toBe(true);
      if (result?.won) expect(result.report.jobSteps.map(s => s.name)).not.toContain('worktree.cleanup');
    });

    it('survives a missing channel record (channel already deleted)', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_orphan' });
      // Don't add to stubs.state.channels — simulates a job whose backing
      // channel was deleted out from under it.

      const result = await svc.delete(job.id);

      expect(result).not.toBeNull();
      expect(jobSvc.get(job.id)).toBeNull();
    });
  });

  // ============================================================
  // delete — one at a time, and the optional worktree cleanup
  // ============================================================
  // Delete has no status transition to claim, so two clients deleting the same
  // job used to BOTH run teardown — and, with cleanup asked for, both remove
  // the worktree. The loser's git removal failed and it reported the tree as
  // "kept" when it was gone.
  describe('delete with cleanupWorktree', () => {
    function withCleanup(cleanup: unknown, channelTeardown = stubs.channelTeardown) {
      return new JobLifecycleService({
        jobService: jobSvc,
        channelService: stubs.channelService,
        channelTeardown,
        worktreeCleanup: cleanup as any,
      });
    }

    it('lets only one of two concurrent deletes run teardown', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      let release!: () => void;
      const removeIfSafe = vi.fn(() => new Promise((r) => { release = () => r({ deleted: true, reason: 'merged', branch: 'b' }); }));
      svc = withCleanup({ removeIfSafe });

      const first = svc.delete(job.id, { cleanupWorktree: true });
      const second = await svc.delete(job.id, { cleanupWorktree: true });
      expect(second).toEqual({ won: false });

      await vi.waitFor(() => expect(removeIfSafe).toHaveBeenCalledTimes(1));
      release();
      const won = await first;
      expect(won!.won).toBe(true);
      if (won?.won) expect(won.report.worktree).toEqual({ deleted: true, reason: 'merged', branch: 'b' });
      expect(stubs.state.teardownCalls).toEqual(['ch_x']);
      expect(jobSvc.get(job.id)).toBeNull();
    });

    it('releases the claim when teardown throws, so the job can be deleted again', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      const teardown = vi.fn()
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValue({ channelId: 'ch_x', steps: [], failures: 0, durationMs: 1 });
      svc = withCleanup({ removeIfSafe: vi.fn() }, { teardown } as any);

      await expect(svc.delete(job.id)).rejects.toThrow('boom');
      expect(jobSvc.get(job.id)).not.toBeNull();

      const retry = await svc.delete(job.id);
      expect(retry!.won).toBe(true);
      expect(jobSvc.get(job.id)).toBeNull();
    });

    it('still deletes the job when the worktree cannot be removed', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      svc = withCleanup({ removeIfSafe: async () => { throw new Error('worktree is locked'); } });

      const result = await svc.delete(job.id, { cleanupWorktree: true });

      expect(result!.won).toBe(true);
      if (result?.won) {
        expect(result.report.totalFailures).toBe(1);
        expect(result.report.jobSteps.find((s) => s.name === 'worktree.cleanup')).toMatchObject({ ok: false });
        expect(result.report.worktree).toBeNull();
      }
      expect(jobSvc.get(job.id)).toBeNull();
    });

    it('vetoes the cleanup when the session teardown reported failures', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      jobSvc.setGitBranch(job.id, 'ticket-abc', '/wt/ticket-abc');
      makeChannel(stubs, 'ch_x');
      const removeIfSafe = vi.fn();
      svc = withCleanup({ removeIfSafe }, {
        teardown: async (channelId: string) => ({
          channelId,
          steps: [{ name: 'terminals.close', ok: false, durationMs: 1, error: 'SIGTERM ignored' }],
          failures: 1,
          durationMs: 1,
        }),
      } as any);

      const result = await svc.delete(job.id, { cleanupWorktree: true });

      expect(removeIfSafe).not.toHaveBeenCalled();
      if (result?.won) expect(result.report.worktree).toEqual({ deleted: false, reason: 'teardown_failed', branch: 'ticket-abc' });
      expect(jobSvc.get(job.id)).toBeNull();
    });
  });

  // ============================================================
  // reclaimSession
  // ============================================================
  describe('reclaimSession', () => {
    it('returns null when job does not exist', async () => {
      const result = await svc.reclaimSession('job_nonexistent');
      expect(result).toBeNull();
    });

    it('tears down and completes a live (idle) job', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      expect(jobSvc.get(job.id)!.status).toBe('idle');

      const report = await svc.reclaimSession(job.id);

      expect(report).not.toBeNull();
      expect(jobSvc.get(job.id)!.status).toBe('completed');
      expect(stubs.state.teardownCalls).toEqual(['ch_x']);
      const emit = stubs.state.events.find(e => e[0] === 'job:change');
      expect(emit![2]).toBe('closed');
    });

    it('tears down an ALREADY-completed job without changing its status', async () => {
      // Simulates the ready-for-review completion path: job reached 'completed'
      // WITHOUT teardown, so it may still hold live resources.
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      jobSvc.updateStatus(job.id, 'completed'); // completed WITHOUT lifecycle teardown
      expect(jobSvc.get(job.id)!.status).toBe('completed');

      const report = await svc.reclaimSession(job.id);

      expect(report).not.toBeNull();
      // Resources reclaimed even though the job was already completed.
      expect(stubs.state.teardownCalls).toEqual(['ch_x']);
      expect(stubs.state.releasedPorts.has(job.id)).toBe(true);
      expect(stubs.state.untrackedJobs.has(job.id)).toBe(true);
      expect(stubs.state.deletedScrollbacks.has(job.id)).toBe(true);
      // Status unchanged; emitted as an update (not a fresh 'closed').
      expect(jobSvc.get(job.id)!.status).toBe('completed');
      const emit = stubs.state.events.find(e => e[0] === 'job:change');
      expect(emit![2]).toBe('updated');
    });

    it('does not delete the job or channel DB rows', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');

      await svc.reclaimSession(job.id);

      expect(jobSvc.get(job.id)).not.toBeNull();
      expect(stubs.state.deletedChannels.has('ch_x')).toBe(false);
    });
  });

  // ============================================================
  // finishCloseFromCrash
  // ============================================================
  describe('finishCloseFromCrash', () => {
    it('completes a job stuck in closing', () => {
      const job = makeJob(jobSvc);
      jobSvc.startClose(job.id);
      expect(jobSvc.get(job.id)!.status).toBe('closing');

      const recovered = svc.finishCloseFromCrash(job.id);

      expect(recovered!.status).toBe('completed');
      expect(recovered!.statusSummary).toBe('Recovered from interrupted close');
    });

    it('is a no-op for already-completed jobs', () => {
      const job = makeJob(jobSvc);
      jobSvc.close(job.id);

      const result = svc.finishCloseFromCrash(job.id);
      expect(result!.status).toBe('completed');
    });
  });

  // ============================================================
  // close — optional worktree cleanup
  // ============================================================
  // Ending a session NEVER removes the worktree on its own (the checkout is the
  // user's work and outlives the session). It is removed only when the caller
  // explicitly asks AND JobWorktreeCleanup's own guard agrees, so the opt-in
  // can never be the thing that loses work.
  describe('close with cleanupWorktree', () => {
    it('does not touch the worktree unless asked', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      const removeIfSafe = vi.fn();
      svc = new JobLifecycleService({
        jobService: jobSvc,
        channelService: stubs.channelService,
        channelTeardown: stubs.channelTeardown,
        worktreeCleanup: { removeIfSafe } as any,
      });

      const result = await svc.close(job.id);

      expect(removeIfSafe).not.toHaveBeenCalled();
      expect(result!.won).toBe(true);
      if (result?.won) expect(result.report.worktree).toBeNull();
    });

    it('runs the guarded cleanup and reports what it did', async () => {
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      const removeIfSafe = vi.fn(async () => ({ deleted: true, reason: 'merged', branch: 'ticket-abc' }));
      svc = new JobLifecycleService({
        jobService: jobSvc,
        channelService: stubs.channelService,
        channelTeardown: stubs.channelTeardown,
        worktreeCleanup: { removeIfSafe } as any,
      });

      const result = await svc.close(job.id, { cleanupWorktree: true });

      expect(removeIfSafe).toHaveBeenCalledTimes(1);
      if (result?.won) {
        expect(result.report.worktree).toEqual({ deleted: true, reason: 'merged', branch: 'ticket-abc' });
        expect(result.report.totalFailures).toBe(0);
      }
    });

    it('reports the guard declining without calling it a failure', async () => {
      // "Kept because the branch is unmerged" is the guard working, not an error.
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      svc = new JobLifecycleService({
        jobService: jobSvc,
        channelService: stubs.channelService,
        channelTeardown: stubs.channelTeardown,
        worktreeCleanup: { removeIfSafe: async () => ({ deleted: false, reason: 'unmerged', branch: 'ticket-abc' }) } as any,
      });

      const result = await svc.close(job.id, { cleanupWorktree: true });

      if (result?.won) {
        expect(result.report.worktree).toEqual({ deleted: false, reason: 'unmerged', branch: 'ticket-abc' });
        expect(result.report.totalFailures).toBe(0);
      }
    });

    it('still ends the session when the worktree cannot be removed', async () => {
      // A locked worktree must not strand the job in `closing` — the session
      // ending is the thing the user asked for; the cleanup was a bonus.
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      svc = new JobLifecycleService({
        jobService: jobSvc,
        channelService: stubs.channelService,
        channelTeardown: stubs.channelTeardown,
        worktreeCleanup: { removeIfSafe: async () => { throw new Error('worktree is locked'); } } as any,
      });

      const result = await svc.close(job.id, { cleanupWorktree: true });

      expect(result!.won).toBe(true);
      if (result?.won) {
        expect(result.job.status).toBe('completed');
        expect(result.report.totalFailures).toBe(1);
        expect(result.report.jobSteps.find((s) => s.name === 'worktree.cleanup')).toMatchObject({ ok: false });
        expect(result.report.worktree).toBeNull();
      }
    });

    it('vetoes the cleanup when the session teardown itself reported failures', async () => {
      // A terminal that would not die, an agent that failed to stop: something
      // may still be writing into the tree. Removing it now would race that
      // process. The guard is never even consulted.
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      const removeIfSafe = vi.fn(async () => ({ deleted: true, reason: 'merged', branch: 'ticket-abc' }));
      svc = new JobLifecycleService({
        jobService: jobSvc,
        channelService: stubs.channelService,
        channelTeardown: {
          teardown: async (channelId: string) => ({
            channelId,
            steps: [{ name: 'terminals.close', ok: false, durationMs: 1, error: 'SIGTERM ignored' }],
            failures: 1,
            durationMs: 1,
          }),
        } as any,
        worktreeCleanup: { removeIfSafe } as any,
      });

      const result = await svc.close(job.id, { cleanupWorktree: true });

      expect(removeIfSafe).not.toHaveBeenCalled();
      if (result?.won) {
        expect(result.report.worktree).toEqual({ deleted: false, reason: 'teardown_failed', branch: null });
      }
    });

    it('cleans up before the job row is gone, so the branch is still resolvable', async () => {
      // `delete` erases the job row; the cleanup reads `gitBranch`/`gitWorktreePath`
      // off it, so ordering here is a correctness constraint, not a preference.
      const job = makeJob(jobSvc, { channelId: 'ch_x' });
      makeChannel(stubs, 'ch_x');
      const seen: Array<string | null> = [];
      svc = new JobLifecycleService({
        jobService: jobSvc,
        channelService: stubs.channelService,
        channelTeardown: stubs.channelTeardown,
        worktreeCleanup: {
          removeIfSafe: async () => {
            seen.push(jobSvc.get(job.id)?.id ?? null);
            return { deleted: true, reason: 'merged', branch: 'ticket-abc' };
          },
        } as any,
      });

      await svc.delete(job.id, { cleanupWorktree: true });

      expect(seen).toEqual([job.id]);
      expect(jobSvc.get(job.id)).toBeNull();
    });
  });

});
