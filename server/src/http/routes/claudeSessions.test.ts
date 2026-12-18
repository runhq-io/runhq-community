/**
 * Claude Code conversation listing — the discovery half of terminal ⇄ chat
 * continuity.
 *
 * Driven against a real transcript directory rather than a mocked catalog: the
 * whole point of the route is that it finds conversations RunHQ never started,
 * so faking the store would test nothing.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono } from 'hono';
import { createClaudeSessionRoutes } from './claudeSessions.js';
import { ClaudeSessionCatalog } from '../../services/claudeSessions/ClaudeSessionCatalog.js';
import { projectSlug } from '../../services/claudeSessions/transcriptPaths.js';
import { CodexLoginService } from '../../services/codexSessions/CodexLoginService.js';
import type { RouteDeps, Variables } from './deps.js';

const SID_A = 'aaaaaaaa-1111-2222-3333-444444444444';
const SID_B = 'bbbbbbbb-1111-2222-3333-444444444444';

describe('GET /agents/:id/claude/sessions', () => {
  let home: string;
  let projectDir: string;
  let transcripts: string;

  function userLine(text: string, cwd: string): string {
    return (
      JSON.stringify({
        type: 'user',
        cwd,
        gitBranch: 'main',
        timestamp: '2026-09-01T12:00:00.000Z',
        uuid: `u-${text}`,
        message: { role: 'user', content: text },
      }) + '\n'
    );
  }

  function appFor(options: {
    perms?: Record<string, boolean>;
    flagOn?: boolean;
    job?: { projectId: string; untrusted?: boolean } | null;
    liveInstanceFor?: (cwd: string, sessionId: string) => string | undefined;
  } = {}) {
    const perms = options.perms ?? { view_agent: true, interact_agent: true };
    const deps = {
      config: {
        authMode: 'token',
        serverId: 'ws_t',
        dataDir: home,
        flags: { CLAUDE_CODE_TAB: options.flagOn ?? true },
      } as unknown as RouteDeps['config'],
      roleService: {
        resolveAgentPermissions: () => perms,
        hasPermission: () => false,
        hasAgentPermission: (
          _serverId: string,
          _userId: string,
          _agentId: string,
          permission: string,
        ) => perms[permission] === true,
      } as unknown as RouteDeps['roleService'],
      channelService: { get: (id: string) => (id === 'chan-1' ? { projectId: 'p1' } : null) },
      projectService: { get: (id: string) => (id === 'p1' ? { startingFolder: projectDir } : null) },
      jobService: { listByChannel: () => (options.job ? [options.job] : []) },
      claudeCodeManager: options.liveInstanceFor
        ? { liveInstanceFor: options.liveInstanceFor }
        : undefined,
    } as unknown as RouteDeps;

    const app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => {
      c.set('userId', 'u1');
      c.set('isOwner', false);
      await next();
    });
    app.route('', createClaudeSessionRoutes(deps, new ClaudeSessionCatalog({ homeDir: home })));
    return app;
  }

  const list = async (app: Hono<{ Variables: Variables }>) => {
    const res = await app.request('/agents/chan-1/claude/sessions');
    return { status: res.status, body: await res.json() };
  };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-routes-'));
    projectDir = path.join(home, 'work', 'demo');
    fs.mkdirSync(projectDir, { recursive: true });
    transcripts = path.join(home, '.claude', 'projects', projectSlug(projectDir));
    fs.mkdirSync(transcripts, { recursive: true });
  });
  afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

  it('lists conversations found in the project folder, newest first', async () => {
    // These were written by the CLI, not by RunHQ — exactly the case that makes
    // a terminal conversation resumable from the chat surface.
    fs.writeFileSync(path.join(transcripts, `${SID_A}.jsonl`), userLine('older question', projectDir));
    fs.utimesSync(path.join(transcripts, `${SID_A}.jsonl`), new Date('2026-08-01'), new Date('2026-08-01'));
    fs.writeFileSync(path.join(transcripts, `${SID_B}.jsonl`), userLine('newer question', projectDir));

    const { status, body } = await list(appFor());
    expect(status).toBe(200);
    expect(body.cwd).toBe(projectDir);
    expect(body.sessions.map((s: { sessionId: string }) => s.sessionId)).toEqual([SID_B, SID_A]);
    expect(body.sessions[0].title).toBe('newer question');
  });

  it('is empty, not an error, when the CLI has never run in this project', async () => {
    const { status, body } = await list(appFor());
    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, sessions: [] });
  });

  it('says which conversation is already open, so the client does not offer a doomed resume', async () => {
    fs.writeFileSync(path.join(transcripts, `${SID_A}.jsonl`), userLine('in progress', projectDir));

    const { body } = await list(
      appFor({ liveInstanceFor: (_cwd, sessionId) => (sessionId === SID_A ? 'claude-7' : undefined) }),
    );
    expect(body.sessions[0].liveInstanceId).toBe('claude-7');
  });

  it('reports no live attachment when Claude Code is not running any', async () => {
    fs.writeFileSync(path.join(transcripts, `${SID_A}.jsonl`), userLine('idle', projectDir));
    const { body } = await list(appFor());
    expect(body.sessions[0].liveInstanceId).toBeNull();
  });

  it('offers nothing for a confined job, which has no chat surface at all', async () => {
    fs.writeFileSync(path.join(transcripts, `${SID_A}.jsonl`), userLine('confined work', projectDir));
    const { status, body } = await list(appFor({ job: { projectId: 'p1', untrusted: true } }));
    expect(status).toBe(200);
    expect(body).toMatchObject({ sessions: [], unavailable: true });
  });

  it('requires permission to view the channel', async () => {
    const { status } = await list(appFor({ perms: {} }));
    expect(status).toBe(403);
  });

  it('refuses when the feature is switched off', async () => {
    const { status } = await list(appFor({ flagOn: false }));
    expect(status).toBe(403);
  });
});

/**
 * Signing the workspace out from the chat.
 *
 * There is one Claude credential per workspace, so this route ends Claude for
 * every session in it — gated like the sign-in, and answering with what the
 * CLI says afterwards rather than with the fact that the command ran.
 */
describe('POST /agents/:id/claude/logout', () => {
  function appFor(options: { perms?: Record<string, boolean>; signOut?: () => Promise<unknown>; untrusted?: boolean; service?: boolean } = {}) {
    const perms = options.perms ?? { view_agent: true, interact_agent: true, manage_agent: true };
    const deps = {
      config: { authMode: 'token', serverId: 'ws_t', dataDir: '/tmp', flags: { CLAUDE_CODE_TAB: true } } as unknown as RouteDeps['config'],
      roleService: {
        resolveAgentPermissions: () => perms,
        hasPermission: () => false,
        hasAgentPermission: (_s: string, _u: string, _a: string, permission: string) => perms[permission] === true,
      } as unknown as RouteDeps['roleService'],
      channelService: { get: () => ({ projectId: 'p1' }) },
      projectService: { get: () => ({ startingFolder: '/tmp' }) },
      jobService: { listByChannel: () => (options.untrusted ? [{ projectId: 'p1', untrusted: true }] : []) },
      claudeLoginService:
        options.service === false
          ? undefined
          : ({
              signOut: options.signOut ?? (async () => ({ signedOut: true, status: { loggedIn: false, authMethod: null, email: null, subscriptionType: null, apiKeySource: null, apiProvider: 'firstParty' } })),
              current: () => ({ phase: 'idle' }),
            } as unknown as RouteDeps['claudeLoginService']),
    } as unknown as RouteDeps;

    const app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => {
      c.set('userId', 'u1');
      c.set('isOwner', false);
      await next();
    });
    app.route('', createClaudeSessionRoutes(deps, new ClaudeSessionCatalog({ homeDir: '/tmp' })));
    return app;
  }

  const post = (app: ReturnType<typeof appFor>) => app.request('/agents/chan-1/claude/logout', { method: 'POST' });

  it('signs out and reports the status the CLI gave afterwards', async () => {
    const res = await post(appFor());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.status.loggedIn).toBe(false);
  });

  it('needs manage_agent — the credential is the whole workspace\'s, not the caller\'s', async () => {
    const res = await post(appFor({ perms: { view_agent: true, interact_agent: true } }));
    expect(res.status).toBe(403);
  });

  it('is refused for a confined job, which has no chat to sign out of', async () => {
    const res = await post(appFor({ untrusted: true }));
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('CLAUDE_CHAT_UNAVAILABLE');
  });

  it('says so, without claiming success, when the workspace is somehow still signed in', async () => {
    const signedIn = { loggedIn: true, authMethod: 'claude.ai', email: 'me@x', subscriptionType: 'max', apiKeySource: null, apiProvider: 'firstParty' };
    const res = await post(appFor({ signOut: async () => ({ signedOut: false, status: signedIn, error: 'still signed in' }) }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error).toBe('still signed in');
    expect(body.status.loggedIn).toBe(true);
  });

  it('is 503 where Claude Code is not wired up at all', async () => {
    const res = await post(appFor({ service: false }));
    expect(res.status).toBe(503);
  });
});

/**
 * Signing the workspace in to (and out of) Codex from the chat — the same
 * gate as Claude's, over a real CodexLoginService whose CLI is faked at the
 * process boundary.
 */
describe('/agents/:id/codex/login', () => {
  function appFor(options: { perms?: Record<string, boolean>; untrusted?: boolean; service?: boolean } = {}) {
    const perms = options.perms ?? { view_agent: true, interact_agent: true, manage_agent: true };
    let loggedIn: 'no' | 'chatgpt' | 'api_key' = 'no';
    const inputCalls: Array<{ args: string[]; input: string }> = [];
    const service = new CodexLoginService({
      spawnLogin: () => ({
        onData: (cb) => cb('2. Enter this one-time code (expires in 15 minutes)\n   ABCD-12345\n1. https://auth.openai.com/codex/device\n'),
        onExit: () => undefined,
        kill: () => undefined,
      }),
      runStatus: async () => (loggedIn === 'no'
        ? { output: 'Not logged in', exitCode: 1 }
        : { output: loggedIn === 'chatgpt' ? 'Logged in using ChatGPT' : 'Logged in using an API key - sk-***7890', exitCode: 0 }),
      runWithInput: async (_bin, args, _env, input) => {
        inputCalls.push({ args, input });
        loggedIn = args[0] === 'logout' ? 'no' : 'api_key';
        return { output: '', exitCode: 0 };
      },
      readAccount: () => ({ email: 'me@x', planType: 'plus' }),
    });
    const deps = {
      config: { authMode: 'token', serverId: 'ws_t', dataDir: '/tmp', flags: { CLAUDE_CODE_TAB: true } } as unknown as RouteDeps['config'],
      roleService: {
        resolveAgentPermissions: () => perms,
        hasPermission: () => false,
        hasAgentPermission: (_s: string, _u: string, _a: string, permission: string) => perms[permission] === true,
      } as unknown as RouteDeps['roleService'],
      channelService: { get: () => ({ projectId: 'p1' }) },
      projectService: { get: () => ({ startingFolder: '/tmp' }) },
      jobService: { listByChannel: () => (options.untrusted ? [{ projectId: 'p1', untrusted: true }] : []) },
      codexLoginService: options.service === false ? undefined : service,
    } as unknown as RouteDeps;

    const app = new Hono<{ Variables: Variables }>();
    app.use('*', async (c, next) => {
      c.set('userId', 'u1');
      c.set('isOwner', false);
      await next();
    });
    app.route('', createClaudeSessionRoutes(deps, new ClaudeSessionCatalog({ homeDir: '/tmp' })));
    return { app, inputCalls };
  }

  const post = (app: Hono<{ Variables: Variables }>, p: string, body?: unknown) =>
    app.request(`/agents/chan-1/codex/${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

  it('reports the CLI\'s status and where the sign-in stands', async () => {
    const { app } = appFor();
    const body = await (await app.request('/agents/chan-1/codex/login')).json();
    expect(body).toEqual({ success: true, status: { loggedIn: false, authMode: null, email: null, planType: null, apiKeyHint: null }, login: { phase: 'idle' } });
  });

  it('starts a device-code sign-in by default and returns the link and code to show', async () => {
    const { app } = appFor();
    const body = await (await post(app, 'login/start', {})).json();
    expect(body.success).toBe(true);
    expect(body.login).toMatchObject({ phase: 'awaiting-approval', method: 'chatgpt', url: 'https://auth.openai.com/codex/device', code: 'ABCD-12345' });
    const cancelled = await (await post(app, 'login/cancel')).json();
    expect(cancelled.login).toEqual({ phase: 'idle' });
  });

  it('signs in with an API key without echoing the key back', async () => {
    const { app, inputCalls } = appFor();
    const res = await post(app, 'login/start', { method: 'api-key', apiKey: 'sk-secret-7890' });
    const text = await res.text();
    expect(text).not.toContain('sk-secret-7890');
    expect(JSON.parse(text).login).toMatchObject({ phase: 'done', status: { loggedIn: true, authMode: 'api_key', apiKeyHint: 'sk-***7890' } });
    expect(inputCalls[0]).toEqual({ args: ['login', '--with-api-key'], input: 'sk-secret-7890\n' });
  });

  it('rejects an unknown account type and an API-key sign-in with no key', async () => {
    const { app } = appFor();
    expect((await post(app, 'login/start', { method: 'sso' })).status).toBe(400);
    expect((await post(app, 'login/start', { method: 'api-key' })).status).toBe(400);
  });

  it('signs out and reports the status the CLI gave afterwards', async () => {
    const { app } = appFor();
    await post(app, 'login/start', { method: 'api-key', apiKey: 'sk-1' });
    const body = await (await post(app, 'logout')).json();
    expect(body.success).toBe(true);
    expect(body.status.loggedIn).toBe(false);
  });

  it('needs manage_agent, is refused for a confined job, and is 503 where Codex chat is not wired up', async () => {
    expect((await appFor({ perms: { view_agent: true, interact_agent: true } }).app.request('/agents/chan-1/codex/login')).status).toBe(403);
    const confined = await appFor({ untrusted: true }).app.request('/agents/chan-1/codex/login');
    expect(confined.status).toBe(403);
    expect((await confined.json()).code).toBe('CLAUDE_CHAT_UNAVAILABLE');
    expect((await appFor({ service: false }).app.request('/agents/chan-1/codex/login')).status).toBe(503);
  });
});
