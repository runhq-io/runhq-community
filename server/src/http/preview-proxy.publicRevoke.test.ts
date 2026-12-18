/**
 * Switching Public off ends what Public let in.
 *
 * An anonymous visitor's WebSocket or streamed response on a public port was judged once, when it arrived. These
 * drive the real proxy handlers on a real HTTP server against a real upstream, then take Public away and check the
 * open connection is closed — and that a member's connection, which never depended on Public, is not.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import * as http from 'node:http';
import * as net from 'node:net';
import type { AddressInfo } from 'node:net';
import { handlePreviewRequest, handlePreviewUpgrade, type PreviewProxyDeps } from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';
import { PublicPortAccess } from '../services/preview/PublicPortAccess.js';

const PREVIEW_DOMAIN = 'preview.example.com';
const MACHINE = process.env.FLY_MACHINE_ID ?? 'testmachine';

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

function listen(server: http.Server): Promise<number> {
  closers.push(() => { server.closeAllConnections?.(); server.close(); });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

/** An app that streams forever over HTTP and holds WebSockets open. */
async function startApp(): Promise<number> {
  const app = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: hello\n\n');
  });
  app.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    // As a WebSocket server does: when the peer is done, so is this side.
    socket.on('end', () => socket.end());
    socket.on('error', () => socket.destroy());
  });
  return listen(app);
}

/** The workspace server's preview front door, with Public a switch the test flips. */
async function startProxy(opts: { memberCookie?: string } = {}) {
  const state = { public: true };
  const publicAccess = new PublicPortAccess({ isPublic: () => state.public, recheckEveryMs: 1_000_000 });
  const authenticate = vi.fn(async (token: string): Promise<AuthResult> =>
    opts.memberCookie && token === opts.memberCookie
      ? { success: true, userId: 'u1', credential: { userId: 'u1' } }
      : { success: false, error: 'no' });
  const auth: AuthService = { mode: 'token', networkRefusal: () => null, authenticate } as unknown as AuthService;
  const deps: PreviewProxyDeps = {
    auth,
    previewDomain: PREVIEW_DOMAIN,
    isPortPublic: () => state.public,
    watchPublicAccess: (port, close) => publicAccess.watch(port, close),
  };
  const front = http.createServer((req, res) => void handlePreviewRequest(req, res, deps));
  front.on('upgrade', (req, socket, head) => handlePreviewUpgrade(req, socket, head, deps));
  const port = await listen(front);
  return { port, state, publicAccess };
}

const until = async (cond: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return cond();
};

function openStream(frontPort: number, appPort: number, cookie?: string) {
  const seen = { data: '', closed: false };
  const req = http.request({
    host: '127.0.0.1', port: frontPort, path: '/events',
    headers: { host: `${appPort}-${MACHINE}.${PREVIEW_DOMAIN}`, 'x-forwarded-proto': 'https', ...(cookie ? { cookie } : {}) },
  }, (res) => {
    res.on('data', (c) => { seen.data += String(c); });
    res.on('close', () => { seen.closed = true; });
    res.on('error', () => { seen.closed = true; });
  });
  req.on('error', () => { seen.closed = true; });
  req.end();
  closers.push(() => req.destroy());
  return seen;
}

function openSocket(frontPort: number, appPort: number, cookie?: string) {
  const seen = { data: '', closed: false };
  const socket = net.connect(frontPort, '127.0.0.1', () => {
    socket.write(
      `GET /hmr HTTP/1.1\r\nHost: ${appPort}-${MACHINE}.${PREVIEW_DOMAIN}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
      `X-Forwarded-Proto: https\r\n${cookie ? `Cookie: ${cookie}\r\n` : ''}\r\n`,
    );
  });
  socket.on('data', (c) => { seen.data += String(c); });
  socket.on('close', () => { seen.closed = true; });
  socket.on('error', () => { seen.closed = true; });
  closers.push(() => socket.destroy());
  return seen;
}

describe('Public switched off — open connections of people without access', () => {
  it('closes an anonymous visitor\'s streamed response', async () => {
    const appPort = await startApp();
    const proxy = await startProxy();
    const stream = openStream(proxy.port, appPort);
    expect(await until(() => stream.data.includes('hello'))).toBe(true);

    proxy.state.public = false;
    proxy.publicAccess.recheckAll();

    expect(await until(() => stream.closed)).toBe(true);
    expect(proxy.publicAccess.size).toBe(0);
  });

  it('closes an anonymous visitor\'s WebSocket', async () => {
    const appPort = await startApp();
    const proxy = await startProxy();
    const socket = openSocket(proxy.port, appPort);
    expect(await until(() => socket.data.includes('101 Switching Protocols'))).toBe(true);

    proxy.state.public = false;
    proxy.publicAccess.recheckAll();

    expect(await until(() => socket.closed)).toBe(true);
    expect(proxy.publicAccess.size).toBe(0);
  });

  it('leaves them open while the port stays public, and stops watching when they end', async () => {
    const appPort = await startApp();
    const proxy = await startProxy();
    const socket = openSocket(proxy.port, appPort);
    expect(await until(() => socket.data.includes('101 Switching Protocols'))).toBe(true);
    expect(proxy.publicAccess.size).toBe(1);

    expect(proxy.publicAccess.recheckAll()).toBe(0);
    expect(socket.closed).toBe(false);

    closers.splice(0).forEach((close) => close());
    expect(await until(() => proxy.publicAccess.size === 0)).toBe(true);
  });

  it('does not touch a member\'s connections: their session, not Public, let them in', async () => {
    const appPort = await startApp();
    const proxy = await startProxy({ memberCookie: 'member-session' });
    const cookie = `preview_token-${MACHINE}=member-session`;
    const stream = openStream(proxy.port, appPort, cookie);
    const socket = openSocket(proxy.port, appPort, cookie);
    expect(await until(() => stream.data.includes('hello') && socket.data.includes('101 Switching Protocols'))).toBe(true);
    expect(proxy.publicAccess.size).toBe(0);

    proxy.state.public = false;
    expect(proxy.publicAccess.recheckAll()).toBe(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(stream.closed).toBe(false);
    expect(socket.closed).toBe(false);
  });
});
