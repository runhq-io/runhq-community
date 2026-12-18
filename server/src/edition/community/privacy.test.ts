/**
 * Community's privacy registry (./privacy.ts) is complete: every route the Community edition mounts on top of the
 * shared app — sign-in and accounts, the notification inbox, the GitHub token, the web app — is classified there, and
 * nothing else is. The shared registry's completeness is services/privacy/privacy.registry.test.ts.
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { closeDb, getDb, initDb } from '../../db/index.js';
import { PRIVACY_HELPERS, routeKey } from '../../http/privacyRegistry.js';
import { realRoutes, standIn } from '../../services/privacy/routeTable.testing.js';
import { testConfig } from '../../services/privacy/privacyHttpHarness.js';
import type { EditionBootContext, ServerCore } from '../serverEdition.js';
import { createCommunityEdition } from './index.js';
import { COMMUNITY_HTTP_PRIVACY } from './privacy.js';

let dataDir: string | null = null;
afterEach(() => {
  closeDb();
  if (dataDir) fs.rmSync(dataDir, { recursive: true, force: true });
  dataDir = null;
});

/** Every route Community mounts, with each of its parts built the way the server builds them. */
function communityRouteKeys(): Set<string> {
  const shared = new Set(realRoutes().map((r) => routeKey(r.method, r.path)));
  closeDb();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'community-privacy-'));
  fs.chmodSync(dataDir, 0o700);
  initDb({ path: ':memory:' });
  const config = testConfig({
    authMode: 'local',
    dataDir,
    local: { publicHostname: null, trustProxyTls: false, tls: null, webDist: path.join(dataDir, 'web') },
  } as never);
  const stub = standIn();
  const boot: EditionBootContext = { config, db: getDb(), logService: stub as never };
  const edition = createCommunityEdition({});
  edition.createTaskStore(boot);
  edition.createGitHubCredentials(boot);
  edition.createAuthService({ ...boot, options: {} });
  const core = new Proxy({ ...boot, every: () => setInterval(() => undefined, 1 << 30) } as Record<string, unknown>, {
    get: (t, k) => (k in t ? t[k as string] : stub),
    has: () => true,
  }) as unknown as ServerCore;
  const runtime = edition.attach(core);
  try {
    return new Set(realRoutes(runtime.http).map((r) => routeKey(r.method, r.path)).filter((k) => !shared.has(k) && !k.startsWith('ALL ')));
  } finally {
    void runtime.close().catch(() => undefined);
  }
}

describe('Community’s privacy registry', () => {
  it('classifies every route Community mounts, and nothing else', () => {
    const keys = communityRouteKeys();
    expect(keys.size).toBeGreaterThan(10);
    expect([...keys].filter((k) => !Object.hasOwn(COMMUNITY_HTTP_PRIVACY, k)).sort(), 'classify these routes in edition/community/privacy.ts').toEqual([]);
    expect(Object.keys(COMMUNITY_HTTP_PRIVACY).filter((k) => !keys.has(k)).sort(), 'these entries name no Community route').toEqual([]);
  });

  it('names a real helper, or says why not, for each', () => {
    for (const [key, entry] of Object.entries(COMMUNITY_HTTP_PRIVACY)) {
      const ok = 'privacy' in entry ? entry.privacy in PRIVACY_HELPERS : ('unrelated' in entry ? entry.unrelated : entry.public).trim().length >= 10;
      expect([key, ok]).toEqual([key, true]);
    }
  });
});
