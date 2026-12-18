/**
 * Preview URLs must never be indexed. They are per-developer dev servers on a
 * shared public zone; a public preview port is otherwise freely crawlable.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { handlePreviewRequest } from './preview-proxy.js';
import type { PreviewProxyDeps } from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';

const PREVIEW_DOMAIN = 'preview.example.com';
const MACHINE_ID = 'testmachine';
const SESSION = 'valid-session-token';

let origin: http.Server, originPort: number;
let proxy: http.Server, proxyPort: number;
let originHeaders: Record<string, string> = {};

function makeDeps(): PreviewProxyDeps {
  const ok = { success: true, userId: 'u', userName: 'T', isOwner: true } as AuthResult;
  const bad = { success: false, error: 'no' } as AuthResult;
  return {
    auth: {
      mode: 'token',
      authenticate: vi.fn(async (t?: string) => (t === SESSION ? ok : bad)),
    } as unknown as AuthService,
    previewDomain: PREVIEW_DOMAIN,
    isPortPublic: vi.fn().mockResolvedValue(false),
  };
}

beforeAll(async () => {
  origin = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain', ...originHeaders });
    res.end('ok');
  });
  await new Promise<void>((r) => origin.listen(0, '127.0.0.1', r));
  originPort = (origin.address() as AddressInfo).port;

  proxy = http.createServer((req, res) => {
    void (async () => {
      if (await handlePreviewRequest(req, res, makeDeps())) return;
      res.writeHead(404); res.end();
    })();
  });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  proxyPort = (proxy.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((r) => { proxy.close(() => r()); });
  await new Promise<void>((r) => { origin.close(() => r()); });
});

function get(): Promise<http.IncomingHttpHeaders> {
  return new Promise((resolve, reject) => {
    const r = http.request({
      hostname: '127.0.0.1', port: proxyPort, path: '/',
      headers: {
        host: `${originPort}-${MACHINE_ID}.${PREVIEW_DOMAIN}`,
        cookie: `preview_token-${MACHINE_ID}=${SESSION}`,
      },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.headers)); });
    r.on('error', reject); r.end();
  });
}

describe('preview responses are not indexable', () => {
  it('sets X-Robots-Tag: noindex, nofollow', async () => {
    originHeaders = {};
    const h = await get();
    expect(h['x-robots-tag']).toBe('noindex, nofollow');
  });

  it("overrides an app's permissive X-Robots-Tag", async () => {
    originHeaders = { 'X-Robots-Tag': 'all' };
    const h = await get();
    expect(h['x-robots-tag']).toBe('noindex, nofollow');
  });

  it('defaults Referrer-Policy to same-origin', async () => {
    originHeaders = {};
    const h = await get();
    expect(h['referrer-policy']).toBe('same-origin');
  });

  it("does not clobber an app's own Referrer-Policy", async () => {
    originHeaders = { 'Referrer-Policy': 'no-referrer' };
    const h = await get();
    expect(h['referrer-policy']).toBe('no-referrer');
  });
});
