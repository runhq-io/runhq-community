import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { createDictationRoutes } from './dictation.js';
import type { Variables } from './deps.js';
import type { DictationService } from '../../services/dictation/DictationService.js';

function app(user: { userId: string | null; isOwner: boolean; interact: boolean }) {
  const service = {
    engines: vi.fn(() => ({ claude: true, codex: true })),
    warm: vi.fn(),
    codexCall: vi.fn(async () => ({ ok: true as const, sdp: 'v=0 answer' })),
  };
  const deps = {
    config: { authMode: 'cloud', serverId: 'srv' },
    roleService: { resolveAgentPermissions: () => (user.isOwner ? { administrator: true } : { interact_agent: user.interact }) },
    dictationService: service as unknown as DictationService,
  } as unknown as Parameters<typeof createDictationRoutes>[0];
  const root = new Hono<{ Variables: Variables }>();
  root.use('*', async (c, next) => {
    c.set('userId', user.userId);
    c.set('isOwner', user.isOwner);
    await next();
  });
  root.route('/api', createDictationRoutes(deps));
  return { root, service };
}

const call = (root: Hono<{ Variables: Variables }>, body: unknown) =>
  root.request('/api/dictation/codex/call', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

describe('dictation routes', () => {
  it('offers the signed-in coder engines to whoever may use the coders, and warms them', async () => {
    const { root, service } = app({ userId: 'u1', isOwner: false, interact: true });
    expect((await (await root.request('/api/dictation/engines')).json()).engines).toMatchObject({ claude: true, codex: true });
    expect(service.warm).toHaveBeenCalledTimes(1);
  });

  it('offers no coder engine to a member who may not use the coders — they dictate on the browser', async () => {
    const { root, service } = app({ userId: 'u2', isOwner: false, interact: false });
    expect((await (await root.request('/api/dictation/engines')).json()).engines).toMatchObject({ claude: false, codex: false });
    expect(service.warm).not.toHaveBeenCalled();
    const res = await call(root, { sdp: 'v=0 offer' });
    expect(res.status).toBe(403);
    expect(service.codexCall).not.toHaveBeenCalled();
  });

  it('answers an offer with the Codex session, passing a well-formed language only', async () => {
    const { root, service } = app({ userId: 'owner', isOwner: true, interact: false });
    const res = await call(root, { sdp: 'v=0 offer', language: 'en-GB' });
    expect(await res.json()).toEqual({ success: true, sdp: 'v=0 answer' });
    await call(root, { sdp: 'v=0 offer', language: 'en"; drop' });
    expect(service.codexCall.mock.calls.map((args) => (args as unknown as [string, { language: string | null }])[1].language)).toEqual(['en-GB', null]);
  });

  it('refuses anything that is not an SDP offer', async () => {
    const { root } = app({ userId: 'owner', isOwner: true, interact: false });
    expect((await call(root, { sdp: 'hello' })).status).toBe(400);
    expect((await call(root, {})).status).toBe(400);
  });

  describe('the chosen engine and RunHQ\'s engines', () => {
    function withCloud(user: { userId: string | null; interact: boolean }) {
      const preferences = new Map<string, string>();
      const cloudDictation = { prices: vi.fn(async () => ({ elevenlabs: 78, openai: 54 })) };
      const root = new Hono<{ Variables: Variables }>();
      root.use('*', async (c, next) => {
        c.set('userId', user.userId);
        c.set('isOwner', false);
        await next();
      });
      root.route('/api', createDictationRoutes({
        config: { authMode: 'cloud', serverId: 'srv' },
        roleService: { resolveAgentPermissions: () => ({ interact_agent: user.interact }) },
        dictationService: { engines: () => ({ claude: true, codex: false }), warm: vi.fn() },
        cloudDictation,
        userUiPreferencesService: {
          get: (_s: string, u: string, k: string) => preferences.get(`${u}:${k}`) ?? null,
          set: (_s: string, u: string, k: string, v: string) => { preferences.set(`${u}:${k}`, v); return v; },
        },
      } as never));
      return { root, cloudDictation };
    }
    const put = (body: unknown) => ({ method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

    it('offers RunHQ\'s engines with their prices, and remembers each person\'s choice', async () => {
      const { root } = withCloud({ userId: 'u1', interact: true });
      expect((await root.request('/api/dictation/engine', put({ engine: 'elevenlabs', userId: 'other' }))).status).toBe(200);
      expect(await (await root.request('/api/dictation/engines')).json()).toEqual({
        success: true,
        engines: { claude: true, codex: false, elevenlabs: true, deepgram: false, openai: true },
        chosen: 'elevenlabs',
        prices: { elevenlabs: 78, openai: 54 },
      });
      expect((await root.request('/api/dictation/engine', put({ engine: 'whisper' }))).status).toBe(400);
    });

    it('offers nothing that spends the owner\'s credit to a member who may not use the coders', async () => {
      const { root, cloudDictation } = withCloud({ userId: 'u2', interact: false });
      const body = await (await root.request('/api/dictation/engines')).json();
      expect(body.engines).toEqual({ claude: false, codex: false, elevenlabs: false, deepgram: false, openai: false });
      expect(cloudDictation.prices).not.toHaveBeenCalled();
    });
  });
});
