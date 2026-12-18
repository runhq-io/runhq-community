import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runhqCliScript } from './runhqCli.js';

const RUNHQ_CLI_SCRIPT = runhqCliScript();

/**
 * `runhq audit` end to end: the real installed script, run by node (as
 * CommonJS and as ESM) against a stand-in for /api/jobs/:id/audit/report.
 * Pinned: the request it sends (the file's JSON, the job's token), what it
 * prints, its exit codes, and that a broken file is refused before any request.
 * What a report may hold is the server's to check (DeployService tests).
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
  root = realpathSync(mkdtempSync(join(tmpdir(), 'runhq-audit-cli-')));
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

const REPORT = { summary: 'Full audit.', findings: [], coverage: { complete: true, notReviewed: null } };

describe('runhq audit', () => {
  for (const [label, script] of [['CommonJS', () => cliPath], ['ESM', () => esmCliPath]] as const) {
    it(`report sends the file to the job's audit route and prints the verdict (${label})`, async () => {
      const file = join(root, `answer-${label}.json`);
      writeFileSync(file, JSON.stringify(REPORT));
      respond = () => ({ body: { ok: true, data: { outcome: 'passed', runs: [{ recordId: 'd1', environmentName: 'staging', deployRunning: true }] } } });
      const r = await runCli(['audit', 'report', file], { script: script() });
      expect(r).toMatchObject({ code: 0, stderr: '' });
      expect(r.stdout).toBe('Audit reported: passed. Recorded on the deploy to staging. This job is done.\n');
      expect(seen).toEqual([{ method: 'POST', url: '/api/jobs/job1/audit/report', token: 'tok_1', body: REPORT }]);
    });
  }

  it('says when the deploy had already ended', async () => {
    const file = join(root, 'late.json');
    writeFileSync(file, JSON.stringify(REPORT));
    respond = () => ({ body: { ok: true, data: { outcome: 'blocked', runs: [{ recordId: 'd1', environmentName: 'production', deployRunning: false }] } } });
    const r = await runCli(['audit', 'report', file]);
    expect(r.stdout).toContain('Audit reported: blocked. Recorded on the deploy to production (that deploy had already ended; the result is recorded with it).');
  });

  it('prints the server\'s refusal and exits 1', async () => {
    const file = join(root, 'bad.json');
    writeFileSync(file, JSON.stringify({ summary: 'x' }));
    respond = () => ({ status: 400, body: { ok: false, error: 'The report was not accepted: `coverage.complete` must be true or false. Correct it and send it again.' } });
    const r = await runCli(['audit', 'report', file]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('`coverage.complete` must be true or false');
  });

  it('refuses a file that is missing or not JSON before sending anything', async () => {
    const notJson = join(root, 'notjson.json');
    writeFileSync(notJson, '{ summary: nope');
    expect((await runCli(['audit', 'report', notJson])).stderr).toMatch(/is not valid JSON/);
    expect((await runCli(['audit', 'report', join(root, 'missing.json')])).stderr).toMatch(/Cannot read/);
    const usage = await runCli(['audit', 'report']);
    expect(usage.code).toBe(2);
    expect(seen).toEqual([]);
  });

  it('help works in any shell and carries the exact answer schema', async () => {
    const r = await runCli(['audit', 'help'], { env: { RUNHQ_JOB_ID: undefined, RUNHQ_READY_TOKEN: undefined } });
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('runhq audit report <file.json>');
    expect(r.stdout).toContain('"coverage"');
    expect(r.stdout).toContain('"notReviewed"');
    expect((await runCli(['audit'], { env: { RUNHQ_JOB_ID: undefined } })).stdout).toContain('runhq audit report');
  });
});
