import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Project, ProjectTabEntry, ServerRole } from '@runhq/server-protocol';
import { createJobReadyToken } from '../../services/jobReadyToken.js';
import { createDeployAccess } from '../../services/deployEnvironments/deployAccess.js';
import { registerJobPreviewRoutes } from './jobPreview.js';

// `runhq preview` on the workspace: every trusted job of a project reads its
// Preview tabs; adding one needs the job's STARTER to hold manage_project,
// checked here from the job record, never from the request. An addition keeps
// every tab there, is broadcast like `PATCH /tanks/:id`, and a repeat adds nothing.

const SECRET = 'sek';
const tok = (job: string) => createJobReadyToken(job, SECRET);

const JOBS: Record<string, { id: string; projectId: string | null; untrusted?: boolean; startedByUserId?: string | null }> = {
  owner: { id: 'owner', projectId: 'p1', startedByUserId: 'ada' },
  member: { id: 'member', projectId: 'p1', startedByUserId: 'ben' },
  system: { id: 'system', projectId: 'p1', startedByUserId: null },
  widget: { id: 'widget', projectId: 'p1', untrusted: true, startedByUserId: 'ada' },
  loose: { id: 'loose', projectId: null, startedByUserId: 'ada' },
};

const ROLES: ServerRole[] = [
  { id: 'r-everyone', serverId: 's1', name: '@everyone', color: null, position: 0, permissions: { view_channel: true }, isEveryone: true, createdAt: '', updatedAt: '' },
  { id: 'r-lead', serverId: 's1', name: 'Lead', color: null, position: 1, permissions: { manage_project: true }, isEveryone: false, createdAt: '', updatedAt: '' },
];
const ASSIGNED: Record<string, string[]> = { 'r-lead': ['ada'] };
const NAMES: Record<string, string> = { ada: 'Ada Lovelace', ben: 'Ben Okri' };

let tabs: ProjectTabEntry[] | null;

function makeApp() {
  const project = (): Project => ({ id: 'p1', name: 'Todo', tabs } as unknown as Project);
  const projectService = {
    get: (id: string) => (id === 'p1' ? project() : null),
    update: vi.fn((id: string, input: { tabs: Project['tabs'] }) => {
      if (id !== 'p1') return null;
      tabs = input.tabs ?? null;
      return project();
    }),
  };
  const emitProjectChange = vi.fn();
  const access = createDeployAccess({
    serverId: 's1',
    authModeNone: false,
    isOwnerOf: () => false,
    roleService: {
      hasServerPermission: (_s, userId, perm) => ROLES.some((r) => (ASSIGNED[r.id] ?? []).includes(userId) && r.permissions[perm]),
      listRoles: () => ROLES,
      getUsersWithRole: (roleId) => ASSIGNED[roleId] ?? [],
    },
    nameOf: (id) => NAMES[id] ?? null,
  });
  const api = new Hono();
  registerJobPreviewRoutes(api, {
    jobReadyTokenSecret: SECRET,
    jobService: { get: (id: string) => JOBS[id] ?? null },
    projectService,
    emitProjectChange,
    access,
  });
  const app = new Hono();
  app.route('/api', api);
  const call = async (job: string, init: { method?: string; body?: unknown; token?: string | null } = {}) => {
    const res = await app.request(`/api/jobs/${job}/preview/tabs`, {
      method: init.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(init.token === null ? {} : { 'X-RunHQ-Job-Token': init.token ?? tok(job) }),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  return { call, projectService, emitProjectChange };
}

beforeEach(() => { tabs = null; });

describe('runhq preview: the gate', () => {
  it('refuses a missing or wrong token, an unknown job, an untrusted job and a job with no project', async () => {
    const { call } = makeApp();
    expect((await call('owner', { token: null })).status).toBe(403);
    expect((await call('owner', { token: tok('member') })).status).toBe(403);
    expect((await call('ghost')).status).toBe(404);
    expect(await call('widget')).toEqual({ status: 403, body: { ok: false, error: 'Preview commands are not available to jobs started from untrusted sources' } });
    expect((await call('loose')).status).toBe(400);
  });
});

describe('GET /jobs/:id/preview/tabs', () => {
  it('lists the browser and terminal tabs and says the starter may add', async () => {
    tabs = [{ id: 'folder', type: 'folder' }, { id: 'b', type: 'browser', url: 'http://localhost:3000/' }];
    const r = await makeApp().call('owner');
    expect(r.body).toEqual({
      ok: true,
      data: { tabs: [{ id: 'b', type: 'browser', url: 'http://localhost:3000/' }], update: { allowed: true, permission: 'manage_project', startedBy: 'Ada Lovelace' } },
    });
  });

  it('says why a starter without manage_project may not add', async () => {
    const r = await makeApp().call('member');
    expect(r.body.data.update.allowed).toBe(false);
    expect(r.body.data.update.reason).toBe(
      'To add Preview tabs, the person who started this job needs Manage Projects (manage_project), and Ben Okri does not have it. ' +
      'Members who have it: Ada Lovelace, and the workspace owner. Ask one of them to add the tab in Settings › Tabs.',
    );
  });
});

describe('POST /jobs/:id/preview/tabs', () => {
  it('adds a page and a dev-server terminal to a project with none, and broadcasts it', async () => {
    const { call, emitProjectChange } = makeApp();
    const r = await call('owner', { method: 'POST', body: { url: 'http://localhost:5173', command: 'npm run dev' } });
    expect(r.status).toBe(200);
    expect(r.body.data.added).toEqual([
      { id: expect.any(String), type: 'browser', url: 'http://localhost:5173/' },
      { id: expect.any(String), type: 'terminal', name: 'dev server', command: 'npm run dev' },
    ]);
    expect(tabs!.map((t) => t.type)).toEqual(['browser', 'terminal', 'folder']);
    expect(emitProjectChange).toHaveBeenCalledTimes(1);
  });

  it('adds nothing, writes nothing and broadcasts nothing when the tabs are already there', async () => {
    tabs = [{ id: 'b', type: 'browser', url: 'http://localhost:5173/' }, { id: 'folder', type: 'folder' }];
    const { call, projectService, emitProjectChange } = makeApp();
    const r = await call('owner', { method: 'POST', body: { url: 'http://localhost:5173' } });
    expect(r.body.data.added).toEqual([]);
    expect(projectService.update).not.toHaveBeenCalled();
    expect(emitProjectChange).not.toHaveBeenCalled();
  });

  it('refuses a starter without manage_project and a job RunHQ started, changing nothing', async () => {
    const { call, projectService } = makeApp();
    expect((await call('member', { method: 'POST', body: { url: 'http://localhost:5173' } })).status).toBe(403);
    const sys = await call('system', { method: 'POST', body: { url: 'http://localhost:5173' } });
    expect(sys.status).toBe(403);
    expect(sys.body.error).toContain('RunHQ started this job, not a person');
    expect(projectService.update).not.toHaveBeenCalled();
  });

  it('refuses unknown fields, non-string values and an invalid URL', async () => {
    const { call, projectService } = makeApp();
    expect((await call('owner', { method: 'POST', body: { url: 'http://x', public: true } })).body.error).toBe('cannot set public: a Preview tab takes url, command, name');
    expect((await call('owner', { method: 'POST', body: { command: ['npm', 'start'] } })).body.error).toBe('command must be a string');
    expect((await call('owner', { method: 'POST', body: { url: 'localhost:5173' } })).status).toBe(400);
    expect(projectService.update).not.toHaveBeenCalled();
  });
});
