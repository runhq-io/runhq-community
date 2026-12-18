// POST /logs/client — the client's diagnostics (long frames, main-thread
// hangs) landing in the workspace log: what is accepted, how it is bounded,
// and what the log row ends up saying.
import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { createLogRoutes, parseClientLongFrameReport, parseClientMainThreadHangReport, MAX_CLIENT_DIAGNOSTIC_BYTES } from './logs.js';
import type { RouteDeps, Variables } from './deps.js';

function makeApp(opts: { withLogService?: boolean } = {}) {
  const logService = { warn: vi.fn(), list: vi.fn(() => []) };
  const deps = {
    config: { authMode: 'none', serverId: 'ws', dataDir: '/nonexistent' } as never,
    roleService: {} as never,
    logService: opts.withLogService === false ? undefined : logService,
  } as unknown as RouteDeps & { logService?: never };
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => { c.set('userId', 'u-1'); c.set('userName', 'Admin'); await next(); });
  app.route('', createLogRoutes(deps as never));
  return { app, logService };
}

const report = {
  duration: 2345.6,
  blockingDuration: 2295,
  renderStartOffset: 2200,
  styleAndLayoutStartOffset: 2250,
  firstUIEventOffset: 4,
  scripts: [
    { invoker: 'HTMLLIElement.ondragover', invokerType: 'event-listener', sourceURL: 'https://app.example.com/assets/index.js', sourceFunctionName: 'L', sourceCharPosition: 4242, duration: 2100, forcedStyleAndLayoutDuration: 1900, pauseDuration: 0 },
  ],
  drag: { phase: 'dragging', source: 'li.cursor-grab "evaluate agent chat"', sinceStartMs: 800 },
  route: '/server/ws/project/p/jobs/j',
  userAgent: 'Chrome/140',
  at: 1_758_000_000_000,
};

const hang = {
  phase: 'hung',
  unresponsiveMs: 2250,
  drag: { phase: 'dragging', source: 'li.cursor-grab "evaluate agent chat"', sinceStartMs: 400 },
  route: '/server/ws/project/p/jobs/j',
  userAgent: 'Chrome/152',
  lastAliveAt: 1_758_000_000_000,
};

const post = (app: Hono<{ Variables: Variables }>, body: unknown) =>
  app.request('/logs/client', { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) });

describe('POST /logs/client', () => {
  it('persists a long-frame report as a browser warning naming the stall and the drag', async () => {
    const { app, logService } = makeApp();
    const res = await post(app, { kind: 'long-frame', report });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(logService.warn).toHaveBeenCalledTimes(1);
    const [category, message, details] = logService.warn.mock.calls[0];
    expect(category).toBe('browser');
    expect(message).toBe('Client long frame 2346 ms (dragging: li.cursor-grab "evaluate agent chat")');
    expect(details).toEqual({ ...report, userId: 'u-1', userName: 'Admin' });
  });

  it('names no drag when the stall had none', async () => {
    const { app, logService } = makeApp();
    await post(app, { kind: 'long-frame', report: { ...report, drag: null } });
    expect(logService.warn.mock.calls[0][1]).toBe('Client long frame 2346 ms');
  });

  it('persists a main-thread hang as a browser warning saying how long, and what was being dragged', async () => {
    const { app, logService } = makeApp();
    expect((await post(app, { kind: 'main-thread-hang', report: hang })).status).toBe(200);
    const [category, message, details] = logService.warn.mock.calls[0];
    expect(category).toBe('browser');
    expect(message).toBe('Client main thread unresponsive for 2250 ms and counting (dragging: li.cursor-grab "evaluate agent chat")');
    expect(details).toEqual({ ...hang, userId: 'u-1', userName: 'Admin' });
  });

  it('persists the recovery with the whole gap', async () => {
    const { app, logService } = makeApp();
    await post(app, { kind: 'main-thread-hang', report: { ...hang, phase: 'recovered', unresponsiveMs: 5300, drag: null } });
    expect(logService.warn.mock.calls[0][1]).toBe('Client main thread recovered after 5300 ms');
  });

  it('rejects unknown kinds, malformed JSON and reports without a duration', async () => {
    const { app, logService } = makeApp();
    expect((await post(app, { kind: 'heap-snapshot', report })).status).toBe(400);
    expect((await post(app, '{not json')).status).toBe(400);
    expect((await post(app, { kind: 'long-frame', report: { scripts: [] } })).status).toBe(400);
    expect((await post(app, { kind: 'long-frame', report: 'nope' })).status).toBe(400);
    expect((await post(app, { kind: 'main-thread-hang', report: { ...hang, phase: 'sleeping' } })).status).toBe(400);
    expect((await post(app, { kind: 'main-thread-hang', report: { ...hang, unresponsiveMs: 'ages' } })).status).toBe(400);
    expect(logService.warn).not.toHaveBeenCalled();
  });

  it('refuses oversized bodies before parsing them', async () => {
    const { app, logService } = makeApp();
    const huge = { kind: 'long-frame', report: { ...report, userAgent: 'x'.repeat(MAX_CLIENT_DIAGNOSTIC_BYTES) } };
    expect((await post(app, huge)).status).toBe(413);
    expect(logService.warn).not.toHaveBeenCalled();
  });

  it('503s without a log service', async () => {
    const { app } = makeApp({ withLogService: false });
    expect((await post(app, { kind: 'long-frame', report })).status).toBe(503);
  });
});

describe('parseClientLongFrameReport', () => {
  it('bounds every field: caps scripts, truncates strings, coerces bad numbers, drops an unknown drag phase', () => {
    const parsed = parseClientLongFrameReport({
      duration: 1200,
      blockingDuration: 'lots',
      renderStartOffset: undefined,
      scripts: Array.from({ length: 30 }, (_, i) => ({ invoker: `s${i}`, duration: i, sourceURL: 'u'.repeat(5000) })),
      drag: { phase: 'hovering', source: 'x' },
      route: 'r'.repeat(5000),
      userAgent: 42,
      at: NaN,
    });
    expect(parsed).not.toBeNull();
    expect(parsed!.scripts).toHaveLength(12);
    expect(parsed!.scripts[0]).toEqual({ invoker: 's0', invokerType: '', sourceURL: 'u'.repeat(1024), sourceFunctionName: '', sourceCharPosition: -1, duration: 0, forcedStyleAndLayoutDuration: 0, pauseDuration: 0 });
    expect(parsed!.blockingDuration).toBe(0);
    expect(parsed!.renderStartOffset).toBeNull();
    expect(parsed!.drag).toBeNull();
    expect(parsed!.route).toHaveLength(1024);
    expect(parsed!.userAgent).toBe('');
    expect(Number.isFinite(parsed!.at)).toBe(true);
  });

  it('keeps a well-formed report intact', () => {
    expect(parseClientLongFrameReport(report)).toEqual(report);
  });
});

describe('parseClientMainThreadHangReport', () => {
  it('bounds every field and drops an unknown drag phase', () => {
    const parsed = parseClientMainThreadHangReport({
      phase: 'hung',
      unresponsiveMs: 3000.4,
      drag: { phase: 'hovering', source: 'x' },
      route: 'r'.repeat(5000),
      userAgent: 42,
      lastAliveAt: NaN,
    });
    expect(parsed).toMatchObject({ phase: 'hung', unresponsiveMs: 3000.4, drag: null, route: 'r'.repeat(1024), userAgent: '' });
    // An unusable "last alive" stamp is reconstructed from the gap rather than dropped or faked as now.
    expect(parsed!.lastAliveAt).toBeCloseTo(Date.now() - 3000.4, -3);
  });

  it('keeps a well-formed report intact', () => {
    expect(parseClientMainThreadHangReport(hang)).toEqual(hang);
  });
});
