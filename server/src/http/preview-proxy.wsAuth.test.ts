/**
 * Authorization tests for the preview WebSocket upgrade path.
 *
 * SECURITY REGRESSION GUARD: the WS upgrade must clear the SAME bar as the HTTP
 * preview path (handlePreviewRequest). A tokenless / unauthenticated upgrade
 * must be rejected and the socket destroyed — it must NEVER be piped to
 * `localhost:{port}` (which would expose the previewed app's dev/data WebSocket
 * to anyone who can reach the machine on the right subdomain).
 *
 * The two outcomes are distinguished by what the handler writes to the socket:
 *   - REJECTED   ⇒ our code writes `HTTP/1.1 401 Unauthorized` and destroys it.
 *   - AUTHORIZED ⇒ the request is proxied to the upstream; a `401` is NEVER
 *                  written (the upstream may refuse with 502, but that's not us).
 * This holds regardless of whether anything is actually listening on the port.
 */
import { describe, it, expect, vi } from 'vitest';
import * as http from 'http';
import { EventEmitter } from 'events';
import { handlePreviewUpgrade, handlePathBasedPreviewUpgrade } from './preview-proxy.js';
import type { PreviewProxyDeps } from './preview-proxy.js';
import type { AuthService, AuthResult } from '../auth/index.js';
import { signPreviewToken, verifyPreviewToken } from '../services/prPreview/previewToken.js';
import { ScriptedAccessPolicy } from '../auth/accessPolicy.testing.js';
import { NetworkSessionRegistry } from '../auth/networkSessions.js';

const SECRET = 'test-ws-secret';
const TEST_PORT = 3101;
const TEST_JOB_ID = 'job_ws1';
const TEST_MACHINE_ID = process.env.FLY_MACHINE_ID ?? 'testmachine';
const TEST_PREVIEW_HOST = `${TEST_PORT}-${TEST_MACHINE_ID}.preview.example.com`;
const PREVIEW_DOMAIN = 'preview.example.com';

function makeUpgradeReq(opts: { url?: string; host?: string; cookie?: string; proto?: string }): http.IncomingMessage {
  const req = new EventEmitter() as http.IncomingMessage;
  req.headers = {
    host: opts.host ?? TEST_PREVIEW_HOST,
    ...(opts.cookie ? { cookie: opts.cookie } : {}),
    ...(opts.proto ? { 'x-forwarded-proto': opts.proto } : {}),
  };
  req.rawHeaders = ['Host', opts.host ?? TEST_PREVIEW_HOST, 'Upgrade', 'websocket'];
  req.url = opts.url ?? '/';
  req.method = 'GET';
  return req;
}

interface FakeSocket extends EventEmitter {
  written: string;
  destroyed: boolean;
}

function makeSocket(): FakeSocket {
  const s = new EventEmitter() as FakeSocket;
  s.written = '';
  s.destroyed = false;
  (s as any).write = (chunk: string) => { s.written += String(chunk); return true; };
  (s as any).destroy = () => { s.destroyed = true; };
  (s as any).pipe = () => s;
  (s as any).end = (chunk?: string) => { if (chunk) s.written += String(chunk); s.destroyed = true; };
  return s;
}

function makeDeps(over: Partial<PreviewProxyDeps> = {}): PreviewProxyDeps {
  const authFail: AuthResult = { success: false, error: 'no' };
  const auth: AuthService = { mode: 'token', networkRefusal: () => null, authenticate: vi.fn().mockResolvedValue(authFail) };
  return {
    auth,
    previewDomain: PREVIEW_DOMAIN,
    isPortPublic: vi.fn().mockResolvedValue(false),
    validateStaffPreviewToken: (token: string, port: number) =>
      verifyPreviewToken(SECRET, token, port, Date.now(), TEST_JOB_ID),
    ...over,
  };
}

// Let the fire-and-forget authorize-then-proxy microtasks settle.
const settle = () => new Promise((r) => setTimeout(r, 25));

describe('handlePreviewUpgrade — authorization', () => {
  it('REJECTS a tokenless upgrade: claims the socket, writes 401, destroys it', async () => {
    const req = makeUpgradeReq({ url: '/', proto: 'https' });
    const socket = makeSocket();
    const claimed = handlePreviewUpgrade(req, socket as unknown as import("stream").Duplex, Buffer.alloc(0), makeDeps());
    expect(claimed).toBe(true); // it IS a preview host — claim the socket
    await settle();
    expect(socket.destroyed).toBe(true);
    expect(socket.written).toMatch(/^HTTP\/1\.1 401/);
  });

  it('AUTHORIZES a valid staff token for the correct port + job (never writes 401)', async () => {
    const tok = signPreviewToken(SECRET, TEST_PORT, Date.now() + 60_000, TEST_JOB_ID);
    const req = makeUpgradeReq({ url: `/?__preview_token=${tok}`, proto: 'https' });
    const socket = makeSocket();
    handlePreviewUpgrade(req, socket as unknown as import("stream").Duplex, Buffer.alloc(0), makeDeps());
    await settle();
    expect(socket.written).not.toMatch(/401/);
  });

  it('REJECTS a staff token signed for a DIFFERENT port → 401', async () => {
    const tok = signPreviewToken(SECRET, 9999, Date.now() + 60_000, TEST_JOB_ID);
    const req = makeUpgradeReq({ url: `/?__preview_token=${tok}`, proto: 'https' });
    const socket = makeSocket();
    handlePreviewUpgrade(req, socket as unknown as import("stream").Duplex, Buffer.alloc(0), makeDeps());
    await settle();
    expect(socket.destroyed).toBe(true);
    expect(socket.written).toMatch(/^HTTP\/1\.1 401/);
  });

  it('REJECTS a staff token bound to a different job (port-recycling) → 401', async () => {
    const tok = signPreviewToken(SECRET, TEST_PORT, Date.now() + 60_000, 'job_stale');
    const req = makeUpgradeReq({ url: `/?__preview_token=${tok}`, proto: 'https' });
    const socket = makeSocket();
    // Validator binds to TEST_JOB_ID (the port's current job), so a token for
    // job_stale must be rejected even though the port + signature are valid.
    handlePreviewUpgrade(req, socket as unknown as import("stream").Duplex, Buffer.alloc(0), makeDeps());
    await settle();
    expect(socket.written).toMatch(/^HTTP\/1\.1 401/);
  });

  it('AUTHORIZES when the port is a public tab (no token needed)', async () => {
    const req = makeUpgradeReq({ url: '/', proto: 'https' });
    const socket = makeSocket();
    handlePreviewUpgrade(req, socket as unknown as import("stream").Duplex, Buffer.alloc(0), makeDeps({ isPortPublic: vi.fn().mockResolvedValue(true) }));
    await settle();
    expect(socket.written).not.toMatch(/401/);
  });

  it('AUTHORIZES a valid workspace session cookie', async () => {
    const authOk: AuthResult = { success: true } as AuthResult;
    const auth: AuthService = { mode: 'token', networkRefusal: () => null, authenticate: vi.fn().mockResolvedValue(authOk) };
    const req = makeUpgradeReq({ cookie: `preview_token-${TEST_MACHINE_ID}=sess-jwt`, proto: 'https' });
    const socket = makeSocket();
    handlePreviewUpgrade(req, socket as unknown as import("stream").Duplex, Buffer.alloc(0), makeDeps({ auth }));
    await settle();
    expect(socket.written).not.toMatch(/401/);
  });

  it('returns false (does not claim) for a non-preview host', () => {
    const req = makeUpgradeReq({ host: 'app.example.com', url: '/ws' });
    const socket = makeSocket();
    const claimed = handlePreviewUpgrade(req, socket as unknown as import("stream").Duplex, Buffer.alloc(0), makeDeps());
    expect(claimed).toBe(false);
    expect(socket.written).toBe('');
  });
});

describe('handlePathBasedPreviewUpgrade — authorization', () => {
  it('REJECTS a tokenless path-based upgrade → 401, socket destroyed', async () => {
    const req = makeUpgradeReq({ host: 'localhost:3001', url: `/preview-proxy/${TEST_PORT}/socket` });
    const socket = makeSocket();
    const claimed = handlePathBasedPreviewUpgrade(req, socket as unknown as import("stream").Duplex, Buffer.alloc(0), makeDeps());
    expect(claimed).toBe(true);
    await settle();
    expect(socket.destroyed).toBe(true);
    expect(socket.written).toMatch(/^HTTP\/1\.1 401/);
  });

  it('returns false (does not claim) for a non-preview path', () => {
    const req = makeUpgradeReq({ host: 'localhost:3001', url: '/ws' });
    const socket = makeSocket();
    const claimed = handlePathBasedPreviewUpgrade(req, socket as unknown as import("stream").Duplex, Buffer.alloc(0), makeDeps());
    expect(claimed).toBe(false);
  });
});

describe('preview WebSocket upgrades under the network policy', () => {
  it('a session refused for its network is answered 403 with the refusal', async () => {
    const refusal = { error: 'IP_NOT_ALLOWED' as const, ip: '203.0.113.9', workspaces: [{ id: 'ws_1', name: 'Acme' }] };
    const refused: AuthResult = { success: false, error: 'IP_NOT_ALLOWED', reason: 'network', network: refusal };
    const auth: AuthService = { mode: 'token', networkRefusal: () => null, authenticate: vi.fn().mockResolvedValue(refused) };
    const req = makeUpgradeReq({ cookie: `preview_token-${TEST_MACHINE_ID}=sess-jwt`, proto: 'https' });
    const socket = makeSocket();
    handlePreviewUpgrade(req, socket as unknown as import("stream").Duplex, Buffer.alloc(0), makeDeps({ auth }));
    await settle();
    expect(socket.written).toMatch(/^HTTP\/1\.1 403 Forbidden/);
    expect(socket.written).toContain('"error":"IP_NOT_ALLOWED"');
  });

  it('an authorized preview socket is dropped when the policy stops admitting it', async () => {
    const policy = new ScriptedAccessPolicy();
    const networkSessions = new NetworkSessionRegistry(policy);
    networkSessions.start(1_000_000);
    try {
      const authOk: AuthResult = { success: true, userId: 'u1', credential: { userId: 'u1' } };
      const auth: AuthService = { mode: 'token', networkRefusal: () => null, authenticate: vi.fn().mockResolvedValue(authOk) };
      const req = makeUpgradeReq({ cookie: `preview_token-${TEST_MACHINE_ID}=sess-jwt`, proto: 'https' });
      const socket = makeSocket();
      handlePreviewUpgrade(req, socket as unknown as import("stream").Duplex, Buffer.alloc(0), makeDeps({ auth, networkSessions }));
      await settle();
      expect(networkSessions.size).toBe(1);
      // From here on, only the policy may destroy the client socket.
      const destroy = vi.fn();
      (socket as unknown as { destroy: () => void }).destroy = destroy;
      // Restricted: this request's address was never established by an
      // ingress (unknown), which no allowlist admits.
      policy.restrictTo(['198.51.100.20']);
      expect(destroy).toHaveBeenCalledTimes(1);
      expect(networkSessions.size).toBe(0);
    } finally {
      networkSessions.stop();
    }
  });
});

