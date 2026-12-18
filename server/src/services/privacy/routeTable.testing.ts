/**
 * The real app's route table, as `createHttpServer` builds it with every optional dependency present (a stand-in for
 * each, so every conditionally mounted route is mounted) and the config that mounts the HMAC routes — and, given an
 * edition's routes, those too. What the privacy registries are checked against (privacy.registry.test.ts, and each
 * edition's own).
 *
 * Test support only.
 */
import { createHttpServer } from '../../http/server.js';
import { initDb, getDb } from '../../db/index.js';
import type { EditionHttpRoutes } from '../../edition/serverEdition.js';
import { testConfig, memberAuth } from './privacyHttpHarness.js';

/** A stand-in for any dependency: every property, call and construction answers another stand-in. */
export function standIn(): unknown {
  const stub: unknown = new Proxy(function () {}, {
    get: (_t, k) => (k === Symbol.toPrimitive ? () => '' : k === 'then' ? undefined : k === Symbol.iterator ? function* () {} : stub),
    apply: () => stub,
    construct: () => stub as object,
  });
  return stub;
}

/** The real app's route table, every optional route mounted. */
export function realRoutes(editionRoutes?: EditionHttpRoutes): { method: string; path: string }[] {
  initDb({ path: ':memory:' });
  const stub = standIn();
  const base: Record<string, unknown> = {
    config: testConfig({ serverToken: 'tok', cloudApiUrl: 'https://api.test', flags: { WORKFLOWS_V1: true, CLAUDE_CODE_TAB: true } as never }),
    startTime: new Date(),
    db: getDb(),
    auth: memberAuth,
    editionRoutes,
  };
  const deps = new Proxy(base, { get: (t, k) => (k in t ? t[k as string] : stub), has: () => true });
  const app = createHttpServer(deps as never);
  return (app as unknown as { routes: { method: string; path: string }[] }).routes.map((r) => ({ method: r.method, path: r.path }));
}

