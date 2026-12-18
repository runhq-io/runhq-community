/**
 * AUTH_MODE=none: only this computer's own pages and tools may use the server.
 * Unit cases for the rule, then the rule through a real NetworkGatedServer on
 * loopback (HTTP and WebSocket upgrade), the way a browser attack arrives.
 */
import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { ClientIpResolver } from './clientIp.js';
import { NetworkGatedServer, OpenIngressGate } from './gatedServer.js';
import { isLoopbackHostname, unauthenticatedLocalRefusal } from './localOnlyGuard.js';

function req(headers: Record<string, string | string[]>): http.IncomingMessage {
  return { method: 'GET', url: '/api/init', headers } as unknown as http.IncomingMessage;
}

describe('isLoopbackHostname', () => {
  it.each(['localhost', 'LOCALHOST', 'localhost.', 'p3000.localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', '::ffff:127.0.0.1'])('%s is loopback', (h) => {
    expect(isLoopbackHostname(h)).toBe(true);
  });
  it.each(['0.0.0.0', '::', '10.0.0.5', '192.168.1.2', 'evil.example', 'localhost.evil.example', '127.0.0.1.nip.io', '128.0.0.1', ''])('%s is not', (h) => {
    expect(isLoopbackHostname(h)).toBe(false);
  });
});

describe('unauthenticatedLocalRefusal', () => {
  it.each([
    ['curl on this computer', { host: '127.0.0.1:3001' }],
    ['the dev client (vite on another loopback port)', { host: 'localhost:3001', origin: 'http://localhost:5173', 'sec-fetch-site': 'same-site' }],
    ['127.0.0.1 page calling localhost (cross-site to the browser, loopback both)', { host: 'localhost:3001', origin: 'http://127.0.0.1:5173', 'sec-fetch-site': 'cross-site' }],
    ['typing the address into the tab', { host: 'localhost:3001', 'sec-fetch-site': 'none' }],
    ['IPv6 loopback', { host: '[::1]:3001', origin: 'http://[::1]:5173' }],
  ])('admits %s', (_name, headers) => {
    expect(unauthenticatedLocalRefusal(req(headers))).toBeNull();
  });

  it.each([
    ['DNS rebinding (attacker name resolved to 127.0.0.1)', { host: 'rebind.evil.example:3001', origin: 'http://rebind.evil.example:3001', 'sec-fetch-site': 'same-origin' }],
    ['a LAN address in Host', { host: '192.168.1.20:3001' }],
    ['no Host', {}],
    ['a malformed Host', { host: 'localhost:3001/evil' }],
    ['userinfo in Host', { host: 'evil@localhost:3001' }],
    ['another website calling localhost', { host: 'localhost:3001', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }],
    ['a sandboxed frame / file:// page (Origin: null)', { host: 'localhost:3001', origin: 'null' }],
    ['a non-http origin', { host: 'localhost:3001', origin: 'chrome-extension://abc' }],
    ['a look-alike origin', { host: 'localhost:3001', origin: 'http://localhost.evil.example' }],
    ['a cross-site no-cors load (<img>, <script>)', { host: 'localhost:3001', 'sec-fetch-site': 'cross-site' }],
    ['two Origin headers', { host: 'localhost:3001', origin: ['http://localhost:5173', 'https://evil.example'] }],
  ])('refuses %s', (_name, headers) => {
    expect(unauthenticatedLocalRefusal(req(headers as Record<string, string>))).toMatch(/AUTH_MODE=none/);
  });
});

// ── Through a real server ────────────────────────────────────────────────────

let server: http.Server | null = null;
afterEach(() => new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())));

async function start(localOnly: boolean) {
  const handled: string[] = [];
  const upgraded: string[] = [];
  const gate = new OpenIngressGate(new ClientIpResolver({ onFly: false, edgePublicKey: () => null }));
  server = new NetworkGatedServer(
    gate,
    (r, res) => {
      handled.push(`${r.method} ${r.url}`);
      res.writeHead(200, { 'Access-Control-Allow-Origin': '*' });
      res.end('owner data');
    },
    localOnly ? unauthenticatedLocalRefusal : undefined,
  );
  server.on('upgrade', (r, socket) => {
    upgraded.push(r.url ?? '');
    socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return { port: (server.address() as AddressInfo).port, handled, upgraded };
}

function get(port: number, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string; cors: string | undefined }>((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: '/api/init', headers, setHost: false }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, cors: res.headers['access-control-allow-origin'] as string | undefined }));
    });
    r.on('error', reject);
    r.end();
  });
}

/** The raw first line a WebSocket upgrade gets back. */
function upgrade(port: number, headers: Record<string, string>) {
  return new Promise<string>((resolve, reject) => {
    const s = net.connect(port, '127.0.0.1', () => {
      const lines = Object.entries({ Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': randomBytes(16).toString('base64'), ...headers })
        .map(([k, v]) => `${k}: ${v}`).join('\r\n');
      s.write(`GET /ws HTTP/1.1\r\n${lines}\r\n\r\n`);
    });
    let data = '';
    s.on('data', (c) => { data += c.toString(); });
    s.on('end', () => resolve(data.split('\r\n')[0]));
    s.on('error', reject);
  });
}

describe('NetworkGatedServer under AUTH_MODE=none', () => {
  it('a website the developer visits can neither read the server nor open its WebSocket', async () => {
    const { port, handled, upgraded } = await start(true);
    const evil = { Host: `localhost:${port}`, Origin: 'https://evil.example', 'Sec-Fetch-Site': 'cross-site' };
    const r = await get(port, evil);
    expect(r.status).toBe(403);
    expect(r.body).not.toContain('owner data');
    expect(r.cors).toBeUndefined();
    expect(await upgrade(port, evil)).toBe('HTTP/1.1 403 Forbidden');
    expect(handled).toEqual([]);
    expect(upgraded).toEqual([]);
  });

  it('a DNS-rebound page is refused on both paths', async () => {
    const { port, handled, upgraded } = await start(true);
    const rebound = { Host: `rebind.evil.example:${port}`, Origin: `http://rebind.evil.example:${port}` };
    expect((await get(port, rebound)).status).toBe(403);
    expect(await upgrade(port, rebound)).toBe('HTTP/1.1 403 Forbidden');
    expect(handled).toEqual([]);
    expect(upgraded).toEqual([]);
  });

  it('the developer\'s own client and tools still work', async () => {
    const { port, handled, upgraded } = await start(true);
    const own = { Host: `localhost:${port}`, Origin: 'http://localhost:5173' };
    expect((await get(port, own)).body).toBe('owner data');
    expect((await get(port, { Host: `127.0.0.1:${port}` })).body).toBe('owner data');
    expect(await upgrade(port, own)).toBe('HTTP/1.1 101 Switching Protocols');
    expect(handled).toHaveLength(2);
    expect(upgraded).toEqual(['/ws']);
  });

  it('an authenticating server (token / cloud) is not affected', async () => {
    const { port } = await start(false);
    const r = await get(port, { Host: `rebind.evil.example:${port}`, Origin: 'https://evil.example' });
    expect(r.status).toBe(200);
  });
});
