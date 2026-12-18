/**
 * Preview addresses from the server's own announcement: under a loopback
 * preview domain (Community) every port's preview is an origin of the server
 * itself, and opening one in this browser takes a sign-in ticket from the auth
 * backend (the session is a cookie no page can read). The cloud's addresses
 * are unchanged and need none.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configurePlatform } from '../platform';

const backend: { previewTicket?: (port: number) => Promise<{ ticket: string; expiresAt: string }> } = {};
vi.mock('../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ token: null, user: { id: 'u1', name: 'Olive' } }) },
  authBackend: () => (backend.previewTicket ? backend : null),
}));

try {
  configurePlatform({
    storage: { get: async () => null, set: async () => {}, remove: async () => {} },
    secureStorage: { get: async () => null, set: async () => {}, remove: async () => {}, isSecure: true },
    env: { apiUrl: '', consoleUrl: '', isDev: true },
    navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
    timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
  } as any);
} catch {
  // Already configured by an earlier import in this module graph.
}

import { initServerApi } from './serverApi';

class SilentWebSocket {
  static OPEN = 1;
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  constructor(public url: string) {}
  send() {}
  close() {}
}

type Api = {
  connection: { connect: (url: string, token?: string) => Promise<unknown> };
  init: () => Promise<unknown>;
  toProxyUrl: (url: string, opts?: { withToken?: boolean }) => string;
  previewSignInRequired: () => boolean;
  toSignedInProxyUrl: (url: string) => Promise<string>;
};

/** An api connected to `serverUrl` with `token`, whose init answered `data`. */
async function connectedApi(serverUrl: string, token: string, data: Record<string, unknown>): Promise<Api> {
  global.fetch = vi.fn(() => Promise.resolve({ ok: true, json: () => Promise.resolve({ data: { agents: [], channels: [], roles: { roles: [], userRoles: [] }, ...data } }) })) as unknown as typeof fetch;
  const api = initServerApi() as unknown as Api;
  void api.connection.connect(serverUrl, token);
  await api.init();
  return api;
}

const LOOPBACK = { protocol: 'http:', machineLabel: 'local', domain: 'localhost', port: 3001 };

describe('preview addresses and sign-in', () => {
  beforeEach(() => {
    (globalThis as any).WebSocket = SilentWebSocket;
    backend.previewTicket = vi.fn(async () => ({ ticket: 'tkt_1', expiresAt: '' }));
  });
  afterEach(() => {
    delete backend.previewTicket;
    vi.restoreAllMocks();
  });

  it('Community: the port’s own origin on the server, signed in with a ticket for that port', async () => {
    const api = await connectedApi('http://127.0.0.1:3001', '', { previewDomain: 'localhost', loopbackPreviewOrigin: LOOPBACK });
    expect(api.toProxyUrl('http://localhost:5173/a?b=1#h')).toBe('http://5173-local.localhost:3001/a?b=1#h');
    expect(api.previewSignInRequired()).toBe(true);
    expect(await api.toSignedInProxyUrl('http://localhost:5173/a?b=1#h')).toBe('http://5173-local.localhost:3001/a?b=1&__runhq_preview_ticket=tkt_1#h');
    expect(backend.previewTicket).toHaveBeenCalledWith(5173);
    // Anything that is not the workspace's own is opened as it is.
    expect(await api.toSignedInProxyUrl('https://example.com/')).toBe('https://example.com/');
  });

  it('Community, ticket refused: the plain address (the preview then asks to be opened from RunHQ)', async () => {
    backend.previewTicket = vi.fn(async () => { throw new Error('Sign in first.'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const api = await connectedApi('http://127.0.0.1:3001', '', { previewDomain: 'localhost', loopbackPreviewOrigin: LOOPBACK });
    expect(await api.toSignedInProxyUrl('5173')).toBe('http://5173-local.localhost:3001/');
  });

  it('the cloud: the edge’s address with the session token, and no ticket', async () => {
    const api = await connectedApi('https://ws-test.example.test', 'tok', { previewDomain: 'preview.example.com' });
    expect(api.previewSignInRequired()).toBe(false);
    expect(await api.toSignedInProxyUrl('5173')).toBe(api.toProxyUrl('5173'));
    expect(api.toProxyUrl('5173')).toBe('https://ws-test.example.test/preview-proxy/5173/?token=tok');
    expect(backend.previewTicket).not.toHaveBeenCalled();
  });
});
