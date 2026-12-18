import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { createPrPreviewRoutes } from './pr-preview.js';

const STATE = {
  projectId: 'proj_1', jobId: 'job_1', branch: 'session/job_1/ticket-deadbeef',
  status: 'ready', port: 3101, error: null, logTail: null, terminalSessionIds: ['terminal-1'],
};

function setup(svcOverrides: Record<string, unknown> = {}) {
  const prPreviewService = {
    getState: vi.fn(() => STATE),
    start: vi.fn(async () => ({ ok: true, state: { ...STATE, status: 'preparing' } })),
    stop: vi.fn(),
    stopIfCurrent: vi.fn(() => true),
    ...svcOverrides,
  };
  const app = new Hono();
  app.route('/api', createPrPreviewRoutes({
    config: { serverId: 'srv_1', authMode: 'none' },
    roleService: undefined,
    prPreviewService,
  } as any));
  return { app, prPreviewService };
}

describe('pr-preview routes', () => {
  it('GET /projects/:id/pr-preview returns the current state', async () => {
    const { app } = setup();
    const res = await app.request('/api/projects/proj_1/pr-preview');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true, data: STATE });
  });

  it('GET returns null data when no preview is active', async () => {
    const { app } = setup({ getState: vi.fn(() => null) });
    const res = await app.request('/api/projects/proj_1/pr-preview');
    await expect(res.json()).resolves.toEqual({ success: true, data: null });
  });

  it('POST start kicks the service and returns the preparing state', async () => {
    const { app, prPreviewService } = setup();
    const res = await app.request('/api/projects/proj_1/pr-preview/start', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: STATE.branch }),
    });
    expect(res.status).toBe(200);
    // No auth middleware in this harness → no actor to attribute.
    expect(prPreviewService.start).toHaveBeenCalledWith('proj_1', STATE.branch, { startedBy: undefined });
    const body = await res.json();
    expect(body.data.status).toBe('preparing');
  });

  it('POST start maps service error codes to 4xx', async () => {
    const { app } = setup({ start: vi.fn(async () => ({ ok: false, code: 'no_start_command', error: 'nope' })) });
    const res = await app.request('/api/projects/proj_1/pr-preview/start', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'b' }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ success: false, code: 'no_start_command' });
  });

  it('POST start rejects a missing branch (400)', async () => {
    const { app } = setup();
    const res = await app.request('/api/projects/proj_1/pr-preview/start', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    });
    expect(res.status).toBe(400);
  });

  it('POST stop stops the service', async () => {
    const { app, prPreviewService } = setup();
    const res = await app.request('/api/projects/proj_1/pr-preview/stop', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(prPreviewService.stop).toHaveBeenCalled();
  });

  it('returns 503 when the service is not wired', async () => {
    const app = new Hono();
    app.route('/api', createPrPreviewRoutes({ config: { serverId: 'srv_1', authMode: 'none' }, roleService: undefined } as any));
    const res = await app.request('/api/projects/proj_1/pr-preview');
    expect(res.status).toBe(503);
  });
});

describe('POST /pr-preview/stop — scoped to the preview the caller means', () => {
  it('stops only when (projectId, branch) still holds the workspace slot', async () => {
    // Someone else took the slot between render and click: nothing is stopped,
    // and the unconditional stop() must NOT be used as a fallback — that would
    // kill their preview, the exact silent teardown this feature prevents.
    const { app, prPreviewService } = setup({ stopIfCurrent: vi.fn(() => false) });
    const res = await app.request('/api/projects/proj_1/pr-preview/stop', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'feature-a' }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true, data: { stopped: false, state: STATE } });
    expect(prPreviewService.stopIfCurrent).toHaveBeenCalledWith('proj_1', 'feature-a', 'manual', undefined);
    expect(prPreviewService.stop).not.toHaveBeenCalled();
  });

  it('reports stopped:true when the branch did still hold the slot', async () => {
    const { app } = setup({ stopIfCurrent: vi.fn(() => true) });
    const res = await app.request('/api/projects/proj_1/pr-preview/stop', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'feature-a' }),
    });
    // state is the LIVE slot, not null: in slot mode a stop synchronously
    // restores the main occupant, and null would tell a reconnecting client the
    // project has no preview when it already does.
    await expect(res.json()).resolves.toEqual({ success: true, data: { stopped: true, state: STATE } });
  });

  it('hands back the live slot when it refuses, so the caller can self-correct', async () => {
    // The caller asked to stop something it believed was its own, so its view is
    // stale. Returning the real occupant is what lets the UI explain the no-op
    // instead of leaving a button that appeared to do nothing.
    const { app } = setup({ stopIfCurrent: vi.fn(() => false) });
    const res = await app.request('/api/projects/proj_1/pr-preview/stop', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'feature-a' }),
    });
    const body = await res.json();
    expect(body.data.stopped).toBe(false);
    expect(body.data.state).toEqual(STATE);
  });

  it('force stops whatever holds the slot, bypassing the identity check', async () => {
    // The deliberate override behind a refused stop. Uses the unconditional
    // stop, never stopIfCurrent — the whole point is that it is not ours.
    const { app, prPreviewService } = setup({ stopIfCurrent: vi.fn(() => false) });
    const res = await app.request('/api/projects/proj_1/pr-preview/stop', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'feature-a', force: true }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true, data: { stopped: true, state: STATE } });
    // Slots are per-project now, so force is scoped to the project in the URL
    // rather than "whatever holds the one workspace-wide slot".
    expect(prPreviewService.stop).toHaveBeenCalledWith('proj_1', 'manual', undefined);
    expect(prPreviewService.stopIfCurrent).not.toHaveBeenCalled();
  });

  it('ignores a non-boolean force so it cannot be tripped by a stray value', async () => {
    const { app, prPreviewService } = setup({ stopIfCurrent: vi.fn(() => true) });
    await app.request('/api/projects/proj_1/pr-preview/stop', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'feature-a', force: 'yes' }),
    });
    expect(prPreviewService.stopIfCurrent).toHaveBeenCalled();
    expect(prPreviewService.stop).not.toHaveBeenCalled();
  });

  it('falls back to an unconditional stop when no branch is sent (older client)', async () => {
    const { app, prPreviewService } = setup({ stopIfCurrent: vi.fn(() => true) });
    const res = await app.request('/api/projects/proj_1/pr-preview/stop', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(prPreviewService.stop).toHaveBeenCalled();
    expect(prPreviewService.stopIfCurrent).not.toHaveBeenCalled();
  });
});

describe('actor attribution + "notify me when free" watches', () => {
  const OCCUPANT = {
    projectId: 'proj_1', jobId: 'job_occ', branch: 'feature-occ',
    startedByUserId: 'user_occ', startedByName: 'Occupant', startedAt: 12345,
  };
  function authedSetup(overrides: Record<string, unknown> = {}, notifierOverrides: Record<string, unknown> = {}) {
    const prPreviewService = {
      getState: vi.fn(() => STATE),
      start: vi.fn(async () => ({ ok: true, state: { ...STATE, status: 'preparing' } })),
      stop: vi.fn(),
      stopIfCurrent: vi.fn(() => true),
      hasWorktreeOccupant: vi.fn(() => true),
      currentWorktreeOccupant: vi.fn(() => OCCUPANT),
      emitWatchersChanged: vi.fn(),
      ...overrides,
    };
    const previewNotificationService = {
      watch: vi.fn(() => ({ created: true })),
      unwatch: vi.fn(),
      isWatching: vi.fn(() => false),
      watchCount: vi.fn(() => 2),
      watchList: vi.fn(() => []),
      previewWaiting: vi.fn(),
      ...notifierOverrides,
    };
    // Typed like the real app — an untyped Hono makes c.set(...) resolve its
    // key type to `never` and the whole package stops type-checking.
    const app = new Hono<{ Variables: import('./deps.js').Variables }>();
    // Simulate the real auth middleware: routes read the actor off context.
    app.use('*', async (c, next) => {
      c.set('userId', 'user_1');
      c.set('userName', 'Alice');
      c.set('userEmail', 'alice@example.com');
      await next();
    });
    app.route('/api', createPrPreviewRoutes({
      config: { serverId: 'srv_1', authMode: 'none' },
      roleService: undefined,
      prPreviewService,
      previewNotificationService,
    } as any));
    return { app, prPreviewService, previewNotificationService };
  }

  it('start attributes the preview to the authenticated user', async () => {
    const { app, prPreviewService } = authedSetup();
    await app.request('/api/projects/proj_1/pr-preview/start', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: STATE.branch }),
    });
    expect(prPreviewService.start).toHaveBeenCalledWith('proj_1', STATE.branch, {
      startedBy: { userId: 'user_1', name: 'Alice' },
    });
  });

  it('stop carries the actor so the freed ping can skip its own cause', async () => {
    const { app, prPreviewService } = authedSetup();
    await app.request('/api/projects/proj_1/pr-preview/stop', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ branch: 'feature-a' }),
    });
    expect(prPreviewService.stopIfCurrent).toHaveBeenCalledWith(
      'proj_1', 'feature-a', 'manual', { userId: 'user_1', name: 'Alice' },
    );
  });

  it('POST watch registers the caller while a worktree preview is running', async () => {
    const { app, previewNotificationService } = authedSetup();
    const res = await app.request('/api/projects/proj_1/pr-preview/watch', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jobId: 'job_7' }),
    });
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true, data: { watching: true, alreadyFree: false } });
    expect(previewNotificationService.watch).toHaveBeenCalledWith('user_1', 'proj_1', 'job_7', 'Alice');
  });

  it('POST watch reports alreadyFree instead of parking a watch that cannot fire', async () => {
    const { app, previewNotificationService } = authedSetup({ currentWorktreeOccupant: vi.fn(() => null) });
    const res = await app.request('/api/projects/proj_1/pr-preview/watch', { method: 'POST' });
    await expect(res.json()).resolves.toEqual({ success: true, data: { watching: false, alreadyFree: true } });
    expect(previewNotificationService.watch).not.toHaveBeenCalled();
  });

  it('a NEW watch pings the occupant’s starter with the watcher’s name and queue size', async () => {
    const { app, previewNotificationService, prPreviewService } = authedSetup();
    await app.request('/api/projects/proj_1/pr-preview/watch', { method: 'POST' });
    expect(previewNotificationService.previewWaiting).toHaveBeenCalledWith({
      userId: 'user_occ',
      watcherUserId: 'user_1',
      watcherName: 'Alice',
      occupancyKey: 'job_occ#12345',
      count: 2,
      projectId: 'proj_1',
      jobId: 'job_occ',
      branch: 'feature-occ',
    });
    // the queue size rides state payloads — onlookers refresh
    expect(prPreviewService.emitWatchersChanged).toHaveBeenCalled();
  });

  it('a RE-POINTED watch does not re-ping the occupant', async () => {
    const { app, previewNotificationService } = authedSetup({}, { watch: vi.fn(() => ({ created: false })) });
    await app.request('/api/projects/proj_1/pr-preview/watch', { method: 'POST' });
    expect(previewNotificationService.previewWaiting).not.toHaveBeenCalled();
  });

  it('never pings the occupant about themselves watching', async () => {
    const { app, previewNotificationService } = authedSetup({
      currentWorktreeOccupant: vi.fn(() => ({ ...OCCUPANT, startedByUserId: 'user_1' })),
    });
    await app.request('/api/projects/proj_1/pr-preview/watch', { method: 'POST' });
    expect(previewNotificationService.previewWaiting).not.toHaveBeenCalled();
  });

  it('GET watch reflects the caller’s registration; DELETE removes it', async () => {
    const { app, previewNotificationService } = authedSetup({}, { isWatching: vi.fn(() => true) });
    const got = await app.request('/api/projects/proj_1/pr-preview/watch');
    await expect(got.json()).resolves.toEqual({ success: true, data: { watching: true } });

    const del = await app.request('/api/projects/proj_1/pr-preview/watch', { method: 'DELETE' });
    await expect(del.json()).resolves.toEqual({ success: true, data: { watching: false } });
    expect(previewNotificationService.unwatch).toHaveBeenCalledWith('user_1');
  });

  it('watch routes 503 when the notification service is not wired', async () => {
    const app = new Hono();
    app.route('/api', createPrPreviewRoutes({
      config: { serverId: 'srv_1', authMode: 'none' },
      roleService: undefined,
      prPreviewService: { getState: vi.fn(() => STATE) },
    } as any));
    const res = await app.request('/api/projects/proj_1/pr-preview/watch', { method: 'POST' });
    expect(res.status).toBe(503);
  });
});

describe('slot mode — main occupant routes', () => {
  function slotSetup(overrides: Record<string, unknown> = {}) {
    const prPreviewService = {
      getState: vi.fn(() => STATE),
      start: vi.fn(async () => ({ ok: true, state: STATE })),
      stop: vi.fn(),
      stopIfCurrent: vi.fn(() => true),
      startMain: vi.fn(async () => ({ ok: true, state: { ...STATE, occupantKind: 'main', jobId: null, branch: null } })),
      stopMain: vi.fn(),
      ...overrides,
    };
    const app = new Hono();
    app.route('/api', createPrPreviewRoutes({
      config: { serverId: 'srv_1', authMode: 'none' },
      roleService: undefined,
      prPreviewService,
    } as any));
    return { app, prPreviewService };
  }

  it('POST main/start puts the main checkout in the slot', async () => {
    const { app, prPreviewService } = slotSetup();
    const res = await app.request('/api/projects/proj_1/preview-slot/main/start', { method: 'POST' });
    expect(res.status).toBe(200);
    // Second arg is the acting user — undefined in this unauthed harness.
    expect(prPreviewService.startMain).toHaveBeenCalledWith('proj_1', undefined);
    const body = await res.json();
    expect(body.data.occupantKind).toBe('main');
  });

  it('POST main/start maps a missing project to 404 and other codes to 409', async () => {
    const missing = slotSetup({ startMain: vi.fn(async () => ({ ok: false, code: 'project_not_found', error: 'nope' })) });
    expect((await missing.app.request('/api/projects/proj_1/preview-slot/main/start', { method: 'POST' })).status).toBe(404);

    const noCmd = slotSetup({ startMain: vi.fn(async () => ({ ok: false, code: 'no_start_command', error: 'nope' })) });
    expect((await noCmd.app.request('/api/projects/proj_1/preview-slot/main/start', { method: 'POST' })).status).toBe(409);
  });

  it('POST main/stop suppresses restore for that project', async () => {
    const { app, prPreviewService } = slotSetup();
    const res = await app.request('/api/projects/proj_1/preview-slot/main/stop', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(prPreviewService.stopMain).toHaveBeenCalledWith('proj_1');
  });

  it('returns 503 when the service is not wired', async () => {
    const app = new Hono();
    app.route('/api', createPrPreviewRoutes({ config: { serverId: 'srv_1', authMode: 'none' }, roleService: undefined } as any));
    const res = await app.request('/api/projects/proj_1/preview-slot/main/start', { method: 'POST' });
    expect(res.status).toBe(503);
  });
});
