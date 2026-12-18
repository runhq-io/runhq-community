import os from 'os';

/**
 * CpuMonitorService — a background sampler that keeps a smoothed reading of the
 * box's CPU busy-%, independent of any HTTP request.
 *
 * WHY this exists separately from the `/api/system-usage` endpoint: that
 * endpoint only advances its CPU delta when a client polls it (~every 5s). The
 * CPU admission queue must be able to measure load even when NOBODY is watching
 * — precisely the widget-flood case that motivates the queue. So we sample on a
 * self-owned timer and expose both the latest instantaneous value and a short
 * rolling average (which kills single-sample noise so the admission gate does
 * not thrash on a one-off spike or dip).
 */

export interface CpuTotals {
  total: number;
  idle: number;
}

/** Sum per-core CPU time counters into a single {total, idle} snapshot. */
export function readCpuTotals(): CpuTotals {
  const cpus = os.cpus();
  return cpus.reduce<CpuTotals>(
    (acc, cpu) => {
      const total = (Object.values(cpu.times) as number[]).reduce((a, b) => a + b, 0);
      return { total: acc.total + total, idle: acc.idle + cpu.times.idle };
    },
    { total: 0, idle: 0 },
  );
}

/**
 * Busy-% between two cumulative snapshots. Returns `fallback` when no time has
 * elapsed (identical snapshots), and clamps into 0..100 so clock skew or
 * counter resets can never produce a nonsensical reading.
 */
export function cpuBusyPercent(prev: CpuTotals, cur: CpuTotals, fallback: number): number {
  const totalDelta = cur.total - prev.total;
  const idleDelta = cur.idle - prev.idle;
  if (totalDelta <= 0) return fallback;
  const busy = Math.round(100 - (idleDelta / totalDelta) * 100);
  return Math.max(0, Math.min(100, busy));
}

type IntervalHandle = ReturnType<typeof setInterval>;

export interface CpuMonitorOptions {
  /** How often to sample, ms. Default 2000. */
  sampleMs?: number;
  /** Rolling-average window length in samples. Default 5 (~10s at 2s cadence). */
  windowSize?: number;
  /** Injectable CPU sampler (tests). Defaults to the real `readCpuTotals`. */
  sampler?: () => CpuTotals;
  /** Injectable timer (tests). Defaults to global setInterval. */
  setIntervalFn?: (fn: () => void, ms: number) => IntervalHandle;
  /** Injectable timer clear (tests). Defaults to global clearInterval. */
  clearIntervalFn?: (h: IntervalHandle) => void;
}

export class CpuMonitorService {
  private readonly sampleMs: number;
  private readonly windowSize: number;
  private readonly sampler: () => CpuTotals;
  private readonly setIntervalFn: (fn: () => void, ms: number) => IntervalHandle;
  private readonly clearIntervalFn: (h: IntervalHandle) => void;

  private prev: CpuTotals | null = null;
  private latest = 0;
  private readonly window: number[] = [];
  private handle: IntervalHandle | null = null;

  constructor(opts: CpuMonitorOptions = {}) {
    this.sampleMs = opts.sampleMs ?? 2000;
    this.windowSize = Math.max(1, opts.windowSize ?? 5);
    this.sampler = opts.sampler ?? readCpuTotals;
    this.setIntervalFn = opts.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn = opts.clearIntervalFn ?? ((h) => clearInterval(h));
  }

  /** Seed a baseline and begin sampling. Idempotent. */
  start(): void {
    if (this.handle !== null) return;
    this.prev = this.sampler();
    const timer = this.setIntervalFn(() => this.sample(), this.sampleMs);
    // Node timers expose unref(); do not keep the event loop alive for sampling.
    (timer as any)?.unref?.();
    this.handle = timer;
  }

  private sample(): void {
    const cur = this.sampler();
    const busy = this.prev ? cpuBusyPercent(this.prev, cur, this.latest) : this.latest;
    this.prev = cur;
    this.latest = busy;
    this.window.push(busy);
    while (this.window.length > this.windowSize) this.window.shift();
  }

  /** Latest instantaneous busy-% (0 before the first tick). */
  getPercent(): number {
    return this.latest;
  }

  /** Rolling-average busy-% over the window (0 before the first tick). */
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
