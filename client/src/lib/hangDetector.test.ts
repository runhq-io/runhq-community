// The watchdog's judgement, driven by hand: which silences are a hang, which
// are a hidden tab or a sleeping laptop, and what the two reports say.
import { describe, it, expect, vi } from 'vitest';
import { createHangDetector, type Heartbeat, type DiagnosticTransport } from './hangDetector';

const transport: DiagnosticTransport = { url: 'https://ws.example/api/logs/client', headers: { Authorization: 'Bearer t' } };

function rig(opts: { hangThresholdMs?: number; maxReportsPerMinute?: number } = {}) {
  let clock = 100_000;
  const send = vi.fn();
  const detector = createHangDetector({
    hangThresholdMs: opts.hangThresholdMs ?? 2000,
    maxReportsPerMinute: opts.maxReportsPerMinute,
    now: () => clock,
    send,
  });
  const beat = (over: Partial<Heartbeat> = {}) => detector.beat({
    at: clock,
    visibility: 'visible',
    drag: null,
    route: '/server/ws-1/project/p-1/jobs/job-1',
    userAgent: 'TestBrowser/1.0',
    transport,
    ...over,
  });
  /** Let `ms` pass with the detector's own timer ticking every 250 ms, like the worker's. */
  const tick = (ms: number) => {
    const end = clock + ms;
    while (clock < end) { clock = Math.min(clock + 250, end); detector.check(); }
  };
  return { send, beat, tick, now: () => clock };
}

describe('createHangDetector', () => {
  it('stays quiet while heartbeats keep coming', () => {
    const r = rig();
    for (let i = 0; i < 40; i++) { r.beat(); r.tick(500); }
    expect(r.send).not.toHaveBeenCalled();
  });

  it('reports a hang once the main thread has been silent past the threshold, with the drag in flight', () => {
    const r = rig({ hangThresholdMs: 2000 });
    const drag = { phase: 'dragging' as const, source: 'li.cursor-grab "evaluate agent chat"', sinceStartMs: 400 };
    r.beat({ drag });
    const lastAlive = r.now();
    r.tick(1750);
    expect(r.send).not.toHaveBeenCalled();
    r.tick(500);
    expect(r.send).toHaveBeenCalledTimes(1);
    const [report, to] = r.send.mock.calls[0];
    expect(to).toBe(transport);
    expect(report).toEqual({
      phase: 'hung',
      unresponsiveMs: 2000,
      drag,
      route: '/server/ws-1/project/p-1/jobs/job-1',
      userAgent: 'TestBrowser/1.0',
      lastAliveAt: lastAlive,
    });
    // Still hung: one report per hang, not one per tick.
    r.tick(10_000);
    expect(r.send).toHaveBeenCalledTimes(1);
  });

  it('reports the recovery with the whole gap when the next heartbeat arrives', () => {
    const r = rig({ hangThresholdMs: 2000 });
    r.beat();
    const lastAlive = r.now();
    r.tick(5300);
    expect(r.send).toHaveBeenCalledTimes(1);
    r.beat();
    expect(r.send).toHaveBeenCalledTimes(2);
    expect(r.send.mock.calls[1][0]).toMatchObject({ phase: 'recovered', unresponsiveMs: 5300, lastAliveAt: lastAlive });
    // And the next silence is a new hang.
    r.tick(2500);
    expect(r.send).toHaveBeenCalledTimes(3);
    expect(r.send.mock.calls[2][0].phase).toBe('hung');
  });

  it('does not mistake a hidden tab for a hang — browsers throttle its timers', () => {
    const r = rig();
    r.beat({ visibility: 'hidden' });
    r.tick(120_000);
    expect(r.send).not.toHaveBeenCalled();
    // Back in the foreground the watch resumes.
    r.beat({ visibility: 'visible' });
    r.tick(2500);
    expect(r.send).toHaveBeenCalledTimes(1);
  });

  it('does not mistake a suspended process (sleep, frozen tab) for a hang — its own timer skipped too', () => {
    const send = vi.fn();
    let t = 100_000;
    const d = createHangDetector({ hangThresholdMs: 2000, now: () => t, send });
    d.beat({ at: t, visibility: 'visible', drag: null, route: '/', userAgent: 'ua', transport });
    // The laptop lid closes: nothing runs for a minute, then both threads wake.
    t += 60_000;
    d.check();
    expect(send).not.toHaveBeenCalled();
    // Once awake, a genuine silence counts from the wake-up, not from before the sleep.
    t += 1000; d.check();
    expect(send).not.toHaveBeenCalled();
    t += 1250; d.check();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({ phase: 'hung', unresponsiveMs: 2250 });
  });

  it('holds its tongue with no workspace to report to, and still tracks the hang', () => {
    const r = rig();
    r.beat({ transport: null });
    r.tick(3000);
    r.beat({ transport: null });
    expect(r.send).not.toHaveBeenCalled();
  });

  it('caps hang reports per rolling minute', () => {
    const r = rig({ hangThresholdMs: 1000, maxReportsPerMinute: 2 });
    for (let i = 0; i < 4; i++) { r.beat(); r.tick(1250); }
    // 4 hangs, 2 reported (+ their recoveries).
    const phases = r.send.mock.calls.map((c) => c[0].phase);
    expect(phases).toEqual(['hung', 'recovered', 'hung', 'recovered']);
    // A minute of health later the cap has rolled and the next hang is reported.
    for (let i = 0; i < 130; i++) { r.beat(); r.tick(500); }
    r.beat();
    r.tick(1250);
    expect(r.send.mock.calls.filter((c) => c[0].phase === 'hung')).toHaveLength(3);
  });
});
