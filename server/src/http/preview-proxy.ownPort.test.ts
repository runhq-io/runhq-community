/**
 * The workspace server's own port is not a preview.
 *
 * The proxy forwards a preview request to 127.0.0.1:<port>. Aimed at the port this server listens on, the request
 * comes straight back in — still carrying the edge's `X-RunHQ-Preview-Host`, which names the same preview host — and
 * is forwarded again, without end: one request ties the server up in itself. A web page tab pointed at that port
 * and made public would hand that to anyone. Driven here on a real server wired like server.ts's front door.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import {
  handlePreviewRequest, handlePathBasedPreview, handlePreviewUpgrade, handlePathBasedPreviewUpgrade,
  isPreviewPortAuthorized, type PreviewProxyDeps,
} from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';

const PREVIEW_DOMAIN = 'preview.example.com';
const MACHINE = process.env.FLY_MACHINE_ID ?? 'testmachine';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

/** The server's front door as server.ts builds it: mirror the edge's host header, then the preview handlers. */
async function startServer() {
  const seen = { requests: 0, upgrades: 0 };
  const authFail: AuthResult = { success: false, error: 'no' };
  const auth: AuthService = { mode: 'token', networkRefusal: () => null, authenticate: vi.fn().mockResolvedValue(authFail) };
  const deps: PreviewProxyDeps = { auth, previewDomain: PREVIEW_DOMAIN, isPortPublic: () => true };
  const mirrorHost = (req: http.IncomingMessage) => {
    const previewHost = req.headers['x-runhq-preview-host'];
    if (typeof previewHost === 'string' && previewHost.length > 0) req.headers.host = previewHost;
  };
  const server = http.createServer(async (req, res) => {
    seen.requests++;
    mirrorHost(req);
    if (await handlePreviewRequest(req, res, deps)) return;
    if (await handlePathBasedPreview(req, res, deps)) return;
    res.writeHead(200).end('the workspace API');
  });
  server.on('upgrade', (req, socket, head) => {
    seen.upgrades++;
    mirrorHost(req);
    if (handlePreviewUpgrade(req, socket, head, deps)) return;
    if (handlePathBasedPreviewUpgrade(req, socket, head, deps)) return;
    socket.destroy();
  });
  closers.push(() => { server.closeAllConnections?.(); server.close(); });
  const port = await new Promise<number>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  deps.ownPort = port;
  return { port, seen, deps };
}

function get(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; proxy: string | undefined }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers, timeout: 1500 }, (res) => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode ?? 0, proxy: res.headers['x-runhq-proxy'] as string | undefined }));
    });
    req.on('timeout', () => req.destroy(new Error('no answer: the request is going round in the server')));
    req.on('error', reject);
    req.end();
    closers.push(() => req.destroy());
  });
}

describe('the server\'s own port through the preview proxy', () => {
  it('is refused on a preview host, once, instead of being forwarded back into the server', async () => {
    const server = await startServer();
    const host = `${server.port}-${MACHINE}.${PREVIEW_DOMAIN}`;
    const res = await get(server.port, '/api/anything', { host: 'workspace.example.org', 'x-runhq-preview-host': host });
    expect(res.status).toBe(403);
    expect(res.proxy).toBe('own-port');
    expect(server.seen.requests).toBe(1);
  });

  it('is refused on the path-based route too', async () => {
    const server = await startServer();
    const res = await get(server.port, `/preview-proxy/${server.port}/preview-proxy/${server.port}/x`, { host: 'localhost' });
    expect(res.status).toBe(403);
    expect(server.seen.requests).toBe(1);
  });

  it('is refused as a WebSocket, on both routes', async () => {
    const server = await startServer();
    const upgrade = (firstLine: string, host: string) => new Promise<string>((resolve) => {
      let data = '';
      const socket = net.connect(server.port, '127.0.0.1', () => {
        socket.write(`${firstLine}\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n`);
      });
      socket.on('data', (c) => { data += String(c); });
      socket.on('close', () => resolve(data));
      socket.on('error', () => resolve(data));
      closers.push(() => socket.destroy());
    });
    expect(await upgrade('GET /ws HTTP/1.1', `${server.port}-${MACHINE}.${PREVIEW_DOMAIN}`)).toMatch(/^HTTP\/1\.1 401/);
    expect(await upgrade(`GET /preview-proxy/${server.port}/ws HTTP/1.1`, 'localhost')).toMatch(/^HTTP\/1\.1 401/);
    expect(server.seen.upgrades).toBe(2);
  });

  it('is never a port anyone is authorized for (what the service-worker compose endpoint asks)', async () => {
    const server = await startServer();
    const req = { url: '/', method: 'GET', headers: { host: `${server.port}-${MACHINE}.${PREVIEW_DOMAIN}` }, rawHeaders: [] } as unknown as http.IncomingMessage;
    expect((await isPreviewPortAuthorized(req, server.port, server.deps, MACHINE)).authorized).toBe(false);
    expect((await isPreviewPortAuthorized(req, server.port + 1, server.deps, MACHINE)).authorized).toBe(true);
  });
});
