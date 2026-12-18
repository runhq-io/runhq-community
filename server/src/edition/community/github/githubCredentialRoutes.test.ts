import { describe, it, expect } from 'vitest';
import { randomBytes } from 'node:crypto';
import { Hono } from 'hono';
import type { Variables } from '../../../http/routes/deps.js';
import { registerGitHubCredentialRoutes } from './githubCredentialRoutes.js';
import { LocalGitHubCredentials } from './LocalGitHubCredentials.js';
import type { GitHubTokenStore, SavedGitHubToken } from './credentialSources.js';

const fakeToken = () => `test_${randomBytes(16).toString('hex')}`;

class MemoryStore implements GitHubTokenStore {
  value: SavedGitHubToken | null = null;
  read() { return this.value; }
  save(v: SavedGitHubToken) { this.value = v; }
  clear() { this.value = null; }
}

function makeApp(who: { userId?: string; isOwner?: boolean; admin?: boolean }, goodToken: string) {
  const store = new MemoryStore();
  const fetchFn = (async (_url: string | URL, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string>).Authorization;
    return auth === `Bearer ${goodToken}`
      ? new Response(JSON.stringify({ login: 'octocat' }), { status: 200 })
      : new Response(JSON.stringify({ message: 'Bad credentials' }), { status: 401 });
  }) as typeof fetch;
  const credentials = new LocalGitHubCredentials({ store, fetch: fetchFn, ghToken: async () => null });
  const roleService = {
    resolveAgentPermissions: (_s: string, _u: string, _c: string, _cat: unknown, isOwner?: boolean) =>
      isOwner || who.admin ? { administrator: true } : { manage_project: true },
  };
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    if (who.userId) c.set('userId', who.userId);
    c.set('isOwner', !!who.isOwner);
    await next();
  });
  registerGitHubCredentialRoutes(app, { config: { authMode: 'token', serverId: 'ws' } as any, roleService: roleService as any, credentials });
  return { app, store };
}

const put = (app: Hono<{ Variables: Variables }>, body: unknown) =>
  app.request('/settings/github/token', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('Settings › GitHub routes', () => {
  it('are the owner\'s and administrators\' only — reading included', async () => {
    const good = fakeToken();
    const { app, store } = makeApp({ userId: 'member_1' }, good);
    expect((await app.request('/settings/github')).status).toBe(403);
    expect((await put(app, { token: good })).status).toBe(403);
    expect((await app.request('/settings/github/token', { method: 'DELETE' })).status).toBe(403);
    expect(store.value).toBeNull();
    expect((await makeApp({}, good).app.request('/settings/github')).status).toBe(403);
  });

  it('owner saves a verified token, sees the source but never the token, and clears it', async () => {
    const good = fakeToken();
    const { app, store } = makeApp({ userId: 'owner_1', isOwner: true }, good);
    expect((await (await app.request('/settings/github')).json()).data).toMatchObject({ source: 'none', tokenSaved: false });

    const res = await put(app, { token: good });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(good);
    expect(JSON.parse(text).data).toMatchObject({ source: 'pat', login: 'octocat', tokenSaved: true, savedByUserId: 'owner_1' });
    expect(store.value?.token).toBe(good);

    const cleared = await app.request('/settings/github/token', { method: 'DELETE' });
    expect((await cleared.json()).data).toMatchObject({ source: 'none', tokenSaved: false });
    expect(store.value).toBeNull();
  });

  it('refuses a token GitHub rejects (422, nothing saved) and a malformed body (400)', async () => {
    const { app, store } = makeApp({ userId: 'admin_1', admin: true }, fakeToken());
    const res = await put(app, { token: fakeToken() });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ success: false, code: 'bad_credentials' });
    expect(store.value).toBeNull();
    expect((await put(app, {})).status).toBe(400);
    expect((await put(app, { token: fakeToken(), apiBaseUrl: 'http://ghe.example.com/api/v3' })).status).toBe(400);
  });
});
