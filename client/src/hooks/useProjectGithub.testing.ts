import { vi } from 'vitest';
import { useAuthStore, useServerStore } from '@runhq/ui';

/**
 * The member's own GitHub installations are read from the BE with their own
 * RunHQ session (`/api/servers/:serverId/github/*`), never through the
 * workspace, which could otherwise act as them on GitHub (59dc5523d).
 */
export function signInToWorkspace() {
  useAuthStore.setState({ token: 'member-session', user: { id: 'u1' } } as never);
  useServerStore.setState({ currentServerId: 'srv_1' } as never);
}
export function stubServer() {
  // Mirrors the real preload connection contract githubApi's conn() checks for:
  // serverUrl + getToken + buildUrl + getHeaders. Missing any of them makes
  // conn() return null and every githubCall silently resolve to null.
  (window as any).server = {
    connection: {
      serverUrl: 'http://test-server',
      getToken: () => 'test-token',
      buildUrl: (path: string) => `http://test-server${path}`,
      getHeaders: (contentType?: string) => ({
        Authorization: 'Bearer test-token',
        ...(contentType ? { 'Content-Type': contentType } : {}),
      }),
    },
  };
}
export function mockFetch(map: Record<string, { status: number; body: any }>) {
  vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
    const key = Object.keys(map).find((k) => url.includes(k)) ?? '';
    const r = map[key] ?? { status: 404, body: {} };
    return Promise.resolve({ ok: r.status < 300, status: r.status, json: () => Promise.resolve(r.body), text: () => Promise.resolve('') } as Response);
  }));
}

