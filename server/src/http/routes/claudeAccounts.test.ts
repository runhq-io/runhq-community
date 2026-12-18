/**
 * Server settings › Claude accounts — the gate and the wire. What the pool
 * does is ClaudeAccountPool.test.ts; here: who may reach it, how its
 * refusals are answered, and that requests are validated before they reach it.
 */
import { describe, it, expect } from 'vitest';
import { Hono } from 'hono';
import { createClaudeAccountRoutes } from './claudeAccounts.js';
import { ClaudeAccountPoolError } from '../../services/claudeAccounts/ClaudeAccountPool.js';
import type { RouteDeps, Variables } from './deps.js';

const SNAPSHOT = {
  accounts: [],
  settings: { autoSwitch: true, thresholdPercent: 99 },
  lastSwitch: null,
  add: { phase: 'idle' },
  liveUnmanaged: null,
};

function appFor(options: { serverPerms?: Record<string, boolean>; pool?: Record<string, unknown>; ownerOnly?: boolean; isOwner?: boolean; runhq?: boolean } = {}) {
  const calls: Array<[string, unknown]> = [];
  const pool = {
    snapshot: () => SNAPSHOT,
    refreshNow: async () => SNAPSHOT,
    updateSettings: (input: unknown) => { calls.push(['updateSettings', input]); return SNAPSHOT; },
    activate: async (id: string) => { calls.push(['activate', id]); return SNAPSHOT; },
    remove: async (id: string) => { calls.push(['remove', id]); return SNAPSHOT; },
    startAdd: async () => ({ phase: 'awaiting-code', url: 'https://x', error: null }),
    submitAddCode: (code: string) => { calls.push(['code', code]); },
    cancelAdd: () => { calls.push(['cancelAdd', null]); return { phase: 'idle' }; },
    ...options.pool,
  };
  const deps = {
    config: { authMode: 'token', serverId: 'ws_t', dataDir: '/tmp', flags: {} } as unknown as RouteDeps['config'],
    roleService: { resolveAgentPermissions: () => options.serverPerms ?? { manage_agent: true } } as unknown as RouteDeps['roleService'],
    claudeAccountPool: pool as unknown as RouteDeps['claudeAccountPool'],
    ...(options.runhq ? {
      runhqInference: {
        add: async () => { calls.push(['runhq.add', null]); },
        use: async () => { calls.push(['runhq.use', null]); },
        remove: async () => { calls.push(['runhq.remove', null]); },
      } as unknown as RouteDeps['runhqInference'],
    } : {}),
    serverModel: { status: () => ({ provider: null, hostedAi: !options.ownerOnly, coderSignInOwnerOnly: options.ownerOnly === true }) } as unknown as RouteDeps['serverModel'],
  };
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'u1');
    c.set('isOwner', options.isOwner === true);
    await next();
  });
  app.route('', createClaudeAccountRoutes(deps));
  return { app, calls };
}

const json = (body: unknown) => ({ body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
const ID = 'acct_0123456789abcdef';

describe('/coders/claude/accounts', () => {
  it('answers the snapshot to manage_agent', async () => {
    const { app } = appFor();
    const res = await app.request('/coders/claude/accounts');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, data: SNAPSHOT });
  });

  it('refuses everyone without manage_agent — the live account is every coder\'s', async () => {
    const { app, calls } = appFor({ serverPerms: { view_agent: true } });
    expect((await app.request('/coders/claude/accounts')).status).toBe(403);
    expect((await app.request(`/coders/claude/accounts/${ID}/activate`, { method: 'POST' })).status).toBe(403);
    expect((await app.request(`/coders/claude/accounts/${ID}`, { method: 'DELETE' })).status).toBe(403);
    expect((await app.request('/coders/claude/accounts/add/start', { method: 'POST' })).status).toBe(403);
    expect((await app.request('/coders/claude/accounts/settings', { method: 'PUT', ...json({ autoSwitch: false }) })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('turns away ids that are not account ids before they reach the vault', async () => {
    const { app, calls } = appFor();
    expect((await app.request('/coders/claude/accounts/..%2F..%2Fetc/activate', { method: 'POST' })).status).toBe(404);
    expect((await app.request('/coders/claude/accounts/not-an-id', { method: 'DELETE' })).status).toBe(404);
    expect(calls).toEqual([]);
    expect((await app.request(`/coders/claude/accounts/${ID}/activate`, { method: 'POST' })).status).toBe(200);
    expect(calls).toEqual([['activate', ID]]);
  });

  it('answers the pool\'s refusals with their status and reason', async () => {
    const { app } = appFor({
      pool: { activate: async () => { throw new ClaudeAccountPoolError('b@example.com is not signed in. Sign in to it again first.', 409); } },
    });
    const res = await app.request(`/coders/claude/accounts/${ID}/activate`, { method: 'POST' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ success: false, error: 'b@example.com is not signed in. Sign in to it again first.' });
  });

  it('validates the settings it is given', async () => {
    const { app, calls } = appFor();
    expect((await app.request('/coders/claude/accounts/settings', { method: 'PUT', ...json({ autoSwitch: 'yes' }) })).status).toBe(400);
    expect((await app.request('/coders/claude/accounts/settings', { method: 'PUT', ...json({ thresholdPercent: 'high' }) })).status).toBe(400);
    expect((await app.request('/coders/claude/accounts/settings', { method: 'PUT', ...json({ autoSwitch: false, thresholdPercent: 95 }) })).status).toBe(200);
    expect(calls).toEqual([['updateSettings', { autoSwitch: false, thresholdPercent: 95 }]]);
  });

  it('wants a pasted code on one bounded line', async () => {
    const { app, calls } = appFor();
    expect((await app.request('/coders/claude/accounts/add/code', { method: 'POST', ...json({ code: '' }) })).status).toBe(400);
    expect((await app.request('/coders/claude/accounts/add/code', { method: 'POST', ...json({ code: 'x'.repeat(3000) }) })).status).toBe(400);
    expect((await app.request('/coders/claude/accounts/add/code', { method: 'POST', ...json({ code: 'abc#def' }) })).status).toBe(200);
    expect(calls).toEqual([['code', 'abc#def']]);
  });
});

/**
 * Where the sign-in is the owner's alone (coderLogin.ownerSignInGate — RunHQ
 * Free, or a computer whose plan is not known yet), a member with manage_agent
 * can neither put an account on the computer nor take the owner's away, swap
 * it, or change when it is swapped.
 */
describe('/coders/claude/accounts — the owner\'s sign-in', () => {
  const CHANGES: Array<[string, string, unknown?]> = [
    ['PUT', '/coders/claude/accounts/settings', { autoSwitch: false }],
    ['POST', '/coders/claude/accounts/add/start'],
    ['POST', '/coders/claude/accounts/add/code', { code: 'abc' }],
    ['POST', '/coders/claude/accounts/add/cancel'],
    ['POST', '/coders/claude/accounts/runhq'],
    ['POST', '/coders/claude/accounts/runhq/activate'],
    ['DELETE', '/coders/claude/accounts/runhq'],
    ['POST', `/coders/claude/accounts/${ID}/activate`],
    ['DELETE', `/coders/claude/accounts/${ID}`],
  ];
  const send = (app: Hono<{ Variables: Variables }>, [method, path, body]: [string, string, unknown?]) =>
    app.request(path, { method, ...(body ? json(body) : {}) });

  it('refuses a member with manage_agent every route that changes which account is signed in or live', async () => {
    const { app, calls } = appFor({ ownerOnly: true, runhq: true });
    for (const change of CHANGES) {
      const res = await send(app, change);
      expect([change[0], change[1], res.status]).toEqual([change[0], change[1], 403]);
      expect(await res.json()).toMatchObject({ success: false, code: 'owner_sign_in_only' });
    }
    expect(calls).toEqual([]);
  });

  it('still shows that member the accounts and their usage', async () => {
    const { app } = appFor({ ownerOnly: true });
    expect((await app.request('/coders/claude/accounts')).status).toBe(200);
    expect((await app.request('/coders/claude/accounts/refresh', { method: 'POST' })).status).toBe(200);
  });

  it('serves the owner all of them', async () => {
    const { app, calls } = appFor({ ownerOnly: true, isOwner: true, runhq: true });
    for (const change of CHANGES) {
      const res = await send(app, change);
      expect([change[0], change[1], res.status]).toEqual([change[0], change[1], 200]);
    }
    expect(calls.map(([name]) => name)).toEqual(['updateSettings', 'code', 'cancelAdd', 'runhq.add', 'runhq.use', 'runhq.remove', 'activate', 'remove']);
  });

  it('on a plan with RunHQ AI a member with manage_agent does them as before', async () => {
    const { app } = appFor({ runhq: true });
    for (const change of CHANGES) {
      const res = await send(app, change);
      expect([change[0], change[1], res.status]).toEqual([change[0], change[1], 200]);
    }
  });
});
