/**
 * A private job's preview ports through the preview proxy (HTTP and the WebSocket upgrade): the proxy forwarded any
 * signed-in session — any staff token for the port, any visitor of a port marked public — to any port, so a teammate
 * opened the private job's dev server (running in the member's own browser session) and drove it. Ports are now
 * mapped to their job (allocation, PR-preview slot, the uid listening on them) and a private job's are its member's.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import { closeDb } from '../../db/index.js';
import { handlePathBasedPreview, isPreviewPortAuthorized, type PreviewProxyDeps } from '../../http/preview-proxy.js';
import { PreviewPortPrivacy } from '../preview/PreviewPortPrivacy.js';
import { privacyHarness, memberAuth, OWNER, CHARLIE, DAVE, type PrivacyHarness } from './privacyHttpHarness.js';

const BODY = 'PRIVATE-DEV-SERVER';

function upstream(): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(BODY);
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => {
    const port = (srv.address() as { port: number }).port;
    resolve({ port, close: () => new Promise<void>((r) => srv.close(() => r())) });
  }));
}

function req(url: string, token: string | null, upgrade = false): http.IncomingMessage {
  const r = new EventEmitter() as http.IncomingMessage;
  r.headers = { host: 'localhost:3001', 'x-forwarded-proto': 'https', ...(token ? { cookie: `preview_token=${token}` } : {}), ...(upgrade ? { upgrade: 'websocket' } : {}) };
  r.rawHeaders = [];
  r.url = url;
  r.method = 'GET';
  r.socket = { remoteAddress: '127.0.0.1' } as never;
  (r as unknown as { pipe: (d: Writable) => Writable }).pipe = (d) => { d.end(); return d; };
  return r;
}

function res() {
  const chunks: string[] = [];
  const out = new Writable({ write: (c, _e, cb) => { chunks.push(String(c)); cb(); } }) as Writable & { status?: number; writeHead: (s: number) => void; setHeader: () => void; headersSent: boolean; body: () => string };
  out.headersSent = false;
  out.writeHead = (s) => { out.status = s; out.headersSent = true; };
  out.setHeader = () => {};
  out.body = () => chunks.join('');
  return out;
}

async function settle(r: ReturnType<typeof res>): Promise<void> {
  await new Promise<void>((resolve) => {
    if ((r as unknown as { writableEnded: boolean }).writableEnded) return resolve();
    r.on('finish', () => resolve());
    setTimeout(resolve, 3000);
  });
}

const TCP_HEADER = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
/** A `/proc/net/tcp` LISTEN row for `port`, owned by `uid`. */
const listenLine = (port: number, uid: number) =>
  `   0: 0100007F:${port.toString(16).toUpperCase().padStart(4, '0')} 00000000:0000 0A 00000000:00000000 00:00000000 00000000  ${uid}        0 4246 1`;

describe('a private job’s preview ports', () => {
  let t: PrivacyHarness;
  let up: Awaited<ReturnType<typeof upstream>>;
  let ports: PreviewPortPrivacy;
  let deps: PreviewProxyDeps;

  beforeEach(async () => {
    t = await privacyHarness();
    up = await upstream();
    ports = new PreviewPortPrivacy({
      privacy: t.privacy,
      previewPortOf: (jobId) => t.jobService.get(jobId)?.previewPort ?? null,
      jobOfUid: (uid) => (uid === 2001 ? t.job.id : null),
      readProcNet: () => [TCP_HEADER],
    });
    deps = {
      auth: memberAuth,
      previewDomain: null,
      isPortPublic: () => true,
      validateStaffPreviewToken: (tok) => tok === 'STAFF',
      mayReachPort: (port, userId) => ports.mayReach(port, userId),
    };
  });

  afterEach(async () => {
    await up.close();
    closeDb();
  });

  it('serves the port its job was allocated to its member alone (session, staff token, public visitor, upgrade)', async () => {
    t.jobService.setPreview(t.job.id, `http://localhost:${up.port}`, up.port);
    for (const token of [OWNER, DAVE, 'STAFF', null]) {
      const r = res();
      await handlePathBasedPreview(req(`/preview-proxy/${up.port}/`, token), r as unknown as http.ServerResponse, deps);
      await settle(r);
      expect([token, r.status]).toEqual([token, 403]);
      expect(r.body()).not.toContain(BODY);
      const ws = await isPreviewPortAuthorized(req(`/`, token, true), up.port, deps);
      expect([token, ws.authorized]).toEqual([token, false]);
    }
    const mine = res();
    await handlePathBasedPreview(req(`/preview-proxy/${up.port}/`, CHARLIE), mine as unknown as http.ServerResponse, deps);
    await settle(mine);
    expect(mine.body()).toContain(BODY);
    expect((await isPreviewPortAuthorized(req('/', CHARLIE, true), up.port, deps)).authorized).toBe(true);
  });

  it('maps any port the private job LISTENS on to it, by the uid listening (/proc/net/tcp)', () => {
    const hex = up.port.toString(16).toUpperCase().padStart(4, '0');
    const table = [TCP_HEADER, listenLine(up.port, 2001)].join('\n');
    const byUid = new PreviewPortPrivacy({
      privacy: t.privacy,
      previewPortOf: () => null,
      jobOfUid: (uid) => (uid === 2001 ? t.job.id : null),
      readProcNet: () => [table],
    });
    expect(byUid.mayReach(up.port, 'dave')).toBe(false);
    expect(byUid.mayReach(up.port, 'alice')).toBe(false);
    expect(byUid.mayReach(up.port, null)).toBe(false);
    expect(byUid.mayReach(up.port, 'charlie')).toBe(true);
    expect(byUid.mayReach(up.port + 1, 'dave')).toBe(true);
  });

  it('leaves the team’s ports to the team', async () => {
    const r = res();
    await handlePathBasedPreview(req(`/preview-proxy/${up.port}/`, DAVE), r as unknown as http.ServerResponse, deps);
    await settle(r);
    expect(r.body()).toContain(BODY);
  });

  it('reads who listens afresh for every decision: a private job listening a moment ago is refused at once (no cached window)', () => {
    let tables = [TCP_HEADER];
    const live = new PreviewPortPrivacy({ privacy: t.privacy, previewPortOf: () => null, jobOfUid: (uid) => (uid === 2001 ? t.job.id : null), readProcNet: () => tables });
    expect(live.mayReach(up.port, 'dave')).toBe(true);
    // The private job starts its dev server on that port: the very next request is refused (it used to be served from a
    // reading up to 2 s old).
    tables = [[TCP_HEADER, listenLine(up.port, 2001)].join('\n')];
    expect(live.mayReach(up.port, 'dave')).toBe(false);
  });

  it('fails closed when the listeners cannot be read, or a listener is a principal uid no account here is', () => {
    const unreadable = new PreviewPortPrivacy({ privacy: t.privacy, previewPortOf: () => null, jobOfUid: () => null, readProcNet: () => { throw new Error('EACCES'); } });
    expect(unreadable.mayReach(up.port, 'dave')).toBe(false);
    const stranger = new PreviewPortPrivacy({
      privacy: t.privacy, previewPortOf: () => null, jobOfUid: () => null, knownUid: (uid) => uid === 200_001,
      readProcNet: () => [[TCP_HEADER, listenLine(up.port, 299_999)].join('\n')],
    });
    expect(stranger.mayReach(up.port, 'dave')).toBe(false);
    // A known account's, or root's, listener is the team's as before.
    const known = new PreviewPortPrivacy({
      privacy: t.privacy, previewPortOf: () => null, jobOfUid: () => null, knownUid: (uid) => uid === 200_001,
      readProcNet: () => [[TCP_HEADER, listenLine(up.port, 200_001), listenLine(up.port + 1, 0)].join('\n')],
    });
    expect(known.mayReach(up.port, 'dave')).toBe(true);
    expect(known.mayReach(up.port + 1, 'dave')).toBe(true);
  });

  it('closes an open WebSocket (and a streamed response) the moment its caller loses the port', async () => {
    let tables = [TCP_HEADER];
    const live = new PreviewPortPrivacy({ privacy: t.privacy, previewPortOf: () => null, jobOfUid: (uid) => (uid === 2001 ? t.job.id : null), readProcNet: () => tables, recheckEveryMs: 20 });
    let closedDave = 0;
    let closedCharlie = 0;
    const unwatchDave = live.watch(up.port, 'dave', () => closedDave++);
    live.watch(up.port, 'charlie', () => closedCharlie++);
    await new Promise((r) => setTimeout(r, 60));
    expect(closedDave).toBe(0);
    tables = [[TCP_HEADER, listenLine(up.port, 2001)].join('\n')];
    await new Promise((r) => setTimeout(r, 80));
    expect([closedDave, closedCharlie]).toEqual([1, 0]);
    unwatchDave();
    // The team reads the job, and still never reaches its port (reaching it is acting on what the job runs).
    expect(t.privacy.canSee('dave', t.job.id)).toBe(true);
    expect(live.mayReach(up.port, 'dave')).toBe(false);
  });

  it('wires the WebSocket path to the watcher: an authorized upgrade is watched for its lifetime', async () => {
    const watched: Array<[number, string | null]> = [];
    const withWatch: PreviewProxyDeps = { ...deps, watchPortAccess: (port, userId) => { watched.push([port, userId]); return () => undefined; } };
    const sock = new (await import('node:stream')).PassThrough();
    const { handlePathBasedPreviewUpgrade } = await import('../../http/preview-proxy.js');
    const r = req(`/preview-proxy/${up.port}/`, DAVE, true);
    expect(handlePathBasedPreviewUpgrade(r, sock as never, Buffer.alloc(0), withWatch)).toBe(true);
    await new Promise((res2) => setTimeout(res2, 100));
    sock.destroy();
    expect(watched).toEqual([[up.port, 'dave']]);
  });
});
