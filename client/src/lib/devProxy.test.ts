/**
 * The vite dev proxy in RunHQ Community (vite.config.ts): there is no console
 * BE, so everything — the API, local sign-in, /info and the socket — reaches
 * the workspace server, as it does from the built app. The cloud's split
 * between the console BE and the workspace is devProxy.cloud.test.ts.
 */
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { loadConfigFromFile } from 'vite';

type ProxyMap = Record<string, { target: string }>;
let proxy: ProxyMap = {};

// Loaded the way `vite` itself loads it (vite.config.ts belongs to the node
// tsconfig project, so it is not imported into this one).
beforeAll(async () => {
  // This edition's config, whichever edition the run is.
  const before = process.env.RUNHQ_EDITION;
  process.env.RUNHQ_EDITION = 'community';
  try {
    const loaded = await loadConfigFromFile({ command: 'serve', mode: 'development' }, path.resolve(__dirname, '../../vite.config.ts'));
    proxy = (loaded?.config.server?.proxy ?? {}) as ProxyMap;
  } finally {
    if (before === undefined) delete process.env.RUNHQ_EDITION;
    else process.env.RUNHQ_EDITION = before;
  }
});

function proxyFor(url: string): string | undefined {
  // Vite's proxy matches keys in declaration order, first prefix wins.
  const key = Object.keys(proxy).find((prefix) => url.startsWith(prefix));
  return key ? proxy[key].target : undefined;
}

describe('vite dev proxy', () => {
  it('sends the API, sign-in, /info and the socket to the workspace server, and nothing anywhere else', () => {
    const workspace = proxyFor('/api/jobs/j1');
    expect(workspace).toBeDefined();
    for (const url of ['/api/servers/s/session', '/api/evolve/home', '/api/computers', '/auth/login', '/info', '/ws']) {
      expect([url, proxyFor(url)]).toEqual([url, workspace]);
    }
    expect(new Set(Object.values(proxy).map((p) => p.target))).toEqual(new Set([workspace]));
  });
});
