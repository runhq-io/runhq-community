/**
 * htmlOnlySetupScript — work that only pays off on an HTML response must not
 * be done on every request.
 *
 * Regression: the widget-injection decision — a
 * port→project resolution over `projectService.list()` + `jobService
 * .listActive()` and, on a miss, a cloud-API fetch — ran synchronously on
 * EVERY proxied request that carried a preview cookie, although its output is
 * only ever injected into `text/html`. A vite dev page is ~600 module
 * requests; at ~30ms of blocking work each the proxy topped out at ~35 req/s
 * and the page took 31s through the proxy against 4.9s direct.
 *
 * So the proxy takes the extra script as a PROVIDER and resolves it only once
 * it has seen the upstream's content-type. These tests drive the real handler
 * through a real upstream and count the calls.
 */
import { describe, it, expect, vi } from 'vitest';
import * as http from 'http';
import { EventEmitter } from 'events';
import { Writable } from 'stream';
import { handlePreviewRequest } from './preview-proxy.js';
import type { PreviewProxyDeps } from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';

const MACHINE_ID = process.env.FLY_MACHINE_ID ?? 'testmachine';
const MARKER = '<script>/*WIDGET*/</script>';
const HTML_BODY = 'UPSTREAM-HTML';
const JS_BODY = 'export const upstream = 1;';

function startUpstream(kind: 'html' | 'js'): Promise<{ port: number; close: () => Promise<void> }> {
  const srv = http.createServer((_req, res) => {
    if (kind === 'html') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><head></head><body>${HTML_BODY}</body></html>`);
    } else {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      res.end(JS_BODY);
    }
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      resolve({ port, close: () => new Promise<void>((r) => srv.close(() => r())) });
    });
  });
}

function makeReq(opts: { host: string; url: string; cookie?: string }): http.IncomingMessage {
  const req = new EventEmitter() as http.IncomingMessage;
  req.headers = { host: opts.host, 'x-forwarded-proto': 'https', ...(opts.cookie ? { cookie: opts.cookie } : {}) };
  req.rawHeaders = [];
  req.url = opts.url;
  req.method = 'GET';
  req.socket = { remoteAddress: '127.0.0.1' } as never;
  (req as unknown as { pipe: (dest: Writable) => Writable }).pipe = (dest) => { dest.end(); return dest; };
  return req;
}

type CapturingRes = Writable & {
  _statusCode?: number;
  _headers: Record<string, string | string[]>;
  headersSent: boolean;
  writeHead: (code: number, headers?: Record<string, string | string[]>) => void;
  setHeader: (k: string, v: string | string[]) => void;
  body: () => string;
};

function makeCapturingRes(): CapturingRes {
  const chunks: string[] = [];
  const res = new Writable({ write: (c, _e, cb) => { chunks.push(String(c)); cb(); } }) as CapturingRes;
  res._headers = {};
  res.headersSent = false;
  res.writeHead = (code, headers) => { res._statusCode = code; res._headers = { ...res._headers, ...(headers ?? {}) }; res.headersSent = true; };
  res.setHeader = (k, v) => { res._headers[k] = v; };
  res.body = () => chunks.join('');
  return res;
}

function makeAuth(): AuthService {
  return { mode: 'token', authenticate: vi.fn().mockResolvedValue({ success: true, userId: 'u1' } as AuthResult) } as unknown as AuthService;
}

async function settle(res: CapturingRes): Promise<void> {
  await new Promise<void>((resolve) => {
    if ((res as unknown as { writableEnded: boolean }).writableEnded) return resolve();
    res.on('finish', () => resolve());
    setTimeout(resolve, 3000);
  });
}

async function drive(kind: 'html' | 'js', provider: PreviewProxyDeps['htmlOnlySetupScript']) {
  const upstream = await startUpstream(kind);
  try {
    const req = makeReq({ host: `${upstream.port}-${MACHINE_ID}.preview.example.com`, url: '/src/main.tsx', cookie: `preview_token-${MACHINE_ID}=SESSION` });
    const res = makeCapturingRes();
    await handlePreviewRequest(req, res as unknown as http.ServerResponse, {
      auth: makeAuth(),
      previewDomain: 'preview.example.com',
      clientUrl: null,
      htmlOnlySetupScript: provider,
    } as PreviewProxyDeps, '<script>/*SW*/</script>');
    await settle(res);
    return { body: res.body(), status: res._statusCode, port: upstream.port };
  } finally {
    await upstream.close();
  }
}

describe('htmlOnlySetupScript', () => {
  it('is resolved once for an HTML response and injected after the base setup script', async () => {
    const provider = vi.fn(async () => MARKER);
    const { body, port } = await drive('html', provider);
    expect(provider).toHaveBeenCalledTimes(1);
    expect(provider).toHaveBeenCalledWith(expect.anything(), port);
    expect(body).toContain(HTML_BODY);
    expect(body.indexOf('/*SW*/')).toBeGreaterThan(-1);
    expect(body.indexOf(MARKER)).toBeGreaterThan(body.indexOf('/*SW*/'));
  });

  it('is never consulted for a non-HTML response — a module request pays nothing for it', async () => {
    const provider = vi.fn(async () => MARKER);
    const { body, status } = await drive('js', provider);
    expect(status).toBe(200);
    expect(body).toBe(JS_BODY);
    expect(provider).not.toHaveBeenCalled();
  });

  it('leaves the HTML untouched when the provider has nothing to add', async () => {
    const { body } = await drive('html', async () => null);
    expect(body).toContain(HTML_BODY);
    expect(body).toContain('/*SW*/');
    expect(body).not.toContain(MARKER);
  });
});
