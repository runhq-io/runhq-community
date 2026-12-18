import { describe, it, expect } from 'vitest';
import { MemoryMonitorService, memoryUsedPercent } from './MemoryMonitorService.js';

describe('memoryUsedPercent', () => {
  it('computes used% from total/free', () => {
    // 8 GB total, 2 GB free → 6 GB used → 75%.
    expect(memoryUsedPercent(8_000, 2_000)).toBe(75);
  });

  it('returns 0 when total is zero or invalid', () => {
    expect(memoryUsedPercent(0, 0)).toBe(0);
  });

  it('clamps into 0..100 (free > total from a bogus reading)', () => {
    expect(memoryUsedPercent(1000, 2000)).toBe(0);
  });
});

describe('MemoryMonitorService', () => {
  // Drive ticks manually via an injected setInterval that captures the callback.
  function makeMonitor(samples: number[], opts?: { windowSize?: number }) {
    let idx = 0;
    let tick: (() => void) | null = null;
    const svc = new MemoryMonitorService({
      windowSize: opts?.windowSize ?? 5,
      sampler: () => samples[Math.min(idx, samples.length - 1)],
      setIntervalFn: ((fn: () => void) => { tick = fn; return 0 as any; }) as any,
      clearIntervalFn: (() => {}) as any,
    });
    return {
      svc,
      // advance the sampler to the next value, then fire one interval tick
      advance() { idx++; tick?.(); },
    };
  }

  it('reports the seed reading immediately on start()', () => {
    const { svc } = makeMonitor([42]);
    svc.start();
    expect(svc.getPercent()).toBe(42);
    expect(svc.getSmoothedPercent()).toBe(42);
    svc.stop();
  });

  it('reports the latest instantaneous used% after a tick', () => {
    const { svc, advance } = makeMonitor([50, 80]);
    svc.start();
    expect(svc.getPercent()).toBe(50);
    advance();
    expect(svc.getPercent()).toBe(80);
    svc.stop();
  });

  it('smooths over the rolling window', () => {
    // Seed 60, then 20 → smoothed avg = 40.
    const { svc, advance } = makeMonitor([60, 20], { windowSize: 5 });
    svc.start();
    advance();
    expect(svc.getSmoothedPercent()).toBe(40);
    svc.stop();
  });

  it('drops samples outside the rolling window', () => {
    // window=2; samples 100, 100, 0, 0 → after four readings the window holds [0,0].
    const { svc, advance } = makeMonitor([100, 100, 0, 0], { windowSize: 2 });
    svc.start();       // seed 100 → window [100]
    advance();         // 100 → [100,100]
    advance();         // 0   → [100,0]
    advance();         // 0   → [0,0]
    expect(svc.getSmoothedPercent()).toBe(0);
    svc.stop();
  });
});
