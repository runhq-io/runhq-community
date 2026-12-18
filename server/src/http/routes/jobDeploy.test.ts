import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import type { Database } from 'better-sqlite3';
import type { DeployEnvironment, DeployRecord, Project, ServerRole } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { createJobReadyToken } from '../../services/jobReadyToken.js';
import { DeployEnvironmentChangeLog } from '../../services/deployEnvironments/DeployEnvironmentChangeLog.js';
import { createDeployAccess } from '../../services/deployEnvironments/deployAccess.js';
import { createSaveDeployEnvironments } from '../../services/deployEnvironments/saveDeployEnvironments.js';
import { registerJobDeployRoutes, type JobDeployRouteDeps } from './jobDeploy.js';

// `runhq deploy` on the workspace: every trusted job of a project reads its
// environments; changing one (and reading deploy history) needs the job's
// STARTER to hold manage_project, checked here from the job record, never from
// the request. A change touches only the fields passed, is recorded in the
// environment's change log with the job and its starter, and the answer
// carries each field before and after for the CLI to print. There is no route
// that deploys.

const SECRET = 'sek';
const tok = (job: string) => createJobReadyToken(job, SECRET);

const JOBS: Record<string, { id: string; projectId: string | null; untrusted?: boolean; startedByUserId?: string | null }> = {
  // Started by Ada, who has a role with Manage Projects.
  lead: { id: 'lead', projectId: 'p1', startedByUserId: 'ada' },
  // Started by Ben, who has none.
  member: { id: 'member', projectId: 'p1', startedByUserId: 'ben' },
  // Started by RunHQ itself.
  system: { id: 'system', projectId: 'p1', startedByUserId: null },
  widget: { id: 'widget', projectId: 'p1', untrusted: true, startedByUserId: 'ada' },
  loose: { id: 'loose', projectId: null, startedByUserId: 'ada' },
};

const staging: DeployEnvironment = {
  id: 'env-1', name: 'staging', branch: '', command: 'bash scripts/deploy.sh staging',
  testCommand: 'pnpm install --frozen-lockfile; pnpm test', onDeploySuccess: 'promote', color: '#22d3ee',
};
const production: DeployEnvironment = {
  id: 'env-2', name: 'production - web', branch: 'main', command: 'bash scripts/deploy.sh production --web',
  testCommand: 'bash scripts/deploy-test.sh', onDeploySuccess: 'promote_and_close', color: '#f87171', url: 'https://example.com',
};

const ROLES: ServerRole[] = [
  { id: 'r-everyone', serverId: 's1', name: '@everyone', color: null, position: 0, permissions: { view_channel: true }, isEveryone: true, createdAt: '', updatedAt: '' },
  { id: 'r-lead', serverId: 's1', name: 'Lead', color: null, position: 1, permissions: { manage_project: true }, isEveryone: false, createdAt: '', updatedAt: '' },
  { id: 'r-admin', serverId: 's1', name: 'Admin', color: null, position: 2, permissions: { administrator: true }, isEveryone: false, createdAt: '', updatedAt: '' },
];
const ASSIGNED: Record<string, string[]> = { 'r-lead': ['ada'], 'r-admin': ['cy'] };
const NAMES: Record<string, string> = { ada: 'Ada Lovelace', ben: 'Ben Okri', cy: 'Cy Twombly' };

const history: DeployRecord[] = [
  { id: 'd2', projectId: 'p1', environmentId: 'env-2', environmentName: 'production - web', branch: 'main', command: 'SECRET=x deploy', startedAt: 2_000, finishedAt: 2_500, outcome: 'failure', commitSha: 'abc', testOutcome: 'failed', logTail: 'boom' } as DeployRecord,
  { id: 'd1', projectId: 'p1', environmentId: 'env-1', environmentName: 'staging', branch: 'develop', command: 'deploy', startedAt: 1_000, finishedAt: 1_500, outcome: 'success', commitSha: 'def', testOutcome: 'passed' } as DeployRecord,
];

let stored: DeployEnvironment[];
let changeLog: DeployEnvironmentChangeLog;

function makeApp(over: Partial<JobDeployRouteDeps> = {}) {
  const project = (): Project => ({ id: 'p1', name: 'Cloud', baseBranch: 'master', deployConfig: { environments: stored } } as unknown as Project);
  const projectService = {
    get: (id: string) => (id === 'p1' ? project() : null),
    update: vi.fn((id: string, input: { deployConfig: Project['deployConfig'] }) => {
      if (id !== 'p1') return null;
      stored = input.deployConfig?.environments ?? [];
      return project();
    }),
  };
  const emitProjectChange = vi.fn();
  const access = createDeployAccess({
    serverId: 's1',
    authModeNone: false,
    isOwnerOf: () => false,
    roleService: {
      hasServerPermission: (_s, userId, perm) => ROLES.some((r) => (ASSIGNED[r.id] ?? []).includes(userId) && (r.permissions[perm] || r.permissions.administrator)),
      listRoles: () => ROLES,
      getUsersWithRole: (roleId) => ASSIGNED[roleId] ?? [],
    },
    nameOf: (id) => NAMES[id] ?? null,
  });
  const deployService = { listHistory: vi.fn((id: string) => (id === 'p1' ? history : [])) };
  const api = new Hono();
  registerJobDeployRoutes(api, {
    jobReadyTokenSecret: SECRET,
    jobService: { get: (id: string) => JOBS[id] ?? null },
    projectService,
    saveDeployEnvironments: createSaveDeployEnvironments({ projectService, emitProjectChange, changeLog }),
    changeLog,
    deployService,
    access,
    ...over,
  });
  const app = new Hono();
  app.route('/api', api);
  const call = async (path: string, init: { method?: string; body?: unknown; token?: string | null } = {}) => {
    const res = await app.request(`/api/jobs/${path}`, {
      method: init.method ?? 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...(init.token === null ? {} : { 'X-RunHQ-Job-Token': init.token ?? tok(path.split('/')[0]!) }),
      },
      body: init.body === undefined ? undefined : typeof init.body === 'string' ? init.body : JSON.stringify(init.body),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };
  return { call, projectService, emitProjectChange, deployService };
}

beforeEach(() => {
  initDb({ path: ':memory:' });
  stored = [staging, production];
  changeLog = new DeployEnvironmentChangeLog((getDb() as unknown as { $client: Database }).$client, (id) => NAMES[id] ?? null);
});
afterEach(() => closeDb());

describe('runhq deploy: the gate', () => {
  it('refuses a missing or wrong token, an unknown job, an untrusted job and a job with no project', async () => {
    const { call } = makeApp();
    expect((await call('lead/deploy/environments', { token: null })).status).toBe(403);
    expect((await call('lead/deploy/environments', { token: tok('member') })).status).toBe(403);
    expect((await call('ghost/deploy/environments')).status).toBe(404);
    const widget = await call('widget/deploy/environments');
    expect(widget).toEqual({ status: 403, body: { ok: false, error: 'Deploy commands are not available to jobs started from untrusted sources' } });
    expect((await call('loose/deploy/environments')).status).toBe(400);
  });

  it('exposes no way to deploy', async () => {
    const { call, deployService } = makeApp();
    for (const [method, path] of [
      ['POST', 'lead/deploy'], ['POST', 'lead/deploy/run'], ['POST', 'lead/deploy/environments/env-1'],
      ['POST', 'lead/deploy/environments/env-1/deploy'], ['PUT', 'lead/deploy/environments/env-1'],
      ['DELETE', 'lead/deploy/environments/env-1'], ['DELETE', 'lead/deploy/environments'],
    ] as const) {
      expect((await call(path, { method, body: {} })).status, `${method} ${path}`).toBe(404);
    }
    expect(stored).toEqual([staging, production]);
    expect(deployService.listHistory).not.toHaveBeenCalled();
  });
});

describe('runhq deploy envs / env <id|name>: every job reads', () => {
  it('lists every environment in full, blank branch resolved, whatever the starter may do', async () => {
    const { call } = makeApp();
    const r = await call('member/deploy/environments');
    expect(r.status).toBe(200);
    expect(r.body.data.environments).toEqual([
      {
        id: 'env-1', name: 'staging', branch: '', deploysBranch: 'master', command: 'bash scripts/deploy.sh staging',
        testCommand: 'pnpm install --frozen-lockfile; pnpm test', url: null, onDeploySuccess: 'promote',
      },
      {
        id: 'env-2', name: 'production - web', branch: 'main', deploysBranch: 'main', command: 'bash scripts/deploy.sh production --web',
        testCommand: 'bash scripts/deploy-test.sh', url: 'https://example.com', onDeploySuccess: 'promote_and_close',
      },
    ]);
    expect(r.body.data.update).toMatchObject({ allowed: false, permission: 'manage_project', startedBy: 'Ben Okri' });
    expect(r.body.data.update.reason).toContain('Manage Projects (manage_project)');

    const lead = await call('lead/deploy/environments');
    expect(lead.body.data.update).toEqual({ allowed: true, permission: 'manage_project', startedBy: 'Ada Lovelace' });
    expect((await call('system/deploy/environments')).body.data.environments).toHaveLength(2);
  });

  it('reads one by id or by name (case-insensitive), with its recorded changes', async () => {
    const { call } = makeApp();
    await call('lead/deploy/environments/env-1', { method: 'PATCH', body: { url: 'staging.example.com' } });
    const byId = await call('lead/deploy/environments/env-1');
    expect(byId.body.data.environment).toMatchObject({ id: 'env-1', url: 'https://staging.example.com' });
    expect(byId.body.data.changes).toEqual([expect.objectContaining({
      kind: 'changed', source: 'job', jobId: 'lead', userId: 'ada', userName: 'Ada Lovelace',
      changes: [{ field: 'url', before: null, after: 'https://staging.example.com' }],
    })]);
    const byName = await call(`lead/deploy/environments/${encodeURIComponent('Production - Web')}`);
    expect(byName.body.data.environment.id).toBe('env-2');
    expect(byName.body.data.changes).toEqual([]);
  });

  it('keeps the change history behind manage_project, as the Settings › Deploy read does, and still shows the environment', async () => {
    const { call } = makeApp();
    await call('lead/deploy/environments/env-1', { method: 'PATCH', body: { url: 'staging.example.com' } });
    const r = await call('member/deploy/environments/env-1');
    expect(r.status).toBe(200);
    expect(r.body.data.environment).toMatchObject({ id: 'env-1', url: 'https://staging.example.com' });
    expect(r.body.data.changes).toBeNull();
    expect(r.body.data.changesRefused).toMatch(/^To read an environment's change history, the person who started this job needs Manage Projects \(manage_project\), and Ben Okri/);
  });

  it('names the environments there are when the one asked for is not one of them, and the ids when a name is shared', async () => {
    const { call } = makeApp();
    expect(await call('member/deploy/environments/qa')).toEqual({
      status: 404,
      body: { ok: false, error: 'No deploy environment "qa" in this project. Its environments: staging (env-1), production - web (env-2)' },
    });
    stored = [staging, { ...production, name: 'staging' }];
    expect((await call('member/deploy/environments/staging')).body.error).toBe('2 environments are named "staging": name one by its id (env-1, env-2)');
  });
});

describe('runhq deploy env update: only when the starter may manage the project', () => {
  it('refuses a starter without manage_project, naming the permission, the starter and who has it; changes nothing', async () => {
    const { call, projectService } = makeApp();
    const r = await call('member/deploy/environments/env-1', { method: 'PATCH', body: { testCommand: 'bash scripts/deploy-test.sh' } });
    expect(r).toEqual({
      status: 403,
      body: {
        ok: false,
        error: 'To change deploy environments, the person who started this job needs Manage Projects (manage_project), and Ben Okri does not have it. ' +
          'Members who have it: Ada Lovelace, Cy Twombly, and the workspace owner. ' +
          'Ask one of them to make the change in Settings › Deploy, or to give Ben Okri a role with Manage Projects in Settings › Roles.',
      },
    });
    expect(projectService.update).not.toHaveBeenCalled();
    expect(changeLog.listForEnvironment('p1', 'env-1')).toEqual([]);
  });

  it('refuses a job RunHQ started, which has no person whose permission it could use', async () => {
    const { call } = makeApp();
    const r = await call('system/deploy/environments/env-1', { method: 'PATCH', body: { command: 'x' } });
    expect(r.status).toBe(403);
    expect(r.body.error).toBe(
      'To change deploy environments, the person who started this job needs Manage Projects (manage_project), and RunHQ started this job, not a person. ' +
        'Members who have it: Ada Lovelace, Cy Twombly, and the workspace owner. Ask one of them to make the change in Settings › Deploy.',
    );
  });

  it('changes only the fields passed, stores and broadcasts it, records it with the job and its starter, and answers the diff', async () => {
    const { call, emitProjectChange } = makeApp();
    const r = await call('lead/deploy/environments/staging', { method: 'PATCH', body: { testCommand: ' bash scripts/deploy-test.sh ', branch: 'develop' } });
    expect(r.status).toBe(200);
    expect(r.body.data.changes).toEqual([
      { field: 'branch', before: null, after: 'develop' },
      { field: 'testCommand', before: 'pnpm install --frozen-lockfile; pnpm test', after: 'bash scripts/deploy-test.sh' },
    ]);
    expect(r.body.data.environment).toMatchObject({ id: 'env-1', branch: 'develop', deploysBranch: 'develop', testCommand: 'bash scripts/deploy-test.sh' });
    expect(r.body.data.record).toMatchObject({ source: 'job', jobId: 'lead', userId: 'ada', userName: 'Ada Lovelace', kind: 'changed' });
    // Every other field of the environment, and every other environment, as it was.
    expect(stored).toEqual([{ ...staging, branch: 'develop', testCommand: 'bash scripts/deploy-test.sh' }, production]);
    expect(emitProjectChange).toHaveBeenCalledTimes(1);
    expect(changeLog.listForEnvironment('p1', 'env-1')).toHaveLength(1);
    expect(changeLog.listForEnvironment('p1', 'env-2')).toEqual([]);
  });

  it('clears an optional field with an empty value and records nothing when nothing would change', async () => {
    const { call, projectService } = makeApp();
    const cleared = await call('lead/deploy/environments/env-2', { method: 'PATCH', body: { testCommand: '', url: '' } });
    expect(cleared.body.data.changes).toEqual([
      { field: 'testCommand', before: 'bash scripts/deploy-test.sh', after: null },
      { field: 'url', before: 'https://example.com', after: null },
    ]);
    expect(stored[1]).not.toHaveProperty('testCommand');
    expect(stored[1]).not.toHaveProperty('url');

    projectService.update.mockClear();
    const same = await call('lead/deploy/environments/env-1', { method: 'PATCH', body: { onDeploySuccess: 'promote' } });
    expect(same.body.data).toMatchObject({ changes: [], record: null });
    expect(projectService.update).not.toHaveBeenCalled();
  });

  it('refuses unknown fields, malformed values and an empty change, before saving anything', async () => {
    const { call, projectService } = makeApp();
    const patch = (body: unknown) => call('lead/deploy/environments/env-1', { method: 'PATCH', body });
    expect((await patch({ color: '#000000' })).body.error).toBe(
      'cannot set color: an environment\'s name, branch, command, testCommand, url, onDeploySuccess can be changed',
    );
    expect((await patch({ id: 'env-9' })).status).toBe(400);
    expect((await patch({ command: '  ' })).body.error).toBe('command cannot be empty');
    expect((await patch({ url: 'ftp://x' })).body.error).toBe('url must be an http(s) site address, not "ftp://x"');
    expect((await patch({ onDeploySuccess: 'deploy' })).body.error).toBe('onDeploySuccess must be one of none | promote | promote_and_close');
    expect((await patch({})).body.error).toBe('nothing to change: pass at least one field');
    expect((await patch('[1]')).body.error).toBe('the request body must be a JSON object');
    expect((await call('lead/deploy/environments/qa', { method: 'PATCH', body: { command: 'x' } })).status).toBe(404);
    expect(projectService.update).not.toHaveBeenCalled();
  });

  it('says so when this server cannot store environments', async () => {
    const { call } = makeApp({ saveDeployEnvironments: null });
    expect((await call('lead/deploy/environments/env-1', { method: 'PATCH', body: { command: 'x' } })).status).toBe(503);
    expect((await call('lead/deploy/environments')).body.data.update.allowed).toBe(false);
  });
});

describe('runhq deploy env add: only when the starter may manage the project', () => {
  const post = (call: ReturnType<typeof makeApp>['call'], job: string, body: unknown) =>
    call(`${job}/deploy/environments`, { method: 'POST', body });

  it('adds one beside the others, as the settings editor would, records it with the job and its starter, and answers every field', async () => {
    const { call, emitProjectChange } = makeApp();
    const r = await post(call, 'lead', { name: ' qa ', command: 'bash scripts/deploy.sh qa', testCommand: 'pnpm test', url: 'qa.example.com' });
    expect(r.status).toBe(200);
    expect(stored).toHaveLength(3);
    expect(stored.slice(0, 2)).toEqual([staging, production]);
    const added = stored[2];
    expect(added).toEqual({
      id: expect.stringMatching(/^denv_/), name: 'qa', branch: '', command: 'bash scripts/deploy.sh qa', testCommand: 'pnpm test',
      onDeploySuccess: 'none', color: '#a3e635', url: 'https://qa.example.com',
    });
    expect(r.body.data.environment).toEqual({
      id: added.id, name: 'qa', branch: '', deploysBranch: 'master', command: 'bash scripts/deploy.sh qa', testCommand: 'pnpm test',
      url: 'https://qa.example.com', onDeploySuccess: 'none',
    });
    expect(r.body.data.record).toMatchObject({ kind: 'added', source: 'job', jobId: 'lead', userId: 'ada', userName: 'Ada Lovelace' });
    expect(r.body.data.changes).toContainEqual({ field: 'command', before: null, after: 'bash scripts/deploy.sh qa' });
    expect(emitProjectChange).toHaveBeenCalledTimes(1);
    expect(changeLog.listForEnvironment('p1', added.id)).toHaveLength(1);
  });

  it('adds the first one to a project with none', async () => {
    stored = [];
    const { call } = makeApp();
    const r = await post(call, 'lead', { name: 'production', command: 'make deploy' });
    expect(r.status).toBe(200);
    expect(stored).toEqual([{ id: r.body.data.environment.id, name: 'production', branch: '', command: 'make deploy', onDeploySuccess: 'none', color: '#22d3ee' }]);
  });

  it('refuses a starter without manage_project, and a job RunHQ started, naming the permission; adds nothing', async () => {
    const { call, projectService } = makeApp();
    const member = await post(call, 'member', { name: 'qa', command: 'x' });
    expect(member.status).toBe(403);
    expect(member.body.error).toMatch(/^To add deploy environments, the person who started this job needs Manage Projects \(manage_project\), and Ben Okri does not have it\./);
    expect((await post(call, 'system', { name: 'qa', command: 'x' })).status).toBe(403);
    expect((await post(call, 'widget', { name: 'qa', command: 'x' })).status).toBe(403);
    expect(projectService.update).not.toHaveBeenCalled();
    expect(stored).toEqual([staging, production]);
  });

  it('refuses a missing name or command, a name another environment has, unknown fields and malformed values', async () => {
    const { call, projectService } = makeApp();
    expect((await post(call, 'lead', { command: 'x' })).body.error).toBe('name is required');
    expect((await post(call, 'lead', { name: 'qa' })).body.error).toBe('command is required');
    expect((await post(call, 'lead', { name: 'qa', command: ' ' })).body.error).toBe('command cannot be empty');
    expect(await post(call, 'lead', { name: 'Staging', command: 'x' })).toEqual({
      status: 400, body: { ok: false, error: 'An environment named "staging" already exists (id env-1): change it instead of adding another' },
    });
    expect((await post(call, 'lead', { name: 'qa', command: 'x', color: '#000000' })).body.error).toBe(
      'cannot set color: a new environment takes name, branch, command, testCommand, url, onDeploySuccess',
    );
    expect((await post(call, 'lead', { name: 'qa', command: 'x', id: 'env-1' })).status).toBe(400);
    expect((await post(call, 'lead', { name: 'qa', command: 'x', url: 'ftp://x' })).body.error).toBe('url must be an http(s) site address, not "ftp://x"');
    expect((await post(call, 'lead', '[1]')).body.error).toBe('the request body must be a JSON object');
    expect(projectService.update).not.toHaveBeenCalled();
  });

  it('says so when this server cannot store environments', async () => {
    const { call } = makeApp({ saveDeployEnvironments: null });
    expect((await post(call, 'lead', { name: 'qa', command: 'x' })).status).toBe(503);
  });
});

describe('runhq deploy history', () => {
  it('lists recent deploys without their commands or logs, when the starter may manage the project', async () => {
    const { call } = makeApp();
    const r = await call('lead/deploy/history?limit=1');
    expect(r.body.data.deploys).toEqual([{
      id: 'd2', environmentId: 'env-2', environmentName: 'production - web', branch: 'main', outcome: 'failure',
      startedAt: 2_000, finishedAt: 2_500, commitSha: 'abc', testOutcome: 'failed',
    }]);
    expect((await call('lead/deploy/history')).body.data.deploys).toHaveLength(2);
    expect((await call('lead/deploy/history?limit=0')).status).toBe(400);
    const refused = await call('member/deploy/history');
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(/^To read deploy history, the person who started this job needs Manage Projects \(manage_project\)/);
  });
});
