/**
 * POST /tanks/:id/preview/ai-setup — resolves the requested CLI **kind**
 * (Claude Code / Codex, via `coderKinds()`), then runs
 * `PreviewCommandSetupService.setup()` (Task 4's propose→verify→revise loop)
 * and returns its result. GET /tanks/:id/preview/coder-kinds exposes the two
 * kinds + their login state so the client can render the picker.
 *
 * The picker is kind-based, not agent-based: `runHeadlessCoder` only ever
 * looks at `run.kind`, and login is a per-KIND credential file — so this
 * route must work identically whether the project has any coder agent
 * entities or not (`coderKinds` is agent-independent, see
 * `coderResolver.listKinds()`).
 *
 * Mirrors the lightweight `createTankRoutes(...)`-direct harness used by
 * `pr-preview.test.ts` (a bare Hono app mounting the sub-router with stubbed
 * deps) rather than the full `createHttpServer` + real-DB harness used by
 * `tanks.delete.test.ts` — nothing here needs a real project store or role
 * service, only the collaborators this route actually touches.
 */
import { describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import { createTankRoutes } from './tanks.js';

interface SetupOpts {
  setup?: ReturnType<typeof vi.fn>;
  isRunning?: (projectId: string) => boolean;
  /** `coderResolver.listKinds()` shape. Defaults to both kinds logged in. */
  coderKinds?: () => Array<{ kind: 'claude' | 'codex'; label: string; loggedIn: boolean }>;
  project?: Record<string, unknown> | null;
}

const BOTH_LOGGED_IN = () => [
  { kind: 'claude' as const, label: 'Claude Code', loggedIn: true },
  { kind: 'codex' as const, label: 'Codex', loggedIn: true },
];

function makeApp(opts: SetupOpts = {}) {
  const previewCommandSetup = {
    setup: opts.setup ?? vi.fn(async () => ({ ok: true, setupCommand: null, startCommands: [], rounds: 1 })),
    isRunning: opts.isRunning ?? (() => false),
  };
  const coderKinds = opts.coderKinds ?? BOTH_LOGGED_IN;
  const project = opts.project === undefined
    ? { id: 'p1', startingFolder: '/proj', github: { defaultBranch: 'main' } }
    : opts.project;
  const projectService = {
    get: vi.fn((id: string) => (project && project.id === id ? project : null)),
  };
  const pushPreviewSetupProgress = vi.fn();

  const app = new Hono();
  app.route('/api', createTankRoutes({
    config: { serverId: 'srv_1', authMode: 'none' },
    roleService: undefined,
    projectService,
    previewCommandSetup,
    coderKinds,
    pushPreviewSetupProgress,
  } as any));
  return { app, previewCommandSetup, projectService, pushPreviewSetupProgress };
}

describe('POST /tanks/:id/preview/ai-setup', () => {
  it('resolves the requested kind, runs setup, returns the result', async () => {
    const setup = vi.fn(async () => ({ ok: true, setupCommand: 'pnpm i', startCommands: [{ name: 'dev', command: 'x --port $PORT' }], rounds: 1 }));
    const { app } = makeApp({ setup });
    const res = await app.request('/api/tanks/p1/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'claude' }),
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.ok).toBe(true);
    expect(setup).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', kind: 'claude', baseBranch: 'main' }));
  });

  it("starts from the project's base branch override, not the repo's GitHub default", async () => {
    const setup = vi.fn(async () => ({ ok: true, setupCommand: null, startCommands: [], rounds: 1 }));
    const { app } = makeApp({
      setup,
      project: { id: 'p1', startingFolder: '/proj', baseBranch: 'main', github: { defaultBranch: 'master' } },
    });
    await app.request('/api/tanks/p1/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'claude' }),
    });
    expect(setup).toHaveBeenCalledWith(expect.objectContaining({ baseBranch: 'main' }));
  });

  it('400 when the explicit kind is not logged in — never boots a worktree', async () => {
    const { app, previewCommandSetup } = makeApp({
      coderKinds: () => [
        { kind: 'claude', label: 'Claude Code', loggedIn: true },
        { kind: 'codex', label: 'Codex', loggedIn: false },
      ],
    });
    const res = await app.request('/api/tanks/p1/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'codex' }),
    });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/not logged in/i);
    expect(previewCommandSetup.setup).not.toHaveBeenCalled();
  });

  it('auto-picks a logged-in kind, preferring Claude Code, when kind is omitted', async () => {
    const setup = vi.fn(async () => ({ ok: true, setupCommand: null, startCommands: [], rounds: 1 }));
    const { app } = makeApp({ setup });
    const res = await app.request('/api/tanks/p1/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(setup).toHaveBeenCalledWith(expect.objectContaining({ kind: 'claude' }));
  });

  it('auto-picks Codex when only Codex is logged in', async () => {
    const setup = vi.fn(async () => ({ ok: true, setupCommand: null, startCommands: [], rounds: 1 }));
    const { app } = makeApp({
      setup,
      coderKinds: () => [
        { kind: 'claude', label: 'Claude Code', loggedIn: false },
        { kind: 'codex', label: 'Codex', loggedIn: true },
      ],
    });
    const res = await app.request('/api/tanks/p1/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(200);
    expect(setup).toHaveBeenCalledWith(expect.objectContaining({ kind: 'codex' }));
  });

  it('400 when neither kind is logged in and none was requested', async () => {
    const { app, previewCommandSetup } = makeApp({
      coderKinds: () => [
        { kind: 'claude', label: 'Claude Code', loggedIn: false },
        { kind: 'codex', label: 'Codex', loggedIn: false },
      ],
    });
    const res = await app.request('/api/tanks/p1/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(previewCommandSetup.setup).not.toHaveBeenCalled();
  });

  it('404 when the project does not exist', async () => {
    const { app } = makeApp({ project: null });
    const res = await app.request('/api/tanks/missing/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'claude' }),
    });
    expect(res.status).toBe(404);
  });

  it('409 when a setup run is already in progress for the project', async () => {
    const { app, previewCommandSetup } = makeApp({ isRunning: () => true });
    const res = await app.request('/api/tanks/p1/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'claude' }),
    });
    expect(res.status).toBe(409);
    expect(previewCommandSetup.setup).not.toHaveBeenCalled();
  });

  it('502 when the service throws', async () => {
    const { app } = makeApp({ setup: vi.fn(async () => { throw new Error('boom'); }) });
    const res = await app.request('/api/tanks/p1/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'claude' }),
    });
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toMatch(/boom/);
  });

  it('503 when previewCommandSetup is not wired', async () => {
    const app = new Hono();
    app.route('/api', createTankRoutes({
      config: { serverId: 'srv_1', authMode: 'none' },
      roleService: undefined,
      projectService: { get: vi.fn(() => ({ id: 'p1', startingFolder: '/proj' })) },
    } as any));
    const res = await app.request('/api/tanks/p1/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'claude' }),
    });
    expect(res.status).toBe(503);
  });

  it('503 when coderKinds is not wired', async () => {
    const app = new Hono();
    app.route('/api', createTankRoutes({
      config: { serverId: 'srv_1', authMode: 'none' },
      roleService: undefined,
      projectService: { get: vi.fn(() => ({ id: 'p1', startingFolder: '/proj' })) },
      previewCommandSetup: { setup: vi.fn(), isRunning: () => false },
    } as any));
    const res = await app.request('/api/tanks/p1/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'claude' }),
    });
    expect(res.status).toBe(503);
  });

  it('pushes progress via pushPreviewSetupProgress as onProgress fires', async () => {
    const setup = vi.fn(async ({ onProgress }: any) => {
      onProgress?.({ stage: 'reading', round: 1, maxRounds: 3, message: 'Reading your repo…' });
      return { ok: true, setupCommand: null, startCommands: [], rounds: 1 };
    });
    const { app, pushPreviewSetupProgress } = makeApp({ setup });
    const res = await app.request('/api/tanks/p1/preview/ai-setup', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'claude' }),
    });
    expect(res.status).toBe(200);
    expect(pushPreviewSetupProgress).toHaveBeenCalledWith('p1', expect.objectContaining({ stage: 'reading' }));
  });
});

describe('GET /tanks/:id/preview/coder-kinds', () => {
  it('200 returns the two kinds with their login state', async () => {
    const { app } = makeApp();
    const res = await app.request('/api/tanks/p1/preview/coder-kinds');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toEqual([
      { kind: 'claude', label: 'Claude Code', loggedIn: true },
      { kind: 'codex', label: 'Codex', loggedIn: true },
    ]);
  });

  it('404 when the project does not exist', async () => {
    const { app } = makeApp({ project: null });
    const res = await app.request('/api/tanks/missing/preview/coder-kinds');
    expect(res.status).toBe(404);
  });

  it('503 when coderKinds is not wired', async () => {
    const app = new Hono();
    app.route('/api', createTankRoutes({
      config: { serverId: 'srv_1', authMode: 'none' },
      roleService: undefined,
      projectService: { get: vi.fn(() => ({ id: 'p1', startingFolder: '/proj' })) },
    } as any));
    const res = await app.request('/api/tanks/p1/preview/coder-kinds');
    expect(res.status).toBe(503);
  });
});
