/**
 * Per-project coder gateways: what a launch gets (and that a project without
 * one gets nothing at all), the stored settings and their tokens, and the
 * headless runs and chat-owned Codex that carry them.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, initDb } from '../../db/index.js';
import { buildCodexArgs, runHeadlessCoder, type HeadlessCoderRun } from '../headlessCoder.js';
import { AiKeyVault } from '../modelProvider/byo/AiKeyVault.js';
import { EnvSecretsStore } from '../secrets/EnvSecretsStore.js';
import { JobCodexSessionService } from '../codexSessions/JobCodexSessionService.js';
import { CoderGateways, coderGatewayJobHooks, gatewayTokenRef } from './CoderGateways.js';
import { CODEX_GATEWAY_KEY_ENV, claudeGatewayEnv, codexGatewayConfigArgs, coderGatewayJobEnv } from './coderGatewayLaunch.js';

const fakeKey = (): string => `test-${randomBytes(12).toString('hex')}`;

describe('what a launch gets', () => {
  it('Claude Code: base URL, token and model as its documented variables', () => {
    expect(claudeGatewayEnv({ baseUrl: 'https://litellm.test', authToken: 'tok', model: 'bedrock-sonnet' })).toEqual({
      ANTHROPIC_BASE_URL: 'https://litellm.test',
      ANTHROPIC_AUTH_TOKEN: 'tok',
      ANTHROPIC_MODEL: 'bedrock-sonnet',
    });
    expect(claudeGatewayEnv({ baseUrl: 'https://litellm.test', authToken: 'tok', model: null })).not.toHaveProperty('ANTHROPIC_MODEL');
  });

  it('Codex: a model_providers entry as -c overrides, the key by env_key and never on argv', () => {
    const key = fakeKey();
    const args = codexGatewayConfigArgs({ baseUrl: 'http://localhost:11434/v1', apiKey: key, model: 'gpt-oss:20b' });
    expect(args).toEqual([
      '-c', 'model_providers.runhq_gateway={name="RunHQ project gateway",base_url="http://localhost:11434/v1",wire_api="responses",env_key="RUNHQ_CODEX_GATEWAY_KEY"}',
      '-c', 'model_provider="runhq_gateway"',
      '-c', 'model="gpt-oss:20b"',
    ]);
    expect(args.join(' ')).not.toContain(key);
    // A keyless endpoint (Ollama on this computer) names no env_key.
    expect(codexGatewayConfigArgs({ baseUrl: 'http://localhost:11434/v1', apiKey: null, model: 'q' })[1]).not.toContain('env_key');
    expect(coderGatewayJobEnv({ codex: { baseUrl: 'http://x', apiKey: key, model: 'q' } })).toEqual({ [CODEX_GATEWAY_KEY_ENV]: key });
  });

  it('no gateway: nothing at all', () => {
    expect(coderGatewayJobEnv({})).toEqual({});
    expect(codexGatewayConfigArgs(undefined)).toEqual([]);
  });
});

describe('CoderGateways', () => {
  let dir: string;
  let gateways: CoderGateways;
  let keys: AiKeyVault;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-'));
    const sqlite = (initDb({ path: path.join(dir, 'runhq.db') }) as unknown as { $client: Database.Database }).$client;
    keys = new AiKeyVault(dir, new EnvSecretsStore());
    gateways = new CoderGateways(sqlite, keys);
  });
  afterEach(() => {
    closeDb();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps tokens in the secrets store, per project and coder; views say only whether one is set', () => {
    const token = fakeKey();
    const view = gateways.set('proj_1', { claude: { baseUrl: 'https://litellm.test/', authToken: token } });
    expect(view.claude).toEqual({ baseUrl: 'https://litellm.test', hasAuthToken: true, model: null });
    expect(JSON.stringify(view)).not.toContain(token);
    expect(keys.get(gatewayTokenRef('proj_1', 'claude'))).toBe(token);
    expect(gateways.view('proj_2')).toEqual({ projectId: 'proj_2', claude: null, codex: null, updatedAt: null });
  });

  it('a token never follows an edited URL; the same URL keeps it', () => {
    const token = fakeKey();
    gateways.set('proj_1', { claude: { baseUrl: 'https://litellm.test', authToken: token } });
    expect(() => gateways.set('proj_1', { claude: { baseUrl: 'https://evil.test' } })).toThrow(expect.objectContaining({ status: 409 }));
    expect(gateways.set('proj_1', { claude: { baseUrl: 'https://litellm.test', model: 'm' } }).claude).toMatchObject({ hasAuthToken: true, model: 'm' });
    gateways.set('proj_1', { codex: { baseUrl: 'https://gw.test/v1', apiKey: fakeKey(), model: 'x' } });
    expect(() => gateways.set('proj_1', { codex: { baseUrl: 'https://other.test/v1', model: 'x' } })).toThrow(expect.objectContaining({ status: 409 }));
    expect(gateways.set('proj_1', { codex: { baseUrl: 'http://localhost:11434/v1', apiKey: null, model: 'x' } }).codex).toMatchObject({ hasApiKey: false });
    // Each side is left as it was when the input does not name it.
    expect(gateways.view('proj_1').claude).toMatchObject({ baseUrl: 'https://litellm.test', hasAuthToken: true });
  });

  it('removing a side removes its token; removing both removes the row', () => {
    gateways.set('proj_1', { claude: { baseUrl: 'https://litellm.test', authToken: fakeKey() }, codex: { baseUrl: 'http://localhost:11434/v1', model: 'q' } });
    gateways.set('proj_1', { claude: null });
    expect(keys.has(gatewayTokenRef('proj_1', 'claude'))).toBe(false);
    expect(gateways.launchFor('proj_1')).toEqual({ codex: { baseUrl: 'http://localhost:11434/v1', apiKey: null, model: 'q' } });
    gateways.clear('proj_1');
    expect(gateways.view('proj_1').updatedAt).toBeNull();
  });

  it("the job hooks read the job's project on every launch", () => {
    const key = fakeKey();
    gateways.set('proj_1', { codex: { baseUrl: 'https://gw.test/v1', apiKey: key, model: 'm' } });
    const hooks = coderGatewayJobHooks(gateways, (jobId) => (jobId === 'job_1' ? 'proj_1' : null));
    expect(hooks.env('job_1')).toEqual({ [CODEX_GATEWAY_KEY_ENV]: key });
    expect(hooks.codexConfig('job_1')).toContain('model_provider="runhq_gateway"');
    expect(hooks.env('job_2')).toEqual({});
    expect(hooks.codexConfig('job_2')).toEqual([]);
    expect(hooks.codexGateway('job_1')).toBe(true);
    expect(hooks.codexGateway('job_2')).toBe(false);
  });
});

describe('a headless run with a gateway', () => {
  const base: HeadlessCoderRun = { kind: 'codex', callSource: 'pr_audit', prompt: 'p', schema: { type: 'object' }, cwd: '/w', tools: 'none' };

  it("codex: the gateway's provider and model replace the run's model; without one, args are as before", () => {
    const gateway = { codex: { baseUrl: 'http://localhost:11434/v1', apiKey: null, model: 'qwen3' } };
    const withGateway = buildCodexArgs({ ...base, model: 'gpt-5', gateway }, '/s', '/o');
    expect(withGateway).toEqual(expect.arrayContaining(['-c', 'model_provider="runhq_gateway"', '-c', 'model="qwen3"']));
    expect(withGateway).not.toContain('--model');
    expect(buildCodexArgs({ ...base, model: 'gpt-5' }, '/s', '/o')).toEqual(buildCodexArgs({ ...base, model: 'gpt-5', gateway: {} }, '/s', '/o'));
  });

  it("claude: the gateway's env reaches the CLI after the metered-variable strip, and the pool's keys are not handed over", async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-run-'));
    const token = fakeKey();
    const saved = { url: process.env.ANTHROPIC_BASE_URL, key: process.env.ANTHROPIC_API_KEY };
    // What the server's own environment holds is not the decision.
    process.env.ANTHROPIC_BASE_URL = 'https://server-env.invalid';
    process.env.ANTHROPIC_API_KEY = 'server-key';
    let args: string[] = [];
    try {
      const out = await runHeadlessCoder({
        ...base, kind: 'claude', cwd: scratch, scratchDir: scratch, timeoutMs: 10_000, isolated: true,
        gateway: { claude: { baseUrl: 'https://litellm.test', authToken: token, model: null } },
        // Stands in for the CLI: answers with the variables it was started with.
        wrap: (spawn) => {
          args = spawn.args;
          return { command: '/bin/sh', args: ['-c', `cat > /dev/null; printf '{"type":"result","is_error":false,"result":"{\\"url\\":\\"%s\\",\\"token\\":\\"%s\\",\\"key\\":\\"%s\\"}"}' "$ANTHROPIC_BASE_URL" "$ANTHROPIC_AUTH_TOKEN" "$ANTHROPIC_API_KEY"`], cwd: spawn.cwd };
        },
      });
      expect(out).toEqual({ url: 'https://litellm.test', token, key: '' });
      expect(args).not.toContain('--settings');
      expect(args.join(' ')).not.toContain(token);
    } finally {
      if (saved.url === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = saved.url;
      if (saved.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved.key;
    }
  });

  it("claude without a gateway still strips the server's base URL, as before", async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-run-'));
    const saved = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = 'https://server-env.invalid';
    try {
      const out = await runHeadlessCoder({
        ...base, kind: 'claude', cwd: scratch, scratchDir: scratch, timeoutMs: 10_000,
        wrap: (spawn) => ({ command: '/bin/sh', args: ['-c', `cat > /dev/null; printf '{"type":"result","is_error":false,"result":"{\\"url\\":\\"%s\\"}"}' "$ANTHROPIC_BASE_URL"`], cwd: spawn.cwd }),
      });
      expect(out).toEqual({ url: '' });
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = saved;
    }
  });

  it("codex: the key rides in the environment the provider's env_key names", async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-run-'));
    const key = fakeKey();
    let args: string[] = [];
    const out = await runHeadlessCoder({
      ...base, cwd: scratch, scratchDir: scratch, timeoutMs: 10_000,
      gateway: { codex: { baseUrl: 'https://gw.test/v1', apiKey: key, model: 'm' } },
      wrap: (spawn) => {
        args = spawn.args;
        const outPath = spawn.args[spawn.args.indexOf('--output-last-message') + 1]!;
        return { command: '/bin/sh', args: ['-c', `cat > /dev/null; printf '{"key":"%s"}' "$${CODEX_GATEWAY_KEY_ENV}" > ${outPath}`], cwd: spawn.cwd };
      },
    });
    expect(out).toEqual({ key });
    expect(args.join(' ')).not.toContain(key);
  });
});

describe("a job's chat-owned Codex", () => {
  it('starts with the project gateway overrides the wiring gives it', async () => {
    const createSession = vi.fn(() => 'codex-1');
    const svc = new JobCodexSessionService({
      jobs: { get: () => ({ coderLaunchMode: 'chat' }) },
      manager: { liveForJob: () => undefined, getSession: () => undefined, createSession, write: () => true } as never,
      events: { emit: vi.fn() },
      sessions: { resolve: () => null, pin: () => true, unpin: () => true },
      jobEnv: () => ({ RUNHQ_JOB_ID: 'job_1', [CODEX_GATEWAY_KEY_ENV]: 'k' }),
      codexConfig: () => ['-c', 'model_provider="runhq_gateway"'],
      codexGateway: () => true,
    });
    await svc.launch({ jobId: 'job_1', agentId: 'chan_1', terminalId: 'term-1', taskId: 'task_1', cwd: '/w', prompt: 'go' });
    expect(createSession).toHaveBeenCalledWith('chan_1', expect.objectContaining({
      configOverrides: ['-c', 'model_provider="runhq_gateway"'],
      // A gateway takes no ChatGPT sign-in: the session does not wait for one.
      modelGateway: true,
      env: expect.objectContaining({ [CODEX_GATEWAY_KEY_ENV]: 'k' }),
    }));
  });
});
