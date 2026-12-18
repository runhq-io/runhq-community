/**
 * The server-scoped sign-in (`/coders/{claude,codex}/…`) — the accounts the
 * server's coder agents run on, reached from the chat dock's agent picker
 * where there may be no channel at all. Same handlers as the channel scope;
 * what differs, and what is tested here, is the gate.
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { createCoderAccountRoutes } from './coderLogin.js';
import { CodexLoginService } from '../../services/codexSessions/CodexLoginService.js';
import type { RouteDeps, Variables } from './deps.js';

function appFor(options: { serverPerms?: Record<string, boolean>; flags?: Record<string, boolean>; isOwner?: boolean; coderSignInOwnerOnly?: boolean } = {}) {
  const serverPerms = options.serverPerms ?? { manage_agent: true };
  const codexLoginService = new CodexLoginService({
    spawnLogin: () => ({
      onData: (cb) => cb('2. Enter this one-time code (expires in 15 minutes)\n   WXYZ-98765\n https://auth.openai.com/codex/device\n'),
      onExit: () => undefined,
      kill: () => undefined,
    }),
    runStatus: async () => ({ output: 'Not logged in', exitCode: 1 }),
    runWithInput: async () => ({ output: '', exitCode: 0 }),
  });
  const claudeLoginService = {
    status: async () => ({ loggedIn: false, authMethod: null, email: null, subscriptionType: null, apiKeySource: null, apiProvider: null }),
    current: () => ({ phase: 'idle' }),
    cancel: () => ({ phase: 'idle' }),
  } as unknown as RouteDeps['claudeLoginService'];
  const deps = {
    // The coder-chat flag is OFF: the dock's agents still need a sign-in.
    config: { authMode: 'token', serverId: 'ws_t', dataDir: '/tmp', flags: { CLAUDE_CODE_TAB: false, ...options.flags } } as unknown as RouteDeps['config'],
    roleService: { resolveAgentPermissions: () => serverPerms } as unknown as RouteDeps['roleService'],
    claudeLoginService,
    codexLoginService,
    serverModel: { status: () => ({ provider: null, hostedAi: !options.coderSignInOwnerOnly, coderSignInOwnerOnly: options.coderSignInOwnerOnly === true }) } as unknown as RouteDeps['serverModel'],
  };
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'u1');
    c.set('isOwner', options.isOwner === true);
    await next();
  });
  app.route('', createCoderAccountRoutes(deps));
  return app;
}

describe('/coders/:kind/login — the server\'s coder accounts', () => {
  it('answers for either coder with the server-level manage_agent, even with the coder chat off', async () => {
    const app = appFor();
    const claude = await (await app.request('/coders/claude/login')).json();
    expect(claude).toMatchObject({ success: true, status: { loggedIn: false }, login: { phase: 'idle' } });
    const started = await (await app.request('/coders/codex/login/start', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).json();
    expect(started.login).toMatchObject({ phase: 'awaiting-approval', code: 'WXYZ-98765' });
  });

  it('is refused without manage_agent — the account is every agent\'s, not the caller\'s', async () => {
    const app = appFor({ serverPerms: { view_agent: true } });
    expect((await app.request('/coders/claude/login')).status).toBe(403);
    expect((await app.request('/coders/codex/logout', { method: 'POST' })).status).toBe(403);
  });

  it('lets an administrator through', async () => {
    const app = appFor({ serverPerms: { administrator: true } });
    expect((await app.request('/coders/codex/login')).status).toBe(200);
  });
});

describe("/coders/:kind/login on a plan without RunHQ AI — the sign-in is the computer owner's", () => {
  const post = (app: ReturnType<typeof appFor>, path: string) =>
    app.request(path, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });

  it('refuses a member who may manage agents: they cannot sign an account in, enter its code, or sign the owner out', async () => {
    const app = appFor({ coderSignInOwnerOnly: true });
    for (const path of ['/coders/codex/login/start', '/coders/claude/login/start', '/coders/claude/login/code', '/coders/codex/logout', '/coders/claude/logout', '/coders/claude/login/cancel', '/coders/codex/login/cancel']) {
      const res = await post(app, path);
      expect([path, res.status]).toEqual([path, 403]);
      expect(await res.json()).toMatchObject({ success: false, code: 'owner_sign_in_only' });
    }
  });

  it('still shows that member whether the workspace is signed in', async () => {
    const app = appFor({ coderSignInOwnerOnly: true });
    expect((await app.request('/coders/claude/login')).status).toBe(200);
    expect((await app.request('/coders/codex/login')).status).toBe(200);
  });

  it('lets the owner sign in', async () => {
    const app = appFor({ coderSignInOwnerOnly: true, isOwner: true });
    const started = await (await post(app, '/coders/codex/login/start')).json();
    expect(started.login).toMatchObject({ phase: 'awaiting-approval' });
  });

  it('on a plan with RunHQ AI a member with manage_agent signs in as before', async () => {
    const started = await (await post(appFor(), '/coders/codex/login/start')).json();
    expect(started.login).toMatchObject({ phase: 'awaiting-approval' });
  });
});
