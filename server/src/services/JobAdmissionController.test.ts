import { describe, it, expect, vi, beforeEach } from 'vitest';
import { JobAdmissionController } from './JobAdmissionController.js';

/**
 * Test harness: fake CPU source + fake settings + fake clock + a manually-fired
 * release loop, so we can assert admission and paced draining deterministically
 * with zero real timers.
 */
function makeHarness(initial?: {
  enabled?: boolean; threshold?: number; cpu?: number;
  memEnabled?: boolean; memThreshold?: number; memory?: number;
}) {
  const state = {
    enabled: initial?.enabled ?? true,
    threshold: initial?.threshold ?? 70,
    cpu: initial?.cpu ?? 0,
    // Memory gate defaults OFF so CPU-only tests behave exactly as before.
    memEnabled: initial?.memEnabled ?? false,
    memThreshold: initial?.memThreshold ?? 80,
    memory: initial?.memory ?? 0,
    time: 1_000_000,
  };

  // Fake job store: id -> {id, channelId, status}
  const jobRows = new Map<string, any>();
  function ensureJob(id: string) {
    if (!jobRows.has(id)) jobRows.set(id, { id, channelId: `chan-${id}`, status: 'idle' });
    return jobRows.get(id);
  }

  const jobService = {
    get: vi.fn((id: string) => jobRows.get(id) ?? null),
    updateStatus: vi.fn((id: string, status: string, fields?: any) => {
      const job = ensureJob(id);
      job.status = status;
      if (fields && 'statusSummary' in fields) job.statusSummary = fields.statusSummary;
      if (fields && 'queuedAt' in fields) job.queuedAt = fields.queuedAt;
      if (fields && 'queuedStart' in fields) job.queuedStart = fields.queuedStart;
      return { ...job };
    }),
    listByStatus: vi.fn((_serverId: string, status: string) =>
      [...jobRows.values()].filter((j) => j.status === status).map((j) => ({ ...j })),
    ),
    getQueuedStart: vi.fn((id: string) => jobRows.get(id)?.queuedStart ?? null),
  };

  const channelService = {
    addConversationMessage: vi.fn((channelId: string, role: string, content: string) => ({
      id: `msg-${Math.round(state.time)}`, channelId, role, content,
    })),
  };

  const eventBus = { emit: vi.fn() };

  let tick: (() => void) | null = null;
  const controller = new JobAdmissionController({
    cpuMonitor: { getSmoothedPercent: () => state.cpu },
    memoryMonitor: { getSmoothedPercent: () => state.memory },
    serverSettingsService: {
      getCpuQueueConfig: () => ({ enabled: state.enabled, threshold: state.threshold }),
      getMemoryQueueConfig: () => ({ enabled: state.memEnabled, threshold: state.memThreshold }),
    },
    jobService: jobService as any,
    channelService: channelService as any,
    eventBus: eventBus as any,
    serverId: 'srv-1',
    loopMs: 3000,
    settleMs: 8000,
    now: () => state.time,
    setIntervalFn: ((fn: () => void) => { tick = fn; return 1 as any; }) as any,
    clearIntervalFn: (() => {}) as any,
  });
  // Registers the release-loop callback with our fake timer so fireTick() works.
  controller.start();

  return {
    controller, state, jobService, channelService, eventBus, ensureJob,
    fireTick: () => tick?.(),
    advanceTime: (ms: number) => { state.time += ms; },
  };
}

describe('JobAdmissionController', () => {
  it('runs the thunk immediately when queuing is disabled', async () => {
    const h = makeHarness({ enabled: false, cpu: 99 });
    const thunk = vi.fn();
    await h.controller.admit('job-1', thunk, { objective: 'o' });
    expect(thunk).toHaveBeenCalledTimes(1);
    expect(h.controller.queueDepth).toBe(0);
    expect(h.jobService.updateStatus).not.toHaveBeenCalledWith('job-1', 'queued', expect.anything());
  });

  it('runs immediately when enabled but CPU is under threshold and queue empty', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 40 });
    const thunk = vi.fn();
    await h.controller.admit('job-1', thunk);
    expect(thunk).toHaveBeenCalledTimes(1);
    expect(h.controller.queueDepth).toBe(0);
  });

  it('queues (and does not run) when CPU is at/over threshold', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 85 });
    h.ensureJob('job-1');
    const thunk = vi.fn();
    await h.controller.admit('job-1', thunk);

    expect(thunk).not.toHaveBeenCalled();
    expect(h.controller.queueDepth).toBe(1);
    expect(h.jobService.updateStatus).toHaveBeenCalledWith('job-1', 'queued', expect.objectContaining({ queuedAt: expect.any(Number) }));
    // Posted a "queued" notice into the job's agent chat.
    expect(h.channelService.addConversationMessage).toHaveBeenCalledWith('chan-job-1', 'system', expect.stringContaining('ueued'), expect.anything());
    expect(h.eventBus.emit).toHaveBeenCalledWith('agent:message', 'chan-job-1', expect.anything());
  });

  it('keeps FIFO: a new arrival queues behind existing queued jobs even if CPU dips', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 85 });
    const t1 = vi.fn(); const t2 = vi.fn();
    await h.controller.admit('job-1', t1); // cpu high → queued
    h.state.cpu = 10;                        // CPU drops
    await h.controller.admit('job-2', t2);   // queue non-empty → still queues (no jump ahead)
    expect(t2).not.toHaveBeenCalled();
    expect(h.controller.queueDepth).toBe(2);
  });

  it('releases exactly one job per settle window, in FIFO order, while CPU is under threshold', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 85 });
    const t1 = vi.fn(); const t2 = vi.fn();
    await h.controller.admit('job-1', t1);
    await h.controller.admit('job-2', t2);
    expect(h.controller.queueDepth).toBe(2);

    // CPU frees up.
    h.state.cpu = 30;

    // First tick releases job-1 only. Release restores the job to 'idle' (its
    // pre-admission resting state) + clears the queue anchor; the start thunk
    // then drives it to 'working' itself.
    h.fireTick();
    expect(t1).toHaveBeenCalledTimes(1);
    expect(t2).not.toHaveBeenCalled();
    expect(h.jobService.updateStatus).toHaveBeenCalledWith('job-1', 'idle', expect.objectContaining({ queuedAt: null }));
    expect(h.controller.queueDepth).toBe(1);

    // A tick within the settle window releases nothing.
    h.advanceTime(3000);
    h.fireTick();
    expect(t2).not.toHaveBeenCalled();

    // After the settle window, the next tick releases job-2.
    h.advanceTime(8000);
    h.fireTick();
    expect(t2).toHaveBeenCalledTimes(1);
    expect(h.controller.queueDepth).toBe(0);
  });

  it('releases nothing while CPU stays at/over threshold', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 90 });
    const t1 = vi.fn();
    await h.controller.admit('job-1', t1);
    h.advanceTime(20000);
    h.fireTick();
    expect(t1).not.toHaveBeenCalled();
    expect(h.controller.queueDepth).toBe(1);
  });

  it('drains the queue when disabled at runtime, regardless of CPU (still paced)', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 90 });
    const t1 = vi.fn(); const t2 = vi.fn();
    await h.controller.admit('job-1', t1);
    await h.controller.admit('job-2', t2);

    // Owner turns queuing off; CPU is still pinned.
    h.state.enabled = false;
    h.advanceTime(20000);
    h.fireTick();
    expect(t1).toHaveBeenCalledTimes(1);
    expect(t2).not.toHaveBeenCalled(); // still one-per-settle
    h.advanceTime(8000);
    h.fireTick();
    expect(t2).toHaveBeenCalledTimes(1);
  });

  // ---------------------------------------------------------------------------
  // Memory gate — the second, independent admission axis.
  // ---------------------------------------------------------------------------

  it('queues when memory is at/over threshold even though CPU queuing is off', async () => {
    const h = makeHarness({ enabled: false, memEnabled: true, memThreshold: 80, memory: 90, cpu: 5 });
    h.ensureJob('job-1');
    const thunk = vi.fn();
    await h.controller.admit('job-1', thunk);

    expect(thunk).not.toHaveBeenCalled();
    expect(h.controller.queueDepth).toBe(1);
    // The notice names memory, not CPU.
    expect(h.channelService.addConversationMessage).toHaveBeenCalledWith(
      'chan-job-1', 'system', expect.stringContaining('memory 90%, limit 80%'), expect.anything());
  });

  it('runs immediately when both gates are enabled but under threshold', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 40, memEnabled: true, memThreshold: 80, memory: 50 });
    const thunk = vi.fn();
    await h.controller.admit('job-1', thunk);
    expect(thunk).toHaveBeenCalledTimes(1);
    expect(h.controller.queueDepth).toBe(0);
  });

  it('holds a queued job until BOTH resources are under threshold', async () => {
    // Enqueue because memory is high; CPU is fine.
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 30, memEnabled: true, memThreshold: 80, memory: 95 });
    const t1 = vi.fn();
    await h.controller.admit('job-1', t1);
    expect(h.controller.queueDepth).toBe(1);

    // CPU stays fine but memory is still pinned → no release.
    h.advanceTime(20000);
    h.fireTick();
    expect(t1).not.toHaveBeenCalled();

    // Memory frees up → released.
    h.state.memory = 40;
    h.fireTick();
    expect(t1).toHaveBeenCalledTimes(1);
    expect(h.controller.queueDepth).toBe(0);
  });

  it('holds while CPU is over even after memory recovers (either gate holds)', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 90, memEnabled: true, memThreshold: 80, memory: 95 });
    const t1 = vi.fn();
    await h.controller.admit('job-1', t1);

    // Memory recovers but CPU is still pinned → still held.
    h.state.memory = 20;
    h.advanceTime(20000);
    h.fireTick();
    expect(t1).not.toHaveBeenCalled();

    // CPU recovers too → released.
    h.state.cpu = 10;
    h.fireTick();
    expect(t1).toHaveBeenCalledTimes(1);
  });

  it('is a pass-through when both gates are disabled', async () => {
    const h = makeHarness({ enabled: false, memEnabled: false, cpu: 99, memory: 99 });
    const thunk = vi.fn();
    await h.controller.admit('job-1', thunk);
    expect(thunk).toHaveBeenCalledTimes(1);
    expect(h.controller.queueDepth).toBe(0);
  });

  it('names both resources in the notice when both are over threshold', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 85, memEnabled: true, memThreshold: 80, memory: 90 });
    h.ensureJob('job-1');
    await h.controller.admit('job-1', vi.fn());
    expect(h.channelService.addConversationMessage).toHaveBeenCalledWith(
      'chan-job-1', 'system', expect.stringContaining('CPU 85%, limit 70% and memory 90%, limit 80%'), expect.anything());
  });

  it('recoverQueuedJobs resets stuck queued jobs with NO descriptor to idle with a notice', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 90 });
    // Seed two persisted jobs already in 'queued' (as if from before a restart).
    h.ensureJob('old-1').status = 'queued';
    h.ensureJob('old-2').status = 'queued';

    expect(h.controller.recoverQueuedJobs()).toEqual({ resumed: 0, reset: 2 });
    expect(h.jobService.updateStatus).toHaveBeenCalledWith('old-1', 'idle', expect.objectContaining({ queuedAt: null }));
    expect(h.jobService.updateStatus).toHaveBeenCalledWith('old-2', 'idle', expect.objectContaining({ queuedAt: null }));
    expect(h.channelService.addConversationMessage).toHaveBeenCalledTimes(2);
  });

  // ---------------------------------------------------------------------------
  // Restart recovery via durable start descriptors (ticket e0100008)
  // ---------------------------------------------------------------------------

  it('admit persists the resume descriptor on the job row when it queues', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 90 });
    await h.controller.admit('job-1', vi.fn(), { resume: { kind: 'kickoff', payload: { a: 1 } } });

    expect(h.jobService.updateStatus).toHaveBeenCalledWith('job-1', 'queued', expect.objectContaining({
      queuedStart: JSON.stringify({ kind: 'kickoff', payload: { a: 1 } }),
    }));
  });

  it('does NOT persist a descriptor when the job starts immediately', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 10 });
    const thunk = vi.fn();
    await h.controller.admit('job-1', thunk, { resume: { kind: 'kickoff', payload: { a: 1 } } });

    expect(thunk).toHaveBeenCalledTimes(1);
    expect(h.jobService.updateStatus).not.toHaveBeenCalledWith('job-1', 'queued', expect.anything());
  });

  it('releasing a job clears its descriptor so a later crash cannot double-start it', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 90 });
    await h.controller.admit('job-1', vi.fn(), { resume: { kind: 'kickoff', payload: {} } });

    h.state.cpu = 10;
    h.advanceTime(10_000);
    h.fireTick();

    expect(h.jobService.updateStatus).toHaveBeenCalledWith('job-1', 'idle', { statusSummary: null, queuedAt: null, queuedStart: null });
    expect(h.jobService.getQueuedStart('job-1')).toBeNull();
  });

  it('recoverQueuedJobs rebuilds the start and runs it once resources free up', async () => {
    // A job persisted as 'queued' with a descriptor, as a crashed process would
    // leave it. The restarted box has plenty of headroom (cpu 10 < 70).
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 10 });
    const row = h.ensureJob('old-1');
    row.status = 'queued';
    row.queuedStart = JSON.stringify({ kind: 'kickoff', payload: { objective: 'ship it' } });

    const started = vi.fn();
    h.controller.registerResumer('kickoff', ({ jobId, payload }) => {
      expect(jobId).toBe('old-1');
      expect(payload).toEqual({ objective: 'ship it' });
      return started;
    });

    expect(h.controller.recoverQueuedJobs()).toEqual({ resumed: 1, reset: 0 });
    // Still queued — the release loop, not recovery, decides when it starts.
    expect(h.controller.queueDepth).toBe(1);
    expect(started).not.toHaveBeenCalled();
    expect(h.channelService.addConversationMessage).not.toHaveBeenCalled();

    h.fireTick();
    expect(started).toHaveBeenCalledTimes(1);
    expect(h.controller.queueDepth).toBe(0);
  });

  it('a recovered job stays queued while the box is still over threshold', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 95 });
    const row = h.ensureJob('old-1');
    row.status = 'queued';
    row.queuedStart = JSON.stringify({ kind: 'kickoff', payload: {} });

    const started = vi.fn();
    h.controller.registerResumer('kickoff', () => started);
    h.controller.recoverQueuedJobs();

    h.advanceTime(10_000);
    h.fireTick();
    expect(started).not.toHaveBeenCalled();

    // Load drops → it starts on its own, no user action.
    h.state.cpu = 20;
    h.advanceTime(10_000);
    h.fireTick();
    expect(started).toHaveBeenCalledTimes(1);
  });

  it('recovery restores FIFO order by queuedAt, not by listByStatus order', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 10 });
    // Insert newest-first to prove we sort rather than trust list order.
    for (const [id, queuedAt] of [['late', 3000], ['early', 1000], ['mid', 2000]] as const) {
      const row = h.ensureJob(id);
      row.status = 'queued';
      row.queuedAt = queuedAt;
      row.queuedStart = JSON.stringify({ kind: 'kickoff', payload: { id } });
    }

    const order: string[] = [];
    h.controller.registerResumer('kickoff', ({ jobId }) => () => { order.push(jobId); });
    expect(h.controller.recoverQueuedJobs()).toEqual({ resumed: 3, reset: 0 });

    // One release per settle window.
    for (let i = 0; i < 3; i++) { h.advanceTime(10_000); h.fireTick(); }
    expect(order).toEqual(['early', 'mid', 'late']);
  });

  it('falls back to fail-loud when the kind has no registered resumer', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 10 });
    const row = h.ensureJob('old-1');
    row.status = 'queued';
    row.queuedStart = JSON.stringify({ kind: 'kind-from-an-older-build', payload: {} });

    expect(h.controller.recoverQueuedJobs()).toEqual({ resumed: 0, reset: 1 });
    expect(h.jobService.updateStatus).toHaveBeenCalledWith('old-1', 'idle', { statusSummary: null, queuedAt: null, queuedStart: null });
    expect(h.channelService.addConversationMessage).toHaveBeenCalledWith(
      'chan-old-1', 'system', expect.stringContaining('Re-assign it to run'), expect.anything());
  });

  it('falls back to fail-loud on a corrupt descriptor', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 10 });
    const row = h.ensureJob('old-1');
    row.status = 'queued';
    row.queuedStart = '{not json';

    expect(h.controller.recoverQueuedJobs()).toEqual({ resumed: 0, reset: 1 });
    expect(h.jobService.updateStatus).toHaveBeenCalledWith('old-1', 'idle', { statusSummary: null, queuedAt: null, queuedStart: null });
  });

  it('falls back to fail-loud when the resumer declines or throws', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 10 });
    for (const id of ['declined', 'threw']) {
      const row = h.ensureJob(id);
      row.status = 'queued';
      row.queuedStart = JSON.stringify({ kind: id, payload: {} });
    }
    h.controller.registerResumer('declined', () => null);
    h.controller.registerResumer('threw', () => { throw new Error('channel is gone'); });

    expect(h.controller.recoverQueuedJobs()).toEqual({ resumed: 0, reset: 2 });
    expect(h.channelService.addConversationMessage).toHaveBeenCalledTimes(2);
  });

  // Codex review finding #1. `start()` runs from early boot but recovery only
  // runs at the END of startup, and the cron scheduler ticks (30s) in between.
  // A cron job that queues in that window is BOTH in the live in-memory queue
  // AND persisted as 'queued', so a recovery that trusts the DB alone would
  // push a second entry for it and the release loop would start it twice —
  // duplicate agent runs, duplicate PRs, double credits.
  it('recovery does NOT double-queue a job that is already in the live queue', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 90 });

    const started = vi.fn();
    h.controller.registerResumer('kickoff', () => () => { started(); });

    // Cron admits a job during boot: live thunk queued + row persisted 'queued'.
    await h.controller.admit('job-1', started, { resume: { kind: 'kickoff', payload: {} } });
    expect(h.controller.queueDepth).toBe(1);

    // Late boot recovery sees that same persisted 'queued' row.
    expect(h.controller.recoverQueuedJobs()).toEqual({ resumed: 0, reset: 0 });

    // It must NOT have been enqueued a second time.
    expect(h.controller.queueDepth).toBe(1);

    h.state.cpu = 10;
    for (let i = 0; i < 3; i++) { h.advanceTime(10_000); h.fireTick(); }
    expect(started).toHaveBeenCalledTimes(1);
  });

  /**
   * What a waiting job SAYS about itself.
   *
   * Every surface that shows a queued job (sidebar pill, job header chip) reads
   * `statusSummary`. Before this existed, queuing wrote no summary at all, so the
   * UI either fell back to a generic string or — worse — kept showing the summary
   * of whatever the job was doing before, e.g. "Running tests". The summary is
   * therefore written in the same call that marks the job 'queued', and cleared
   * when it leaves the queue so it can never outlive the wait.
   */
  describe('waiting summary', () => {
    const summaryOf = (h: ReturnType<typeof makeHarness>, jobId: string) =>
      h.jobService.updateStatus.mock.calls.find((c) => c[0] === jobId && c[1] === 'queued')?.[2]?.statusSummary;

    it('names CPU when only CPU is over its threshold', async () => {
      const h = makeHarness({ enabled: true, threshold: 70, cpu: 85 });
      await h.controller.admit('job-1', vi.fn());
      expect(summaryOf(h, 'job-1')).toBe('Waiting for CPU to free up');
    });

    it('names memory when only memory is over its threshold', async () => {
      const h = makeHarness({ enabled: false, memEnabled: true, memThreshold: 80, memory: 91 });
      await h.controller.admit('job-1', vi.fn());
      expect(summaryOf(h, 'job-1')).toBe('Waiting for memory to free up');
    });

    it('names both when both gates are over', async () => {
      const h = makeHarness({ enabled: true, threshold: 70, cpu: 85, memEnabled: true, memThreshold: 80, memory: 91 });
      await h.controller.admit('job-1', vi.fn());
      expect(summaryOf(h, 'job-1')).toBe('Waiting for CPU and memory to free up');
    });

    it('says it is waiting its turn when it only queued to preserve FIFO', async () => {
      const h = makeHarness({ enabled: true, threshold: 70, cpu: 85 });
      await h.controller.admit('job-1', vi.fn());
      h.state.cpu = 10; // nothing is over any more; job-2 queues purely behind job-1
      await h.controller.admit('job-2', vi.fn());
      expect(summaryOf(h, 'job-2')).toBe('Waiting for the jobs ahead of it to start');
    });

    it('clears the summary when the job is released, so it cannot outlive the wait', async () => {
      const h = makeHarness({ enabled: true, threshold: 70, cpu: 85 });
      await h.controller.admit('job-1', vi.fn());
      h.state.cpu = 10;
      h.fireTick();
      expect(h.jobService.updateStatus).toHaveBeenCalledWith('job-1', 'idle', expect.objectContaining({ statusSummary: null }));
    });

    it('clears the summary when an unresumable job is reset after a restart', () => {
      const h = makeHarness({ enabled: true, threshold: 70, cpu: 85 });
      h.ensureJob('old-1').status = 'queued';
      h.controller.recoverQueuedJobs();
      expect(h.jobService.updateStatus).toHaveBeenCalledWith('old-1', 'idle', expect.objectContaining({ statusSummary: null }));
    });
  });

  /**
   * The queue's chat notices are read by whoever is waiting on the job, not by
   * an operator, so they are written as plain sentences. The em dash in
   * particular reads as jargon punctuation here and was called out directly.
   */
  it('writes its chat notices in plain sentences, with no em dashes', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 85 });
    await h.controller.admit('job-1', vi.fn());
    h.state.cpu = 10;
    h.fireTick();
    h.ensureJob('old-1').status = 'queued';
    h.controller.recoverQueuedJobs();

    const notices = h.channelService.addConversationMessage.mock.calls.map((c) => c[2] as string);
    expect(notices.length).toBe(3);
    for (const notice of notices) expect(notice).not.toMatch(/[—–]/);
    expect(notices[0]).toContain('This job is queued');
    expect(notices[0]).toContain('It will start on its own');
  });

  it('a job admitted after recovery queues BEHIND the recovered ones', async () => {
    const h = makeHarness({ enabled: true, threshold: 70, cpu: 10 });
    const row = h.ensureJob('old-1');
    row.status = 'queued';
    row.queuedStart = JSON.stringify({ kind: 'kickoff', payload: {} });

    const order: string[] = [];
    h.controller.registerResumer('kickoff', () => () => { order.push('old-1'); });
    h.controller.recoverQueuedJobs();

    // CPU is fine, but the non-empty queue must still hold this new arrival.
    await h.controller.admit('new-1', () => { order.push('new-1'); });
    expect(h.controller.queueDepth).toBe(2);

    for (let i = 0; i < 2; i++) { h.advanceTime(10_000); h.fireTick(); }
    expect(order).toEqual(['old-1', 'new-1']);
  });
});
