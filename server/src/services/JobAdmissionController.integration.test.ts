/**
 * Integration test: the REAL JobAdmissionController driving the REAL JobService
 * against an in-memory SQLite DB. The controller unit tests mock JobService;
 * this proves the end-to-end seam — a job row actually transitions
 * idle → queued → working, `queued_at` is written/cleared, and boot recovery
 * resets a stuck queued row — through the real updateStatus/CHECK-constraint
 * path (which is where the missing 'queued' CHECK bug hid).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { JobService } from './JobService.js';
import { JobAdmissionController } from './JobAdmissionController.js';
import { JobLifecycleService } from './JobLifecycleService.js';

const SERVER = 'ws_admission_it';

describe('JobAdmissionController + JobService (real DB)', () => {
  let jobService: JobService;
  let cpu: number;
  let cfg: { enabled: boolean; threshold: number };
  let time: number;
  let tick: (() => void) | null;
  let controller: JobAdmissionController;

  const channelService = { addConversationMessage: vi.fn(() => ({ id: 'm', role: 'system', content: 'x' })) };
  const eventBus = { emit: vi.fn() };

  function makeJob() {
    const job = jobService.create({ agentId: 'ae', projectId: 'p', name: 'J' }, SERVER);
    jobService.setChannelId(job.id, 'chan-1');
    return jobService.get(job.id)!;
  }

  beforeEach(() => {
    initDb({ path: ':memory:' });
    jobService = new JobService(getDb());
    cpu = 90; cfg = { enabled: true, threshold: 70 }; time = 1_000_000; tick = null;
    controller = new JobAdmissionController({
      cpuMonitor: { getSmoothedPercent: () => cpu },
      // Memory gate disabled here — these tests exercise the CPU axis end-to-end.
      memoryMonitor: { getSmoothedPercent: () => 0 },
      serverSettingsService: {
        getCpuQueueConfig: () => cfg,
        getMemoryQueueConfig: () => ({ enabled: false, threshold: 80 }),
      },
      jobService,
      channelService: channelService as any,
      eventBus: eventBus as any,
      serverId: SERVER,
      loopMs: 3000,
      settleMs: 8000,
      now: () => time,
      setIntervalFn: ((fn: () => void) => { tick = fn; return 1 as any; }) as any,
      clearIntervalFn: (() => {}) as any,
    });
    controller.start();
  });

  afterEach(() => { closeDb(); });

  it('transitions a real job idle → queued → working and clears queued_at', async () => {
    const job = makeJob();
    expect(job.status).toBe('idle');

    // The thunk mimics a real work-branch start: it flips the job to 'working'
    // itself (as agentRunner/workflow branches do), which is what release relies
    // on rather than pre-forcing 'working'.
    let started = false;
    const startThunk = () => { started = true; jobService.updateStatus(job.id, 'working'); };
    await controller.admit(job.id, startThunk, { objective: 'do it' });

    // Held: persisted as queued with a queuedAt anchor.
    const queued = jobService.get(job.id)!;
    expect(queued.status).toBe('queued');
    expect(queued.queuedAt).toBeTypeOf('number');
    expect(started).toBe(false);
    expect(jobService.listByStatus(SERVER, 'queued').map(j => j.id)).toContain(job.id);

    // CPU frees; a tick releases it → idle (queue anchor cleared) → thunk runs →
    // working. Net result: working, queued_at cleared, thunk ran.
    cpu = 20;
    tick!();
    const working = jobService.get(job.id)!;
    expect(working.status).toBe('working');
    expect(working.queuedAt).toBeNull();
    expect(started).toBe(true);
  });

  it('recoverQueuedJobs resets a real stuck queued row with no descriptor to idle', async () => {
    const job = makeJob();
    // Simulate a pre-restart queued row written by an older build: queued, but
    // with no durable start descriptor to rebuild from.
    jobService.updateStatus(job.id, 'queued', { queuedAt: time });
    expect(jobService.get(job.id)!.status).toBe('queued');

    const fresh = new JobAdmissionController({
      cpuMonitor: { getSmoothedPercent: () => 0 },
      memoryMonitor: { getSmoothedPercent: () => 0 },
      serverSettingsService: {
        getCpuQueueConfig: () => cfg,
        getMemoryQueueConfig: () => ({ enabled: false, threshold: 80 }),
      },
      jobService,
      channelService: channelService as any,
      eventBus: eventBus as any,
      serverId: SERVER,
    });

    expect(fresh.recoverQueuedJobs()).toEqual({ resumed: 0, reset: 1 });
    expect(jobService.get(job.id)!.status).toBe('idle');
    expect(jobService.get(job.id)!.queuedAt).toBeNull();
  });

  /**
   * Ticket e0100008. The queue is in-memory, so the start thunk cannot survive a
   * restart. This drives the REAL persistence seam: process #1 queues the job
   * (writing `jobs.queued_start`), the process dies, and a brand-new controller
   * — with no memory of the first — rebuilds the start from the row alone and
   * runs it because the box now has headroom.
   */
  it('resumes a queued job across a restart once resources are free', async () => {
    const job = makeJob();

    // ── process #1: CPU pegged → the job is held, descriptor persisted ──
    let started = 0;
    await controller.admit(job.id, () => { started++; }, {
      resume: { kind: 'kickoff', payload: { objective: 'ship it' } },
    });
    expect(jobService.get(job.id)!.status).toBe('queued');
    expect(jobService.getQueuedStart(job.id)).toBe(
      JSON.stringify({ kind: 'kickoff', payload: { objective: 'ship it' } }));
    expect(started).toBe(0);

    controller.stop(); // the process dies here

    // ── process #2: fresh controller, free box, only the DB row survives ──
    let tick2: (() => void) | null = null;
    const restarted = new JobAdmissionController({
      cpuMonitor: { getSmoothedPercent: () => 5 },
      memoryMonitor: { getSmoothedPercent: () => 5 },
      serverSettingsService: {
        getCpuQueueConfig: () => cfg,
        getMemoryQueueConfig: () => ({ enabled: false, threshold: 80 }),
      },
      jobService,
      channelService: channelService as any,
      eventBus: eventBus as any,
      serverId: SERVER,
      now: () => time,
      setIntervalFn: ((fn: () => void) => { tick2 = fn; return 2 as any; }) as any,
      clearIntervalFn: (() => {}) as any,
    });

    let resumedPayload: unknown;
    restarted.registerResumer('kickoff', ({ payload }) => {
      resumedPayload = payload;
      return () => { started++; jobService.updateStatus(job.id, 'working'); };
    });

    expect(restarted.recoverQueuedJobs()).toEqual({ resumed: 1, reset: 0 });
    expect(resumedPayload).toEqual({ objective: 'ship it' });
    // Still queued: recovery hands it to the release loop, it does not start it.
    expect(jobService.get(job.id)!.status).toBe('queued');

    restarted.start();
    tick2!();

    const final = jobService.get(job.id)!;
    expect(started).toBe(1);
    expect(final.status).toBe('working');
    expect(final.queuedAt).toBeNull();
    // Cleared on release, so a second crash can't run this start twice.
    expect(jobService.getQueuedStart(job.id)).toBeNull();
  });

  describe('ending a job while it waits in the queue', () => {
    function makeLifecycle() {
      return new JobLifecycleService({
        jobService,
        channelService: { get: vi.fn(() => null), delete: vi.fn() } as any,
        channelTeardown: {
          teardown: vi.fn(async (channelId: string) => ({ channelId, steps: [], failures: 0, durationMs: 0 })),
        } as any,
        admission: controller,
      });
    }

    it('End Session closes a queued job, and the queue never starts it', async () => {
      const job = makeJob();
      const startThunk = vi.fn();
      await controller.admit(job.id, startThunk, { resume: { kind: 'test' } });
      expect(jobService.get(job.id)!.status).toBe('queued');

      const result = await makeLifecycle().close(job.id);

      expect(result).toMatchObject({ won: true });
      expect(jobService.get(job.id)!.status).toBe('completed');
      expect(controller.queueDepth).toBe(0);

      // The box frees up: nothing is released, and the closed job stays closed.
      cpu = 20;
      tick!();
      expect(startThunk).not.toHaveBeenCalled();
      expect(jobService.get(job.id)!.status).toBe('completed');
    });

    it('deleting a queued job withdraws it from the queue', async () => {
      const job = makeJob();
      const startThunk = vi.fn();
      await controller.admit(job.id, startThunk, { resume: { kind: 'test' } });

      await makeLifecycle().delete(job.id);

      expect(controller.queueDepth).toBe(0);
      cpu = 20;
      tick!();
      expect(startThunk).not.toHaveBeenCalled();
    });

    it('releases the next waiting job when the head was ended by another path', async () => {
      const ended = makeJob();
      const next = makeJob();
      const endedThunk = vi.fn();
      const nextThunk = vi.fn();
      await controller.admit(ended.id, endedThunk);
      await controller.admit(next.id, nextThunk);

      // Moved out of `queued` without going through the controller: the stale
      // entry must not start it, nor hold up the job behind it.
      jobService.startClose(ended.id);
      jobService.finishClose(ended.id);

      cpu = 20;
      tick!();
      expect(endedThunk).not.toHaveBeenCalled();
      expect(nextThunk).toHaveBeenCalledTimes(1);
      expect(jobService.get(ended.id)!.status).toBe('completed');
    });
  });
});
