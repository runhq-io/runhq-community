import { describe, it, expect } from 'vitest';
import { CpuMonitorService, cpuBusyPercent } from './CpuMonitorService.js';

describe('cpuBusyPercent', () => {
  it('computes busy% from the idle/total delta', () => {
    // Between snapshots: total advanced 100 ticks, idle advanced 30 → 70% busy.
    const prev = { total: 1000, idle: 500 };
    const cur = { total: 1100, idle: 530 };
    expect(cpuBusyPercent(prev, cur, 0)).toBe(70);
  });

  it('returns the fallback when no time elapsed (no delta)', () => {
    const snap = { total: 1000, idle: 500 };
    expect(cpuBusyPercent(snap, snap, 42)).toBe(42);
  });

  it('clamps to 0..100', () => {
    // idle grew more than total (clock skew) → clamp to 0, not negative.
    expect(cpuBusyPercent({ total: 1000, idle: 500 }, { total: 1010, idle: 520 }, 0)).toBe(0);
  });
});

describe('CpuMonitorService', () => {
  // Drive ticks manually via an injected setInterval that captures the callback.
  function makeMonitor(samples: Array<{ total: number; idle: number }>, opts?: { windowSize?: number }) {
    let idx = 0;
    let tick: (() => void) | null = null;
    const svc = new CpuMonitorService({
      windowSize: opts?.windowSize ?? 5,
      sampler: () => samples[Math.min(idx, samples.length - 1)],
      setIntervalFn: ((fn: () => void) => { tick = fn; return 0 as any; }) as any,
      clearIntervalFn: (() => {}) as any,
    });
    return {
      svc,
      // advance the sampler to the next snapshot, then fire one interval tick
      advance() { idx++; tick?.(); },
    };
  }

  it('reports the latest instantaneous busy% after a tick', () => {
    // baseline {0,0}; first busy sample 70% (total+100, idle+30)
    const { svc, advance } = makeMonitor([
      { total: 0, idle: 0 },
      { total: 100, idle: 30 },
    ]);
    svc.start();
    expect(svc.getPercent()).toBe(0); // no delta yet
    advance();
    expect(svc.getPercent()).toBe(70);
    svc.stop();
  });

  it('smooths over the rolling window', () => {
    // Deltas per tick: 80%, then 20% → smoothed avg = 50%.
    const { svc, advance } = makeMonitor([
      { total: 0, idle: 0 },
      { total: 100, idle: 20 },   // +100 total, +20 idle → 80% busy
      { total: 200, idle: 100 },  // +100 total, +80 idle → 20% busy
    ], { windowSize: 5 });
    svc.start();
    advance(); // 80
    advance(); // 20
    expect(svc.getSmoothedPercent()).toBe(50);
    svc.stop();
  });
});
