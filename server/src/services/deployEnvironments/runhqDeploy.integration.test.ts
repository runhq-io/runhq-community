/**
 * `runhq deploy` end to end: the REAL workspace server (startServer, token auth: its job shell env, the session-auth
 * middleware's job-token door, the privacy guard, the routes, the change log, Settings › Deploy's own PATCH), and a job's
 * REAL `runhq` with the env a job's terminal gets.
 *
 * Pinned: a job whose project has environments hears of them in its note; every trusted job reads them; a job whose
 * starter lacks Manage Projects is refused (naming the permission and who has it) and changes nothing; a job whose
 * starter has it changes only the field it passed, prints the before/after diff, and the change is in the environment's
 * history (as the job, for its starter) beside the person's own save; a customer ticket's job reads nothing; there is
 * no way to deploy.
 */
import { spawn } from 'node:child_process';
import http from 'node:http';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer, type RunHQServer } from '../../server.js';
import { createTestEdition } from '../../edition/testing/testEdition.js';
import { jobs, serverRoles, userRoles } from '../../db/schema.js';
import { runhqCliScript } from '../runhqCli.js';
import { JOB_NOTE_ENV } from '../coder/jobNote.js';

const RUNHQ_CLI_SCRIPT = runhqCliScript();

const SERVER_ID = 'ws_deploycli';
const STATIC = 'tok_static_deploycli';
const listen = (s: http.Server, port = 0) => new Promise<number>((r) => s.listen(port, '127.0.0.1', () => r((s.address() as AddressInfo).port)));

let dir: string;
let port: number;
let server: RunHQServer;
let api: http.Server;
let cli: string;
let projectId: string;
const base = () => `http://127.0.0.1:${port}/api`;
const asPerson = (pathname: string, init: RequestInit = {}) =>
  fetch(`${base()}${pathname}`, { ...init, headers: { Authorization: `Bearer ${STATIC}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) } });

const staging = { id: 'denv_staging', name: 'staging', branch: '', command: 'bash scripts/deploy.sh staging', testCommand: 'pnpm install --frozen-lockfile; pnpm test', onDeploySuccess: 'promote' };
const production = { id: 'denv_prod', name: 'production - web', branch: 'main', command: 'bash scripts/deploy.sh production --web', testCommand: 'bash scripts/deploy-test.sh', onDeploySuccess: 'promote_and_close' };

beforeAll(async () => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'deploy-cli-'));
  chmodSync(dir, 0o755);
  process.env.PROJECT_BASE_DIR = dir;
  api = http.createServer((_q, res) => { res.statusCode = 404; res.end('{}'); });
  const apiPort = await listen(api);
  const probe = http.createServer(); port = await listen(probe); await new Promise<void>((r) => probe.close(() => r()));
  server = await startServer({
    serverId: SERVER_ID, port, host: '127.0.0.1', dataDir: dir, databasePath: path.join(dir, 'runhq.db'),
    authMode: 'token', staticToken: STATIC, cloudApiUrl: `http://127.0.0.1:${apiPort}`, serverToken: 'wst_x',
  } as never, createTestEdition());

  // Ada (and the static-token person who saves settings) hold a role with Manage Projects; Ben holds none.
  const at = new Date();
  server.db.insert(serverRoles).values({ id: 'role_lead', serverId: SERVER_ID, name: 'Lead', position: 5, permissions: JSON.stringify({ manage_project: true }), isEveryone: false, createdAt: at, updatedAt: at }).run();
  for (const userId of ['ada', 'token-user']) {
    server.db.insert(userRoles).values({ id: `ur_${userId}`, serverId: SERVER_ID, userId, roleId: 'role_lead', assignedAt: at }).run();
  }

  // The project and its environments, saved the way Settings › Deploy saves them.
  const created = await asPerson('/tanks', { method: 'POST', body: JSON.stringify({ name: 'Cloud', folderName: 'cloud' }) });
  expect(created.status).toBe(201);
  projectId = ((await created.json()) as { data: { id: string } }).data.id;
  const saved = await asPerson(`/tanks/${projectId}`, { method: 'PATCH', body: JSON.stringify({ deployConfig: { environments: [staging, production] } }) });
  expect(saved.status).toBe(200);

  const now = Date.now();
  for (const [id, startedByUserId, untrusted] of [['job_lead', 'ada', 0], ['job_member', 'ben', 0], ['job_ticket', 'ada', 1]] as const) {
    server.db.insert(jobs).values({ id, serverId: SERVER_ID, projectId, name: id, channelId: `agent_${id}`, startedByUserId, untrusted, createdAt: now, updatedAt: now } as never).run();
  }
  cli = path.join(dir, 'runhq-cli');
  writeFileSync(cli, RUNHQ_CLI_SCRIPT, { mode: 0o755 });
}, 60_000);

afterAll(async () => {
  await server?.close();
  api?.close();
  delete process.env.PROJECT_BASE_DIR;
  rmSync(dir, { recursive: true, force: true });
});

/** The job's terminal: the env a job's shell gets when it opens, and its `runhq`. */
function terminal(jobId: string) {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: dir, TMPDIR: dir, ...server.jobShellEnv(jobId), RUNHQ_SERVER_PORT: String(port) };
  const run = (...args: string[]) => new Promise<{ code: number | null; out: string }>((resolve) => {
    const p = spawn(process.execPath, [cli, ...args], { env });
    let out = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { out += d; });
    p.on('exit', (code) => resolve({ code, out }));
  });
  return { env, run };
}

const storedEnvironments = async () =>
  ((await (await asPerson(`/tanks/${projectId}`)).json()) as { data: { deployConfig: { environments: Array<Record<string, unknown>> } } }).data.deployConfig.environments;
const history = async (envId: string) =>
  ((await (await asPerson(`/projects/${projectId}/deploy/environments/${envId}/changes`)).json()) as { data: Array<Record<string, any>> }).data;

describe('runhq deploy from a real job terminal', () => {
  it('a job hears its project has environments, and reads them', async () => {
    const job = terminal('job_member');
    expect(job.env[JOB_NOTE_ENV]).toContain('This project has 2 deploy environments in Settings › Deploy (staging, production - web)');
    const r = await job.run('deploy', 'envs');
    expect(r.code).toBe(0);
    expect(r.out).toContain('staging  (id denv_staging)\n  branch:     (blank: the base branch)\n');
    expect(r.out).toContain('  test:       pnpm install --frozen-lockfile; pnpm test\n');
    expect(r.out).toContain('production - web  (id denv_prod)');
    expect(r.out).toContain('  test:       bash scripts/deploy-test.sh\n');
    expect(r.out).toContain('You cannot add or change these.');
  }, 60_000);

  it('a job whose starter lacks Manage Projects is refused, by name, and changes nothing', async () => {
    const r = await terminal('job_member').run('deploy', 'env', 'update', 'staging', '--test-command', 'bash scripts/deploy-test.sh');
    expect(r.code).toBe(1);
    expect(r.out).toContain('To change deploy environments, the person who started this job needs Manage Projects (manage_project), and ben does not have it.');
    expect(r.out).toContain('Members who have it: ada, token-user, and the workspace owner.');
    expect((await storedEnvironments())[0]).toMatchObject({ testCommand: 'pnpm install --frozen-lockfile; pnpm test' });
    const deploys = await terminal('job_member').run('deploy', 'history');
    expect(deploys.code).toBe(1);
    expect(deploys.out).toContain('To read deploy history');
  }, 60_000);

  it('a job whose starter has it changes only that field, prints the diff, and it is in the environment\'s history', async () => {
    const job = terminal('job_lead');
    const r = await job.run('deploy', 'env', 'update', 'staging', '--test-command', 'bash scripts/deploy-test.sh');
    expect(r.code).toBe(0);
    expect(r.out).toBe([
      'Changed staging (id denv_staging):',
      '  test',
      '    - pnpm install --frozen-lockfile; pnpm test',
      '    + bash scripts/deploy-test.sh',
      'Recorded in its history in Settings › Deploy, as a job\'s coder (job job_lead) for ada.',
      '',
    ].join('\n'));

    const [s, p] = await storedEnvironments();
    expect(s).toMatchObject({ ...staging, testCommand: 'bash scripts/deploy-test.sh' });
    expect(p).toMatchObject(production);

    const changes = await history('denv_staging');
    expect(changes.map((c) => [c.kind, c.source, c.userId, c.jobId])).toEqual([
      ['changed', 'job', 'ada', 'job_lead'],
      ['added', 'person', 'token-user', null],
    ]);
    expect(changes[0].changes).toEqual([{ field: 'testCommand', before: 'pnpm install --frozen-lockfile; pnpm test', after: 'bash scripts/deploy-test.sh' }]);
    expect(await history('denv_prod')).toHaveLength(1);

    const shown = await job.run('deploy', 'env', 'staging');
    expect(shown.code).toBe(0);
    expect(shown.out).toContain('changed by a job\'s coder (job job_lead) for ada\n  test\n    - pnpm install --frozen-lockfile; pnpm test\n    + bash scripts/deploy-test.sh');

    const deploys = await job.run('deploy', 'history');
    expect(deploys.code).toBe(0);
    expect(deploys.out).toBe('No deploys yet.\n');
  }, 60_000);

  it('a job whose starter has it adds an environment beside the others; one whose starter lacks it cannot', async () => {
    const refused = await terminal('job_member').run('deploy', 'env', 'add', 'qa', '--command', 'bash scripts/deploy.sh qa');
    expect(refused.code).toBe(1);
    expect(refused.out).toContain('To add deploy environments, the person who started this job needs Manage Projects (manage_project), and ben does not have it.');
    expect(await storedEnvironments()).toHaveLength(2);

    const before = await storedEnvironments();
    const r = await terminal('job_lead').run('deploy', 'env', 'add', 'qa', '--command', 'bash scripts/deploy.sh qa', '--url', 'qa.example.com');
    expect(r.code).toBe(0);
    const after = await storedEnvironments();
    expect(after.slice(0, 2)).toEqual(before);
    expect(after).toHaveLength(3);
    const added = after[2] as Record<string, unknown>;
    expect(added).toMatchObject({ name: 'qa', branch: '', command: 'bash scripts/deploy.sh qa', url: 'https://qa.example.com', onDeploySuccess: 'none' });
    expect(r.out).toBe([
      `Added qa (id ${added.id}):`,
      '  branch:     (blank: the base branch)',
      '  url:        https://qa.example.com',
      '  on success: none',
      '  test:       (none)',
      '  deploy:     bash scripts/deploy.sh qa',
      'Recorded in its history in Settings › Deploy, as a job\'s coder (job job_lead) for ada. Nothing was deployed.',
      '',
    ].join('\n'));
    expect((await history(added.id as string)).map((c) => [c.kind, c.source, c.userId, c.jobId])).toEqual([['added', 'job', 'ada', 'job_lead']]);

    const again = await terminal('job_lead').run('deploy', 'env', 'add', 'QA', '--command', 'x');
    expect(again.code).toBe(1);
    expect(again.out).toContain(`An environment named "qa" already exists (id ${added.id})`);
    expect(await storedEnvironments()).toHaveLength(3);
  }, 60_000);

  it('a customer ticket\'s job hears nothing and reads nothing; no job can deploy', async () => {
    const ticket = terminal('job_ticket');
    expect(ticket.env[JOB_NOTE_ENV]).toBeUndefined();
    const r = await ticket.run('deploy', 'envs');
    expect(r.code).toBe(1);
    expect(r.out).toContain('Deploy commands are not available to jobs started from untrusted sources');

    const run = await terminal('job_lead').run('deploy', 'run', 'production - web');
    expect(run.code).toBe(2);
    expect(run.out).toContain('Jobs do not deploy.');
    const direct = await fetch(`${base()}/jobs/job_lead/deploy`, {
      method: 'POST', headers: { 'X-RunHQ-Job-Token': terminal('job_lead').env.RUNHQ_READY_TOKEN, 'Content-Type': 'application/json' }, body: '{}',
    });
    expect(direct.status).not.toBe(200);
  }, 60_000);
});
