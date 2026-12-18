import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runhqCliScript } from './runhqCli.js';
import { PREVIEW_CLI_HELP } from './runhqCliPreview.js';

const RUNHQ_CLI_SCRIPT = runhqCliScript();

/**
 * `runhq preview` end to end: the real installed script, run by node against a
 * stand-in for the workspace server's /api/jobs/:id/preview/tabs routes.
 * Pinned: the request each verb sends (only the flags passed), what it prints,
 * the server's refusal as written, and its exit codes.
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
  root = realpathSync(mkdtempSync(join(tmpdir(), 'runhq-preview-cli-')));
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

const API = '/api/jobs/job1/preview/tabs';

describe('runhq preview help', () => {
  it('prints the help without a job, in CommonJS and ESM shells', async () => {
    const r = await runCli(['preview', 'help'], { env: { RUNHQ_JOB_ID: undefined, RUNHQ_READY_TOKEN: undefined } });
    expect(r).toEqual({ code: 0, stdout: PREVIEW_CLI_HELP, stderr: '' });
    expect((await runCli(['preview', '--help'], { script: esmCliPath })).stdout).toBe(PREVIEW_CLI_HELP);
    expect((await runCli(['nope'])).stderr).toContain('|deploy|preview|audit>');
  });
});

describe('runhq preview tabs', () => {
  it('prints each tab and whether this job may add', async () => {
    respond = () => ({ body: { ok: true, data: {
      tabs: [{ id: 'b', type: 'browser', url: 'http://localhost:5173/' }, { id: 't', type: 'terminal', name: 'dev server', command: 'npm run dev' }],
      update: { allowed: true, permission: 'manage_project', startedBy: 'Ada' },
    } } });
    const r = await runCli(['preview', 'tabs']);
    expect(seen).toEqual([{ method: 'GET', url: API, token: 'tok_1', body: undefined }]);
    expect(r.stdout).toBe([
      'page      http://localhost:5173/',
      'terminal  dev server: npm run dev',
      '',
      'You may add tabs (runhq preview add): Ada has manage_project.',
      '',
    ].join('\n'));
  });
});

describe('runhq preview add', () => {
  it('sends only the flags passed and prints what it added', async () => {
    const added = [{ id: 'b', type: 'browser', url: 'http://localhost:8000/' }, { id: 't', type: 'terminal', name: 'api', command: 'python app.py' }];
    respond = () => ({ body: { ok: true, data: { added, tabs: added } } });
    const r = await runCli(['preview', 'add', '--url', 'http://localhost:8000', '--command=python app.py', '--name', 'api']);
    expect(r.code).toBe(0);
    expect(seen).toEqual([{ method: 'POST', url: API, token: 'tok_1', body: { url: 'http://localhost:8000', command: 'python app.py', name: 'api' } }]);
    expect(r.stdout).toContain('Added to the Preview:\n  page      http://localhost:8000/\n  terminal  api: python app.py\n');
  });

  it('prints the server refusal and exits 1', async () => {
    respond = () => ({ status: 403, body: { ok: false, error: 'To add Preview tabs, … Ask one of them to add the tab in Settings › Tabs.' } });
    const r = await runCli(['preview', 'add', '--url', 'http://localhost:8000']);
    expect(r).toEqual({ code: 1, stdout: '', stderr: 'To add Preview tabs, … Ask one of them to add the tab in Settings › Tabs.\n' });
  });

  it('exits 2 with its own usage for nothing to add, a positional, or an unknown flag, sending nothing', async () => {
    for (const args of [['preview', 'add'], ['preview', 'add', 'http://x'], ['preview', 'add', '--public', 'yes']]) {
      const r = await runCli(args);
      expect(r.code, args.join(' ')).toBe(2);
      expect(r.stderr).toContain('Run `runhq preview help` for every command.');
    }
    expect((await runCli(['preview', 'remove'])).code).toBe(2);
    expect(seen).toEqual([]);
  });
});
