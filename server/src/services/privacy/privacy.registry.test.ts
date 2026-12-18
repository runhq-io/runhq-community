/**
 * The privacy registry is complete (http/privacyRegistry.ts): EVERY
 * door of the workspace server is classified — privacy-checked (naming its helper), not job-related (with why) or
 * public — and the deny-by-default guard holds for every door that does not decide its ids itself.
 *
 * Nothing here is a hand-written list of doors:
 *  - HTTP: the route table of the real app, as `createHttpServer` builds it with every optional dependency present
 *    (a stand-in for each, so every conditionally mounted route is mounted) and the config that mounts the HMAC
 *    routes;
 *  - WebSocket: every message type the real handlers in ws/server.ts dispatch on (`case '…'` of a switch on the
 *    message's type, and `rawMessage.type === '…'`), read from the source with the TypeScript parser.
 * A door added without a classification fails here; so does an entry for a door that is gone.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { closeDb } from '../../db/index.js';
import { realRoutes } from './routeTable.testing.js';
import { realRawDoors } from './rawDoors.testing.js';
import { HTTP_PRIVACY, WS_PRIVACY, RAW_PRIVACY, PRIVACY_HELPERS, MIDDLEWARE_ROUTES, HTTP_ATTEMPTS, WS_ATTEMPTS, routeKey, type PrivacyClass } from '../../http/privacyRegistry.js';
import { paramsOf } from '../../http/privacyGuard.js';
import { testConfig, memberAuth, privacyHarness, h, OWNER, CHARLIE, DAVE } from './privacyHttpHarness.js';

const here = path.dirname(fileURLToPath(import.meta.url));

afterEach(() => closeDb());

/** Every message type the WebSocket server's handlers dispatch on. */
function realWsTypes(): Set<string> {
  const file = path.resolve(here, '../../ws/server.ts');
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
  const handlers = new Set(['handleMessage', 'handleTerminalMessage', 'handleClaudeMessage']);
  const types = new Set<string>();
  const isTypeAccess = (e: ts.Expression) => ts.isPropertyAccessExpression(e) && e.name.text === 'type' && ts.isIdentifier(e.expression) && ['message', 'rawMessage'].includes(e.expression.text);
  const inHandler = (node: ts.Node) => {
    if (ts.isSwitchStatement(node) && isTypeAccess(node.expression)) {
      for (const clause of node.caseBlock.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteral(clause.expression)) types.add(clause.expression.text);
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && isTypeAccess(node.left) && ts.isStringLiteral(node.right)) {
      types.add(node.right.text);
    }
    ts.forEachChild(node, inHandler);
  };
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && handlers.has(node.name.text)) inHandler(node);
    else ts.forEachChild(node, visit);
  };
  visit(source);
  return types;
}

function checkClass(where: string, entry: PrivacyClass): string | null {
  if ('privacy' in entry) return entry.privacy in PRIVACY_HELPERS ? null : `${where}: unknown helper ${entry.privacy}`;
  if ('unrelated' in entry) return entry.unrelated.trim().length >= 10 ? null : `${where}: say why it is not job-related`;
  if ('public' in entry) return entry.public.trim().length >= 10 ? null : `${where}: say why it is public`;
  return `${where}: not a classification`;
}

describe('the privacy registry', () => {
  it('classifies every HTTP route of the real app, and nothing else', () => {
    const routes = realRoutes();
    const middleware = new Set(routes.filter((r) => r.method === 'ALL').map((r) => routeKey(r.method, r.path)));
    // An `.all()` route would hide among the middleware: only the known middleware may be ALL.
    expect([...middleware].sort()).toEqual([...new Set(MIDDLEWARE_ROUTES)].sort());
    const keys = new Set(routes.filter((r) => r.method !== 'ALL').map((r) => routeKey(r.method, r.path)));
    expect(keys.size).toBeGreaterThan(400);
    const unclassified = [...keys].filter((k) => !HTTP_PRIVACY[k]).sort();
    expect(unclassified, 'classify these routes in http/privacyRegistry.ts').toEqual([]);
    const stale = Object.keys(HTTP_PRIVACY).filter((k) => !keys.has(k)).sort();
    expect(stale, 'these registry entries name no route').toEqual([]);
    const bad = Object.entries(HTTP_PRIVACY).map(([k, v]) => checkClass(k, v)).filter(Boolean);
    expect(bad).toEqual([]);
  });

  it('makes every route keyed by a pull request decide privacy itself (the guard cannot tell whose a PR is)', () => {
    const prRoutes = Object.entries(HTTP_PRIVACY).filter(([k]) => /\/pulls\/:number|:prNumber/.test(k));
    expect(prRoutes.length).toBeGreaterThan(0);
    for (const [k, v] of prRoutes) {
      expect([k, 'privacy' in v && (v.privacy === 'repoPrivacy' || v.owns === 'all')]).toEqual([k, true]);
    }
  });

  it('classifies every WebSocket message the real handlers dispatch on, and nothing else', () => {
    const types = realWsTypes();
    expect(types.size).toBeGreaterThan(50);
    expect([...types].filter((t) => !WS_PRIVACY[t]).sort(), 'classify these messages in http/privacyRegistry.ts').toEqual([]);
    expect(Object.keys(WS_PRIVACY).filter((t) => !types.has(t)).sort(), 'these registry entries name no message').toEqual([]);
    const bad = Object.entries(WS_PRIVACY).map(([k, v]) => checkClass(k, v)).filter(Boolean);
    expect(bad).toEqual([]);
  });

  it('classifies every door of the raw HTTP server (before Hono: /__preview/*, previews, upgrades, static), and nothing else', () => {
    // The shared doors: an edition classifies its own (the cloud's ee/… doors in ee/http/cloudPrivacy.ts).
    const doors = new Set([...realRawDoors()].filter((d) => !d.startsWith('ee/')));
    expect(doors.size).toBeGreaterThan(15);
    // Every /__preview/* endpoint is enumerated (the router's own dispatch), and the Hono app is one of the doors.
    expect([...doors].filter((d) => d.includes(' /__preview/')).length).toBeGreaterThanOrEqual(4);
    expect(doors.has('server.ts http: app.fetch')).toBe(true);
    expect([...doors].filter((d) => !RAW_PRIVACY[d]).sort(), 'classify these raw-server doors in RAW_PRIVACY (http/privacyRegistry.ts)').toEqual([]);
    expect(Object.keys(RAW_PRIVACY).filter((d) => !doors.has(d)).sort(), 'these RAW_PRIVACY entries name no door').toEqual([]);
    const bad = Object.entries(RAW_PRIVACY).map(([k, v]) => checkClass(k, v)).filter(Boolean);
    expect(bad).toEqual([]);
    // The /__preview/* router answers only what it enumerates: any path it does not handle falls through (to Hono).
    const router = fs.readFileSync(path.resolve(here, '../../http/routes/preview-internal.ts'), 'utf8');
    expect(router).toContain("// Unknown /__preview/* path — fall through\n    return false;");
  });

  it('says what each listed write is (instruct, stop, read) only for doors that exist, and stops only by stopping', () => {
    expect(Object.keys(HTTP_ATTEMPTS).filter((k) => !HTTP_PRIVACY[k]).sort(), 'these HTTP_ATTEMPTS entries name no route').toEqual([]);
    expect(Object.keys(WS_ATTEMPTS).filter((k) => !WS_PRIVACY[k]).sort(), 'these WS_ATTEMPTS entries name no message').toEqual([]);
    const stops = [...Object.entries(HTTP_ATTEMPTS), ...Object.entries(WS_ATTEMPTS)].filter(([, a]) => a === 'stop').map(([k]) => k).sort();
    expect(stops).toEqual(['POST /api/agents/:id/stop', 'POST /api/channels/:id/agent/stop', 'POST /api/jobs/:id/close', 'claude:interrupt', 'claude:stop_task']);
  });

  it('reads path parameters the way Hono matches them', () => {
    expect(paramsOf('/api/agents/:id/terminal/:sessionId/write', '/api/agents/a1/terminal/t-2/write')).toEqual({ id: 'a1', sessionId: 't-2' });
    expect(paramsOf('/webhook/webhook/:agentId/:machineId?', '/webhook/webhook/a1')).toEqual({ agentId: 'a1' });
    expect(paramsOf('/api/x/:id', '/api/y/1')).toEqual({});
  });
});

describe('the deny-by-default guard', () => {
  it('lets a teammate read a browser job through any door, and refuses their writes', async () => {
    const t = await privacyHarness();
    expect((await t.app.request(`/api/agents/${t.job.channelId}/messages`, { headers: h(DAVE) })).status).toBe(200);
    const write = await t.app.request('/api/logs/client', { method: 'POST', headers: h(DAVE), body: JSON.stringify({ order: [{ jobId: t.job.id }] }) });
    expect(write.status).toBe(403);
  });

  it('refuses a private job’s ids on a route that never checked them (path, query, body), the owner included', async () => {
    const t = await privacyHarness();
    // Doors with no privacy check of their own (classified denyByDefault): the guard alone stands in them.
    for (const who of [OWNER, DAVE]) {
      expect((await t.app.request(`/webhook/webhook/${t.job.channelId}`, { method: 'POST', headers: h(who), body: '{}' })).status).toBe(403);
      expect((await t.app.request(`/webhook/custom/${t.job.channelId}`, { method: 'POST', body: '{}' })).status).toBe(403);
      const body = await t.app.request('/api/logs/client', { method: 'POST', headers: h(who), body: JSON.stringify({ order: [{ jobId: t.job.id }] }) });
      expect(body.status).toBe(403);
      expect((await body.json()).code).toBe('job_private');
    }
    // The team's ids pass; the member passes.
    expect((await t.app.request(`/webhook/webhook/${t.teamJob.channelId}`, { method: 'POST', body: '{}' })).status).not.toBe(403);
    // An unauthenticated door knows no member: a private job's id is nobody's to name there, its member's included.
    expect((await t.app.request(`/webhook/webhook/${t.job.channelId}`, { method: 'POST', headers: h(CHARLIE), body: '{}' })).status).toBe(403);
    const mine = await t.app.request('/api/logs/client', { method: 'POST', headers: h(CHARLIE), body: JSON.stringify({ order: [{ jobId: t.job.id }] }) });
    expect(mine.status).not.toBe(403);
  });

  it('reads the body whatever it claims to be: text/plain, form, no or a false Content-Length, any depth', async () => {
    const t = await privacyHarness();
    let nested: unknown = { jobId: t.job.id };
    for (let i = 0; i < 40; i++) nested = { next: nested };
    const attempts: Array<[string, Record<string, string>, string]> = [
      ['text/plain', { 'Content-Type': 'text/plain' }, JSON.stringify({ order: [{ jobId: t.job.id }] })],
      ['form', { 'Content-Type': 'application/x-www-form-urlencoded' }, `jobId=${encodeURIComponent(t.job.id)}`],
      ['no type', {}, JSON.stringify({ channelId: t.job.channelId })],
      ['false length', { 'Content-Type': 'application/json', 'Content-Length': '1' }, JSON.stringify({ jobId: t.job.id })],
      ['deep', { 'Content-Type': 'application/json' }, JSON.stringify(nested)],
      ['unparseable', { 'Content-Type': 'application/json' }, `{ "x": "${t.job.id}", oops`],
    ];
    for (const [label, headers, body] of attempts) {
      const res = await t.app.request('/api/logs/client', { method: 'POST', headers: { Authorization: h(DAVE).Authorization, ...headers }, body });
      expect([label, res.status]).toEqual([label, 403]);
    }
    // Past the size the guard reads: refused while any job is private (it cannot tell what the rest names).
    const huge = await t.app.request('/api/logs/client', { method: 'POST', headers: { ...h(DAVE) }, body: JSON.stringify({ pad: 'x'.repeat(33 * 1024 * 1024) }) });
    expect(huge.status).toBe(413);
    // The route still gets the body it was sent (the guard reads a clone).
    const ok = await t.app.request('/api/logs/client', { method: 'POST', headers: h(DAVE), body: JSON.stringify({ kind: 'long-frame', note: t.teamJob.id }) });
    expect(ok.status).not.toBe(403);
    expect(ok.status).not.toBe(413);
  }, 60_000);
});
