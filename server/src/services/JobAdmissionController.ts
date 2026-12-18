import type { JobService } from './JobService.js';
import type { ChannelService } from './ChannelService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';

/**
 * JobAdmissionController — resource-aware admission control for job STARTS.
 *
 * When the owner enables CPU and/or memory queuing (server settings), a new job
 * start is held in a FIFO queue while the box's smoothed CPU **or** memory is
 * at/over its configured threshold, and released one at a time as load drops
 * back under BOTH thresholds. Jobs already running are never touched — this
 * gates admission only.
 *
 * The two resources are independent gates: either one being over its threshold
 * queues new starts, and a queued job is not released until neither enabled gate
 * is over. (A disabled gate never holds.) This makes memory a drop-in second
 * axis on top of the original CPU queue without changing its semantics.
 *
 * The caller wraps its existing "start this job now" dispatch in a `StartThunk`
 * and hands it to `admit()`. If the box has headroom the thunk runs inline
 * (zero behavioural change vs. today); otherwise it is stored and the release
 * loop invokes it later. This means the two complex dispatch sites keep their
 * exact logic — the controller only decides WHEN the thunk runs.
 *
 * Pacing (anti-thundering-herd): CPU/memory% are lagging signals, so releasing
 * the whole queue the instant load dips would spike the box straight back to
 * 100%. The loop releases at most ONE job per `settleMs` window, giving each
 * released job's load time to register before the next admission is considered.
 *
 * Restart recovery: the queue is in-memory, so a job persisted in `queued` has
 * lost its start thunk. Callers therefore hand `admit()` a durable
 * `QueuedStartDescriptor` alongside the thunk — a serializable description of
 * the same start, persisted on the job row. On boot `recoverQueuedJobs()` feeds
 * each descriptor back through its registered `StartResumer` to rebuild the
 * thunk and re-queue the job, so it starts on its own as soon as the box has
 * headroom (which, right after a restart, is usually immediately). A job with
 * no descriptor — or whose `kind` has no resumer, or whose rehydration throws —
 * falls back to the original fail-loud reset to `idle` with a chat notice.
 */

export type StartThunk = () => Promise<void> | void;

/**
 * Durable, serializable stand-in for a `StartThunk`. `kind` selects the
 * `StartResumer` that knows how to rebuild the start; `payload` is that
 * resumer's own JSON-safe input. Persisted to `jobs.queued_start`.
 */
export interface QueuedStartDescriptor {
  kind: string;
  payload?: unknown;
}

/**
 * Rebuilds a start thunk from a persisted descriptor after a restart. Returns
 * null when this particular payload can no longer be resumed (e.g. its channel
 * or agent is gone), which routes the job to the fail-loud reset path.
 */
export type StartResumer = (args: { jobId: string; payload: any }) => StartThunk | null;

interface QueuedEntry {
  jobId: string;
  startThunk: StartThunk;
}

type IntervalHandle = ReturnType<typeof setInterval>;

/** Per-resource gate config as returned by the settings service. */
interface QueueConfig {
  enabled: boolean;
  threshold: number;
}

/** One resource gate's live status, used to decide queuing and to phrase notices. */
interface GateStatus {
  enabled: boolean;
  value: number;
  threshold: number;
  /** enabled AND value ≥ threshold — this gate is currently holding starts. */
  over: boolean;
}

/**
 * What a queued job says about itself, in the words of the person waiting on it.
 *
 * This is written to `jobs.status_summary` and is the text the sidebar and the
 * job header show, so it names the thing being waited on and nothing else: no
 * percentages, no thresholds, no punctuation that reads as jargon. The measured
 * figures live in the chat notice, which is the place to study them.
 */
export function waitingSummary(status: { cpu: GateStatus; memory: GateStatus }): string {
  if (status.cpu.over && status.memory.over) return 'Waiting for CPU and memory to free up';
  if (status.cpu.over) return 'Waiting for CPU to free up';
  if (status.memory.over) return 'Waiting for memory to free up';
  // Nothing is over threshold: this job queued purely to keep admission FIFO.
  return 'Waiting for the jobs ahead of it to start';
}

export interface JobAdmissionControllerDeps {
  cpuMonitor: { getSmoothedPercent(): number };
  memoryMonitor: { getSmoothedPercent(): number };
  serverSettingsService: {
    getCpuQueueConfig(serverId: string): QueueConfig;
    getMemoryQueueConfig(serverId: string): QueueConfig;
  };
  jobService: Pick<JobService, 'get' | 'updateStatus' | 'listByStatus' | 'getQueuedStart'>;
  channelService: Pick<ChannelService, 'addConversationMessage'>;
  eventBus: Pick<ServerEventBus, 'emit'>;
  serverId: string;
  /** Release-loop cadence, ms. Default 3000. */
  loopMs?: number;
  /** Minimum gap between releases, ms — the settle window. Default 8000. */
  settleMs?: number;
  now?: () => number;
  setIntervalFn?: (fn: () => void, ms: number) => IntervalHandle;
  clearIntervalFn?: (h: IntervalHandle) => void;
}

export class JobAdmissionController {
  private readonly deps: JobAdmissionControllerDeps;
  private readonly loopMs: number;
  private readonly settleMs: number;
  private readonly now: () => number;
  private readonly setIntervalFn: (fn: () => void, ms: number) => IntervalHandle;
  private readonly clearIntervalFn: (h: IntervalHandle) => void;

  private readonly queue: QueuedEntry[] = [];
  private readonly resumers = new Map<string, StartResumer>();
  private lastReleaseAt = 0;
  private handle: IntervalHandle | null = null;

  constructor(deps: JobAdmissionControllerDeps) {
    this.deps = deps;
    this.loopMs = deps.loopMs ?? 3000;
    this.settleMs = deps.settleMs ?? 8000;
    this.now = deps.now ?? (() => Date.now());
    this.setIntervalFn = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = deps.clearIntervalFn ?? ((h) => clearInterval(h));
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  /**
   * Teach the controller how to rebuild one `kind` of start after a restart.
   * Must be called for every kind any caller passes to `admit()` BEFORE
   * `recoverQueuedJobs()` runs, otherwise those jobs take the fail-loud path.
   */
  registerResumer(kind: string, resumer: StartResumer): void {
    this.resumers.set(kind, resumer);
  }

  /**
   * Take a job out of the queue without starting it — the job is being closed
   * or deleted. Returns whether it was waiting. Without this its entry would
   * hold every later arrival behind it (admission is FIFO) until the release
   * loop reached it.
   */
  withdraw(jobId: string): boolean {
    const index = this.queue.findIndex((e) => e.jobId === jobId);
    if (index === -1) return false;
    this.queue.splice(index, 1);
    console.log(`[JobAdmission] withdrew job ${jobId}; depth=${this.queue.length}`);
    return true;
  }

  /** Begin the release loop. Idempotent. */
  start(): void {
    if (this.handle !== null) return;
    const timer = this.setIntervalFn(() => this.tick(), this.loopMs);
    (timer as any)?.unref?.();
    this.handle = timer;
  }

  stop(): void {
    if (this.handle !== null) {
      this.clearIntervalFn(this.handle);
      this.handle = null;
    }
  }

  /**
   * Live status of both resource gates. `over` on each is true only when that
   * gate is enabled AND its smoothed reading is at/over its threshold, so a
   * disabled gate never contributes to a queuing decision.
   */
  private capacityStatus(): { cpu: GateStatus; memory: GateStatus; anyEnabled: boolean; anyOver: boolean } {
    const cpuCfg = this.deps.serverSettingsService.getCpuQueueConfig(this.deps.serverId);
    const memCfg = this.deps.serverSettingsService.getMemoryQueueConfig(this.deps.serverId);
    const cpuValue = this.deps.cpuMonitor.getSmoothedPercent();
    const memValue = this.deps.memoryMonitor.getSmoothedPercent();
    const cpu: GateStatus = {
      enabled: cpuCfg.enabled,
      value: cpuValue,
      threshold: cpuCfg.threshold,
      over: cpuCfg.enabled && cpuValue >= cpuCfg.threshold,
    };
    const memory: GateStatus = {
      enabled: memCfg.enabled,
      value: memValue,
      threshold: memCfg.threshold,
      over: memCfg.enabled && memValue >= memCfg.threshold,
    };
    return {
      cpu,
      memory,
      anyEnabled: cpu.enabled || memory.enabled,
      anyOver: cpu.over || memory.over,
    };
  }

  /**
   * True when a new start should be held rather than run. False (pass-through)
   * whenever both gates are disabled. A non-empty queue forces new arrivals to
   * queue too, so admission stays strictly FIFO even during a brief load dip.
   */
  shouldQueue(): boolean {
    const status = this.capacityStatus();
    if (!status.anyEnabled) return false;
    if (this.queue.length > 0) return true;
    return status.anyOver;
  }

  /**
   * Admit a job start. Runs `startThunk` immediately when the box has headroom;
   * otherwise holds it in the queue (job → `queued`, chat notice) for the
   * release loop to run later.
   *
   * `opts.resume` is the durable twin of `startThunk`. It is only read when the
   * job actually queues, and only used if the process dies before release — it
   * is what lets `recoverQueuedJobs()` restart the job on its own. Omitting it
   * means a restart strands the job in the fail-loud reset path.
   */
  async admit(
    jobId: string,
    startThunk: StartThunk,
    opts?: { objective?: string | null; resume?: QueuedStartDescriptor },
  ): Promise<void> {
    if (!this.shouldQueue()) {
      await startThunk();
      return;
    }
    this.enqueue(jobId, startThunk, opts?.resume);
  }

  private enqueue(jobId: string, startThunk: StartThunk, resume?: QueuedStartDescriptor): void {
    this.queue.push({ jobId, startThunk });

    const status = this.capacityStatus();

    // Persist the durable descriptor in the SAME write that marks the job
    // 'queued', so a crash can never leave a queued row without its start.
    let queuedStart: string | null = null;
    if (resume) {
      try {
        queuedStart = JSON.stringify(resume);
      } catch (err) {
        // A non-serializable payload is a programming error in the caller. Log
        // and queue anyway — the live release still works; only restart
        // recovery for this job degrades to the fail-loud path.
        console.error(`[JobAdmission] start descriptor for job ${jobId} is not serializable:`, err);
      }
    } else {
      console.warn(`[JobAdmission] job ${jobId} queued without a resume descriptor — a restart will strand it`);
    }

    // The wait is written onto the job in the SAME call that marks it 'queued'.
    // `statusSummary` is what every surface shows for a queued job, so leaving it
    // alone here left the previous summary standing: a job held at the door kept
    // claiming it was "Running tests".
    const summary = waitingSummary(status);
    const job = this.deps.jobService.updateStatus(jobId, 'queued', {
      statusSummary: summary,
      queuedAt: this.now(),
      queuedStart,
    });
    if (job) this.deps.eventBus.emit('job:change', job as any, 'updated');

    // The chat notice is the one place the measured figures belong: it is read
    // once, by whoever is waiting, and the numbers say how far off the start is.
    // (The summary above stays free of them — it is glanced at, not studied.)
    const measured: string[] = [];
    if (status.cpu.over) measured.push(`CPU ${status.cpu.value}%, limit ${status.cpu.threshold}%`);
    if (status.memory.over) measured.push(`memory ${status.memory.value}%, limit ${status.memory.threshold}%`);
    const why = measured.length > 0
      ? `The server is busy (${measured.join(' and ')}).`
      : 'Other jobs are waiting ahead of it.';

    this.postChat(
      job?.channelId,
      `⏸ This job is queued. ${why} ` +
        `It will start on its own once the server has room, so there is nothing you need to do.`,
    );
    console.log(`[JobAdmission] queued job ${jobId} (${summary}); depth=${this.queue.length}`);
  }

  /** One release-loop iteration: release at most one job, paced by the settle window. */
  private tick(): void {
    // The interval callback must never throw (a settings-read failure would
    // otherwise surface as an uncaughtException). Guard the whole body.
    try {
      if (this.queue.length === 0) return;
      if (this.now() - this.lastReleaseAt < this.settleMs) return;

      // Hold while ANY enabled gate is over its threshold. A disabled gate never
      // holds, so turning both off at runtime drains the queue (still one-per-
      // settle); turning one off releases as soon as the other is under.
      const status = this.capacityStatus();
      if (status.anyOver) return;

      // Release only a job that is still waiting. One moved out of `queued`
      // behind the controller's back (closed, deleted) is dropped, not
      // started — starting it would resurrect a job the user ended.
      let entry: QueuedEntry | undefined;
      while ((entry = this.queue.shift())) {
        if (this.deps.jobService.get(entry.jobId)?.status === 'queued') break;
        console.log(`[JobAdmission] dropped job ${entry.jobId} — no longer queued; depth=${this.queue.length}`);
      }
      if (!entry) return;
      this.lastReleaseAt = this.now();

      // Restore the job to the resting state it was admitted from ('idle') and
      // clear the queue anchor and the waiting summary — the wait is over, so
      // no description of it may outlive it. The start thunk then drives the job
      // to 'working' itself for real-work branches, or deliberately LEAVES it
      // idle for the design-loop branch (whose run is spawned later by
      // runCloser) — exactly mirroring the immediate, non-queued start path.
      // Pre-forcing 'working' here would strand a design-routed job showing
      // "Working" with no run.
      // Clearing `queuedStart` here is what makes recovery correct: from this
      // moment the start is in flight, so a crash must NOT resume it a second
      // time (the thunk is not idempotent — it spawns runs and writes chat).
      //
      // This write and the thunk below cannot be made atomic — no queue can
      // transactionally commit "state cleared" together with "side effect ran".
      // So we choose which way to fail in the (sub-millisecond) window between
      // them: a crash there leaves the job `idle` and NOT resumed, rather than
      // resumed twice. That is deliberate — a double start spends the owner's
      // credits twice and can open duplicate PRs, whereas a dropped start leaves
      // an idle job the user can simply re-assign.
      const job = this.deps.jobService.updateStatus(entry.jobId, 'idle', {
        statusSummary: null,
        queuedAt: null,
        queuedStart: null,
      });
      if (job) this.deps.eventBus.emit('job:change', job as any, 'updated');
      this.postChat(job?.channelId, `▶ Starting now. The server has room again.`);
      console.log(`[JobAdmission] released job ${entry.jobId}; depth=${this.queue.length}`);

      // Fire the deferred dispatch synchronously (matches the live start path,
      // which invokes startNow() directly). Not awaited — a rejected promise is
      // logged, not thrown, so one bad start can't wedge the release loop.
      try {
        const result = entry.startThunk();
        if (result && typeof (result as Promise<void>).catch === 'function') {
          (result as Promise<void>).catch((err) =>
            console.error(`[JobAdmission] start thunk failed for job ${entry.jobId}:`, err));
        }
      } catch (err) {
        console.error(`[JobAdmission] start thunk threw for job ${entry.jobId}:`, err);
      }
    } catch (err) {
      console.error('[JobAdmission] release loop tick failed:', err);
    }
  }

  /**
   * Boot recovery. The in-memory queue died with the previous process, so every
   * job persisted in `queued` needs its start thunk rebuilt from the durable
   * descriptor written at `enqueue` time.
   *
   * Jobs are restored in their original wait order (`queuedAt` ascending) so
   * FIFO survives the restart, and are left in `queued` — the normal release
   * loop then starts them, one per settle window, as soon as both gates are
   * under threshold. When the box came back with free resources that is the
   * very next tick.
   *
   * A job whose descriptor is missing/corrupt, whose `kind` has no registered
   * resumer, or whose resumer declines or throws, keeps the original fail-loud
   * behavior: reset to `idle` with a chat notice telling the owner to re-assign
   * it. Silently leaving it `queued` would strand it forever.
   *
   * Jobs ALREADY held in the live in-memory queue are skipped. `start()` runs
   * from early boot while this only runs at the end of startup, so the cron
   * scheduler (30s tick) can admit and queue a job in between: that job is both
   * in `this.queue` AND persisted as 'queued'. Trusting the DB alone here would
   * enqueue it a second time and the release loop would run its start twice —
   * duplicate agent runs, duplicate PRs, double credits.
   */
  recoverQueuedJobs(): { resumed: number; reset: number } {
    const live = new Set(this.queue.map((e) => e.jobId));
    const stuck = this.deps.jobService
      .listByStatus(this.deps.serverId, 'queued')
      .filter((job) => !live.has(job.id))
      .sort((a, b) => (a.queuedAt ?? a.createdAt ?? 0) - (b.queuedAt ?? b.createdAt ?? 0));

    let resumed = 0;
    for (const job of stuck) {
      const startThunk = this.rehydrate(job.id);
      if (startThunk) {
        // Stays 'queued'; the release loop owns it from here.
        this.queue.push({ jobId: job.id, startThunk });
        resumed++;
        continue;
      }
      this.deps.jobService.updateStatus(job.id, 'idle', { statusSummary: null, queuedAt: null, queuedStart: null });
      this.deps.eventBus.emit('job:change', { ...job, status: 'idle' } as any, 'updated');
      this.postChat(job.channelId, `⏸ The server restarted while this job was waiting in the queue. Re-assign it to run.`);
    }

    const reset = stuck.length - resumed;
    if (resumed > 0) {
      console.log(`[JobAdmission] restored ${resumed} queued job(s) to the queue after restart`);
    }
    if (reset > 0) {
      console.log(`[JobAdmission] recovered ${reset} unresumable queued job(s) → idle`);
    }
    return { resumed, reset };
  }

  /**
   * Rebuild a queued job's start thunk from its persisted descriptor. Returns
   * null (never throws) whenever the start cannot be faithfully reconstructed,
   * which the caller treats as "fail loud".
   */
  private rehydrate(jobId: string): StartThunk | null {
    let raw: string | null;
    try {
      raw = this.deps.jobService.getQueuedStart(jobId);
    } catch (err) {
      console.error(`[JobAdmission] failed to read start descriptor for job ${jobId}:`, err);
      return null;
    }
    if (!raw) return null;

    let descriptor: QueuedStartDescriptor;
    try {
      descriptor = JSON.parse(raw) as QueuedStartDescriptor;
    } catch (err) {
      console.error(`[JobAdmission] corrupt start descriptor for job ${jobId}:`, err);
      return null;
    }

    const resumer = this.resumers.get(descriptor?.kind);
    if (!resumer) {
      console.error(`[JobAdmission] no resumer registered for kind '${descriptor?.kind}' (job ${jobId})`);
      return null;
    }

    try {
      return resumer({ jobId, payload: descriptor.payload });
    } catch (err) {
      console.error(`[JobAdmission] resumer '${descriptor.kind}' threw for job ${jobId}:`, err);
      return null;
    }
  }

  private postChat(channelId: string | null | undefined, text: string): void {
    if (!channelId) return;
    try {
      const message = this.deps.channelService.addConversationMessage(channelId, 'system', text, {
        senderId: 'system:cpu-queue',
        senderName: 'Job Queue',
      });
      this.deps.eventBus.emit('agent:message', channelId, message as any);
    } catch (err) {
      console.error(`[JobAdmission] failed to post chat notice to ${channelId}:`, err);
    }
  }
}
