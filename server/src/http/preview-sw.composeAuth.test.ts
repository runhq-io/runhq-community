/**
 * `/__runhq-compose-sw?url=<path>` makes the WORKSPACE SERVER fetch `<path>` from the previewed port and hand the
 * body back. It is served before the preview proxy's own authorization, so it must clear the same bar itself:
 * otherwise anyone who knows a preview hostname (every visitor of one public page does) reads any GET on any local
 * port — a private dev server, an admin UI, a job's preview — without signing in.
 *
 * Real upstream servers, real `fetch`: nothing here is mocked but the authorization decision's inputs.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IncomingMessage, ServerResponse } from 'http';
import { handleSwRequest, type SwConfig } from './preview-sw.js';
import { isPreviewPortAuthorized, type PreviewProxyDeps } from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';

const PREVIEW_DOMAIN = 'preview.example.com';
const MACHINE = 'abc123';
const SECRET = 'TOP-SECRET-ADMIN-PAGE';

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(() => r(null)))));
});

async function listen(handler: http.RequestListener): Promise<number> {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

function makeReq(port: number, url: string, cookie?: string): IncomingMessage {
  const host = `${port}-${MACHINE}.${PREVIEW_DOMAIN}`;
  return {
    url,
    method: 'GET',
    headers: { host, ...(cookie ? { cookie } : {}) },
    rawHeaders: ['Host', host, ...(cookie ? ['Cookie', cookie] : [])],
    socket: { remoteAddress: '203.0.113.9' },
  } as unknown as IncomingMessage;
}

function makeRes() {
  const res = {
    _statusCode: 0,
    _body: '',
    writeHead(code: number) { res._statusCode = code; return res; },
    setHeader() { return res; },
    end(body?: string) { if (body) res._body = body; return res; },
  };
  return res as unknown as ServerResponse & { _statusCode: number; _body: string };
}

const config: SwConfig = { machineId: MACHINE, previewDomain: PREVIEW_DOMAIN, mode: 'subdomain' };

/** The proxy's own decision, wired the way server.ts wires it: nobody is signed in, and only `publicPort` is public. */
function access(publicPort: number | null) {
  const authFail: AuthResult = { success: false, error: 'no' };
  const auth: AuthService = { mode: 'token', networkRefusal: () => null, authenticate: vi.fn().mockResolvedValue(authFail) };
  const deps: PreviewProxyDeps = {
    auth,
    previewDomain: PREVIEW_DOMAIN,
    isPortPublic: (port) => port === publicPort,
  };
  return {
    mayReadPort: async (req: IncomingMessage, port: number) =>
      (await isPreviewPortAuthorized(req, port, deps, MACHINE)).authorized,
  };
}

describe('/__runhq-compose-sw — reads the previewed port only for a caller who may open it', () => {
  it('an anonymous caller cannot read a PRIVATE port through it', async () => {
    const privatePort = await listen((_req, res) => res.end(SECRET));
    const res = makeRes();
    const handled = await handleSwRequest(makeReq(privatePort, '/__runhq-compose-sw?url=/admin/secrets'), res, config, access(null));
    expect(handled).toBe(true);
    expect(res._body).not.toContain(SECRET);
    expect(res._statusCode).toBe(401);
  });

  it('a visitor of one public port cannot read ANOTHER port through it', async () => {
    const publicPort = await listen((_req, res) => res.end('// public app sw'));
    const privatePort = await listen((_req, res) => res.end(SECRET));
    const res = makeRes();
    await handleSwRequest(makeReq(privatePort, '/__runhq-compose-sw?url=/admin/secrets'), res, config, access(publicPort));
    expect(res._body).not.toContain(SECRET);
    expect(res._statusCode).toBe(401);
  });

  it('with no access decision wired, nothing is read (fails closed)', async () => {
    const privatePort = await listen((_req, res) => res.end(SECRET));
    const res = makeRes();
    await handleSwRequest(makeReq(privatePort, '/__runhq-compose-sw?url=/admin/secrets'), res, config);
    expect(res._body).not.toContain(SECRET);
    expect(res._statusCode).toBe(401);
  });

  it('a visitor of a public port still gets that app\'s service worker composed', async () => {
    const publicPort = await listen((req, res) => res.end(req.url === '/sw.js' ? '// public app sw' : 'nope'));
    const res = makeRes();
    await handleSwRequest(makeReq(publicPort, '/__runhq-compose-sw?url=/sw.js'), res, config, access(publicPort));
    expect(res._statusCode).toBe(200);
    expect(res._body).toContain('// public app sw');
  });

  it('does not follow the app\'s redirect to somewhere else (another port, another machine)', async () => {
    const elsewhere = await listen((_req, res) => res.end(SECRET));
    const publicPort = await listen((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${elsewhere}/latest/meta-data` });
      res.end();
    });
    const res = makeRes();
    await handleSwRequest(makeReq(publicPort, '/__runhq-compose-sw?url=/go?to=elsewhere'), res, config, access(publicPort));
    expect(res._statusCode).toBe(200);
    expect(res._body).not.toContain(SECRET);
  });

  it('the standalone worker script needs no access: it holds nothing of the app', async () => {
    const res = makeRes();
    await handleSwRequest(makeReq(3000, '/__runhq-sw.js'), res, config);
    expect(res._statusCode).toBe(200);
  });
});
