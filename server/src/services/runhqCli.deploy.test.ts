import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runhqCliScript } from './runhqCli.js';
import { DEPLOY_CLI_HELP } from './runhqCliDeploy.js';

const RUNHQ_CLI_SCRIPT = runhqCliScript();

/**
 * `runhq deploy` end to end: the real installed script, run by node against a
 * stand-in for the workspace server's /api/jobs/:id/deploy routes. Pinned: the
 * request each verb sends (only the flags passed, by their field names), what
 * it prints (the environments, the before/after diff of a change, the
 * server's refusal as written), its exit codes, and that it has no verb that
 * deploys.
 */

interface Seen { method: string; url: string; token: string | undefined; body: unknown }

let server: Server;
let port = 0;
let seen: Seen[] = [];
let respond: (req: Seen) => { status?: number; body: unknown } = () => ({ body: { ok: true, data: {} } });
let root: string;
let cliPath: string;
let esmCliPath: string;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const s: Seen = { method: req.method!, url: req.url!, token: req.headers['x-runhq-job-token'] as string | undefined, body: raw ? JSON.parse(raw) : undefined };
      seen.push(s);
      const r = respond(s);
      res.statusCode = r.status ?? 200;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as AddressInfo).port;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'runhq-deploy-cli-')));
  cliPath = join(root, 'runhq');
  writeFileSync(cliPath, RUNHQ_CLI_SCRIPT, { mode: 0o755 });
  mkdirSync(join(root, 'esm'));
  writeFileSync(join(root, 'esm', 'package.json'), '{"type":"module"}');
  esmCliPath = join(root, 'esm', 'runhq');
  writeFileSync(esmCliPath, RUNHQ_CLI_SCRIPT, { mode: 0o755 });
});

afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(root, { recursive: true, force: true });
});

beforeEach(() => {
  seen = [];
  respond = () => ({ body: { ok: true, data: {} } });
});

function runCli(args: string[], opts: { env?: Record<string, string | undefined>; script?: string } = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', RUNHQ_JOB_ID: 'job1', RUNHQ_READY_TOKEN: 'tok_1', RUNHQ_SERVER_PORT: String(port) };
    for (const [k, v] of Object.entries(opts.env ?? {})) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
    execFile(process.execPath, [opts.script ?? cliPath, ...args], { env, cwd: root }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as { code: number }).code : 1) : 0;
      resolve({ code, stdout, stderr });
    });
  });
}

const API = '/api/jobs/job1/deploy';

const ENVS = {
  environments: [
    { id: 'env-1', name: 'staging', branch: '', deploysBranch: 'master', command: 'bash scripts/deploy.sh staging', testCommand: 'pnpm install --frozen-lockfile; pnpm test', url: null, onDeploySuccess: 'promote' },
    { id: 'env-2', name: 'production - web', branch: 'main', deploysBranch: 'main', command: 'pnpm build\nbash scripts/deploy.sh production', testCommand: 'bash scripts/deploy-test.sh', url: 'https://example.com', onDeploySuccess: 'promote_and_close' },
  ],
  update: { allowed: true, permission: 'manage_project', startedBy: 'Ada' },
};

describe('runhq deploy help', () => {
  it('prints every command, even outside a job terminal, and the CLI usage names the family', async () => {
    const r = await runCli(['deploy', 'help'], { env: { RUNHQ_JOB_ID: undefined, RUNHQ_READY_TOKEN: undefined } });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(DEPLOY_CLI_HELP);
    for (const verb of ['envs', 'env <id|name>', 'env add <name>', 'env update <id|name>', 'history']) expect(r.stdout).toContain(`runhq deploy ${verb}`);
    expect((await runCli(['deploy', '--help'], { script: esmCliPath })).stdout).toBe(DEPLOY_CLI_HELP);
    expect((await runCli(['nope'])).stderr).toContain('|milestone|deploy|preview|audit>');
    expect(seen).toEqual([]);
  });
});

describe('runhq deploy envs', () => {
  it('prints each environment, multi-line commands indented, and whether this job may change them', async () => {
    respond = () => ({ body: { ok: true, data: ENVS } });
    const r = await runCli(['deploy', 'envs']);
    expect(seen).toEqual([{ method: 'GET', url: `${API}/environments`, token: 'tok_1', body: undefined }]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe([
      'staging  (id env-1)',
      '  branch:     (blank: ships master, the base branch)',
      '  url:        (none)',
      '  on success: promote',
      '  test:       pnpm install --frozen-lockfile; pnpm test',
      '  deploy:     bash scripts/deploy.sh staging',
      '',
      'production - web  (id env-2)',
      '  branch:     main',
      '  url:        https://example.com',
      '  on success: promote_and_close',
      '  test:       bash scripts/deploy-test.sh',
      '  deploy:     pnpm build',
      '              bash scripts/deploy.sh production',
      '',
      'You may add (runhq deploy env add) and change (runhq deploy env update) these: Ada has manage_project.',
      '',
    ].join('\n'));
  });

  it('says why when this job may not change them, and prints the raw answer with --json', async () => {
    const data = { ...ENVS, update: { allowed: false, permission: 'manage_project', startedBy: 'Ben', reason: 'Ben does not have it.' } };
    respond = () => ({ body: { ok: true, data } });
    expect((await runCli(['deploy', 'envs'])).stdout).toMatch(/\nYou cannot add or change these\. Ben does not have it\.\n$/);
    expect(JSON.parse((await runCli(['deploy', 'envs', '--json'])).stdout)).toEqual(data);
  });
});

describe('runhq deploy env <id|name>', () => {
  it('asks for the environment by its name as typed, and prints its changes newest first', async () => {
    respond = () => ({
      body: {
        ok: true,
        data: {
          environment: ENVS.environments[1],
          changes: [{
            id: 'c1', kind: 'changed', source: 'job', jobId: 'job-9', userId: 'ada', userName: 'Ada', at: Date.UTC(2026, 10, 3, 9, 30),
            changes: [{ field: 'testCommand', before: 'pnpm test', after: 'bash scripts/deploy-test.sh' }],
          }],
        },
      },
    });
    const r = await runCli(['deploy', 'env', 'production - web']);
    expect(seen[0].url).toBe(`${API}/environments/production%20-%20web`);
    expect(r.stdout).toContain('production - web  (id env-2)\n');
    expect(r.stdout).toContain([
      'Changes, newest first:',
      '2026-11-03 09:30 UTC  changed by a job\'s coder (job job-9) for Ada',
      '  test',
      '    - pnpm test',
      '    + bash scripts/deploy-test.sh',
    ].join('\n'));
  });
});

describe('runhq deploy env <id|name> without the permission', () => {
  it('prints the environment and why its history is not shown', async () => {
    respond = () => ({ body: { ok: true, data: { environment: ENVS.environments[0], changes: null, changesRefused: 'Ben does not have it.' } } });
    const r = await runCli(['deploy', 'env', 'staging']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^staging  \(id env-1\)\n[\s\S]*\n\nIts change history: Ben does not have it\.\n$/);
  });
});

describe('runhq deploy env update', () => {
  it('sends only the flags passed, by field name (an empty one clears), and prints the before/after diff', async () => {
    respond = () => ({
      body: {
        ok: true,
        data: {
          environment: { ...ENVS.environments[0], testCommand: 'bash scripts/deploy-test.sh' },
          changes: [
            { field: 'testCommand', before: 'pnpm install --frozen-lockfile; pnpm test', after: 'bash scripts/deploy-test.sh' },
            { field: 'url', before: 'https://staging.example.com', after: null },
          ],
          record: { source: 'job', jobId: 'job1', userId: 'ada', userName: 'Ada' },
        },
      },
    });
    const r = await runCli(['deploy', 'env', 'update', 'staging', '--test-command', 'bash scripts/deploy-test.sh', '--url=', '--on-success=promote']);
    expect(seen).toEqual([{
      method: 'PATCH', url: `${API}/environments/staging`, token: 'tok_1',
      body: { testCommand: 'bash scripts/deploy-test.sh', url: '', onDeploySuccess: 'promote' },
    }]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe([
      'Changed staging (id env-1):',
      '  test',
      '    - pnpm install --frozen-lockfile; pnpm test',
      '    + bash scripts/deploy-test.sh',
      '  url',
      '    - https://staging.example.com',
      '    + (none)',
      'Recorded in its history in Settings › Deploy, as a job\'s coder (job job1) for Ada.',
      '',
    ].join('\n'));
  });

  it('prints the server\'s refusal as written and exits 1', async () => {
    respond = () => ({ status: 403, body: { ok: false, error: 'To change deploy environments, the person who started this job needs Manage Projects (manage_project), and Ben does not have it.' } });
    const r = await runCli(['deploy', 'env', 'update', 'env-1', '--command', 'x']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('To change deploy environments, the person who started this job needs Manage Projects (manage_project), and Ben does not have it.\n');
  });

  it('refuses no field, an unknown flag, or no environment, without calling the server', async () => {
    for (const args of [['env', 'update', 'env-1'], ['env', 'update', 'env-1', '--color', 'red'], ['env', 'update', '--command', 'x'], ['env', 'update', 'env-1', '--command']]) {
      const r = await runCli(['deploy', ...args]);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stderr).toContain('Usage: runhq deploy env update <id|name>');
    }
    expect(seen).toEqual([]);
  });
});

describe('runhq deploy env add', () => {
  it('posts the name and only the flags passed, by field name, and prints every field it was added with', async () => {
    respond = () => ({
      body: {
        ok: true,
        data: {
          environment: { id: 'denv_9', name: 'production', branch: '', deploysBranch: 'main', command: 'SERVER_IP=203.0.113.4 ./deploy/vps.sh', testCommand: 'npm test', url: 'https://example.com', onDeploySuccess: 'none' },
          changes: [],
          record: { source: 'job', jobId: 'job1', userId: 'ada', userName: 'Ada' },
        },
      },
    });
    const r = await runCli(['deploy', 'env', 'add', 'production', '--command', 'SERVER_IP=203.0.113.4 ./deploy/vps.sh', '--test-command=npm test', '--url', 'https://example.com']);
    expect(seen).toEqual([{
      method: 'POST', url: `${API}/environments`, token: 'tok_1',
      body: { name: 'production', command: 'SERVER_IP=203.0.113.4 ./deploy/vps.sh', testCommand: 'npm test', url: 'https://example.com' },
    }]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe([
      'Added production (id denv_9):',
      '  branch:     (blank: ships main, the base branch)',
      '  url:        https://example.com',
      '  on success: none',
      '  test:       npm test',
      '  deploy:     SERVER_IP=203.0.113.4 ./deploy/vps.sh',
      'Recorded in its history in Settings › Deploy, as a job\'s coder (job job1) for Ada. Nothing was deployed.',
      '',
    ].join('\n'));
  });

  it('refuses no name, no --command, --name, or an unknown flag, without calling the server', async () => {
    for (const args of [['env', 'add', '--command', 'x'], ['env', 'add', 'qa'], ['env', 'add', 'qa', '--command', 'x', '--name', 'y'], ['env', 'add', 'qa', '--command', 'x', '--color', 'red'], ['env', 'add', 'qa', 'qb', '--command', 'x']]) {
      const r = await runCli(['deploy', ...args]);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stderr).toContain('Usage: runhq deploy env add <name> --command <cmd>');
    }
    expect(seen).toEqual([]);
  });

  it('prints the server\'s refusal as written and exits 1', async () => {
    respond = () => ({ status: 403, body: { ok: false, error: 'To add deploy environments, the person who started this job needs Manage Projects (manage_project), and Ben does not have it.' } });
    const r = await runCli(['deploy', 'env', 'add', 'qa', '--command', 'x']);
    expect(r.code).toBe(1);
    expect(r.stderr).toBe('To add deploy environments, the person who started this job needs Manage Projects (manage_project), and Ben does not have it.\n');
  });
});

describe('runhq deploy history', () => {
  it('passes --limit and prints one line per deploy', async () => {
    respond = () => ({
      body: { ok: true, data: { deploys: [{ id: 'd2', environmentName: 'production - web', branch: 'main', outcome: 'failure', startedAt: Date.UTC(2026, 10, 2, 8, 0), finishedAt: null, commitSha: 'abcdef1234567890', testOutcome: 'failed' }] } },
    });
    const r = await runCli(['deploy', 'history', '--limit', '5']);
    expect(seen[0].url).toBe(`${API}/history?limit=5`);
    expect(r.stdout).toBe('2026-11-02 08:00 UTC  production - web  failure  tests failed  main @ abcdef123456  (id d2)\n');
  });
});

describe('no deploying', () => {
  it('has no verb that deploys: it says who deploys, and calls nothing', async () => {
    for (const verb of ['run', 'start', 'trigger', 'now']) {
      const r = await runCli(['deploy', verb, 'production']);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('Jobs do not deploy.');
    }
    expect(seen).toEqual([]);
  });
});
