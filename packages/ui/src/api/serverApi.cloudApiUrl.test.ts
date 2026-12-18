import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * An EMPTY `apiUrl` is a deliberate signal, not a missing value.
 *
 * `platform-web.ts` sets `apiUrl: ''` whenever the client should address the
 * console BE on its OWN origin and let the dev/preview proxy forward it. A
 * fallback to the PRODUCTION console once made a client served from a laptop,
 * pointed at a local BE, quietly read and write production data instead: the
 * value is used exactly as the host configured it.
 */

const env = { isDev: false, apiUrl: '', consoleUrl: '' };
vi.mock('../platform', () => ({ platform: () => ({ env }) }));
vi.mock('../stores/authStore', () => ({
  useAuthStore: { getState: () => ({ user: null, token: null }) },
}));

import { initServerApi } from './serverApi';

describe('app.getConfig().cloudApiUrl', () => {
  let api: ReturnType<typeof initServerApi>;

  beforeEach(() => {
    env.isDev = false;
    env.apiUrl = '';
    api = initServerApi();
  });

  it('keeps an empty apiUrl empty — same origin, via the proxy', async () => {
    const config = await api.app.getConfig();
    expect(config.cloudApiUrl).toBe('');
  });

  it('uses a configured apiUrl as given', async () => {
    env.apiUrl = 'http://localhost:9000';
    expect((await api.app.getConfig()).cloudApiUrl).toBe('http://localhost:9000');
  });
});
