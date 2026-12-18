import os from 'os';

/**
 * MemoryMonitorService — the memory-pressure analogue of {@link CpuMonitorService}.
 * A background sampler that keeps a smoothed reading of the box's used-memory %,
 * independent of any HTTP request.
 *
 * WHY smoothing (even though memory is an instantaneous reading, unlike CPU which
 * needs two snapshots): a one-off allocation spike or a transient free() should
 * not flip the admission gate on and off. A short rolling average keeps the gate
 * from thrashing on momentary noise, exactly mirroring the CPU monitor so the
 * admission controller can treat both resources identically.
 */

/**
 * Instantaneous used-memory %, computed from the OS total/free figures (the same
 * math the `/api/system-usage` endpoint reports). Clamped into 0..100 so a bogus
 * kernel reading can never produce a nonsensical value.
 */
export function memoryUsedPercent(total: number = os.totalmem(), free: number = os.freemem()): number {
  if (!(total > 0)) return 0;
  const used = total - free;
  return Math.max(0, Math.min(100, Math.round((used / total) * 100)));
}

type IntervalHandle = ReturnType<typeof setInterval>;

export interface MemoryMonitorOptions {
  /** How often to sample, ms. Default 2000. */
  sampleMs?: number;
  /** Rolling-average window length in samples. Default 5 (~10s at 2s cadence). */
  windowSize?: number;
  /** Injectable used-% sampler (tests). Defaults to the real `memoryUsedPercent`. */
  sampler?: () => number;
  /** Injectable timer (tests). Defaults to global setInterval. */
  setIntervalFn?: (fn: () => void, ms: number) => IntervalHandle;
  /** Injectable timer clear (tests). Defaults to global clearInterval. */
  clearIntervalFn?: (h: IntervalHandle) => void;
}

export class MemoryMonitorService {
  private readonly sampleMs: number;
  private readonly windowSize: number;
  private readonly sampler: () => number;
  private readonly setIntervalFn: (fn: () => void, ms: number) => IntervalHandle;
  private readonly clearIntervalFn: (h: IntervalHandle) => void;

  private latest = 0;
  private readonly window: number[] = [];
  private handle: IntervalHandle | null = null;

  constructor(opts: MemoryMonitorOptions = {}) {
    this.sampleMs = opts.sampleMs ?? 2000;
    this.windowSize = Math.max(1, opts.windowSize ?? 5);
    this.sampler = opts.sampler ?? (() => memoryUsedPercent());
    this.setIntervalFn = opts.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = opts.clearIntervalFn ?? ((h) => clearInterval(h));
  }

  /** Seed an initial reading and begin sampling. Idempotent. */
  start(): void {
    if (this.handle !== null) return;
    this.sample();
    const timer = this.setIntervalFn(() => this.sample(), this.sampleMs);
    // Node timers expose unref(); do not keep the event loop alive for sampling.
    (timer as any)?.unref?.();
    this.handle = timer;
  }

  private sample(): void {
    const used = this.sampler();
    this.latest = used;
    this.window.push(used);
    while (this.window.length > this.windowSize) this.window.shift();
  }

  /** Latest instantaneous used-% (0 before the first tick). */
  getPercent(): number {
    return this.latest;
  }

  /** Rolling-average used-% over the window (0 before the first tick). */
  getSmoothedPercent(): number {
    if (this.window.length === 0) return this.latest;
    const sum = this.window.reduce((a, b) => a + b, 0);
    return Math.round(sum / this.window.length);
  }

  stop(): void {
    if (this.handle !== null) {
      this.clearIntervalFn(this.handle);
      this.handle = null;
    }
  }
}
