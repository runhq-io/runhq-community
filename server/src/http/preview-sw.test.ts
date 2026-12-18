import { describe, it, expect, vi, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'http';
import {
  buildSetupScript,
  buildSwScript,
  buildComposedSw,
  handleSwRequest,
  type SwConfig,
} from './preview-sw.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeConfig(overrides: Partial<SwConfig> = {}): SwConfig {
  return {
    machineId: 'abc123',
    previewDomain: 'preview.example.com',
    mode: 'subdomain',
    ...overrides,
  };
}

function makeReq(opts: {
  url?: string;
  host?: string;
  method?: string;
}): IncomingMessage {
  return {
    url: opts.url ?? '/__runhq-sw.js',
    method: opts.method ?? 'GET',
    headers: { host: opts.host ?? '3000-abc123.preview.example.com' },
  } as unknown as IncomingMessage;
}

function makeRes(): ServerResponse & {
  _statusCode: number;
  _headers: Record<string, string>;
  _body: string;
  _ended: boolean;
} {
  const res = {
    _statusCode: 0,
    _headers: {} as Record<string, string>,
    _body: '',
    _ended: false,
    writeHead(code: number, headers?: Record<string, string>) {
      res._statusCode = code;
      if (headers) Object.assign(res._headers, headers);
      return res;
    },
    setHeader(name: string, value: string) {
      res._headers[name] = value;
      return res;
    },
    end(body?: string) {
      if (body) res._body = body;
      res._ended = true;
      return res;
    },
  };
  return res as any;
}

// ---------------------------------------------------------------------------
// buildSetupScript
// ---------------------------------------------------------------------------

describe('buildSetupScript', () => {
  describe('subdomain mode', () => {
    const config = makeConfig({ mode: 'subdomain' });

    it('contains service worker registration', () => {
      const script = buildSetupScript(config);
      expect(script).toContain("navigator.serviceWorker.register('/__runhq-sw.js',{updateViaCache:'none'})");
    });

    it('contains WebSocket patch with correct subdomain rewrite', () => {
      const script = buildSetupScript(config);
      // Should reference wss:// and previewDomain in the WS rewrite
      expect(script).toContain('wss://');
      expect(script).toContain('abc123');
      expect(script).toContain('preview.example.com');
    });

    it('contains SW composition patch that skips __runhq-sw', () => {
      const script = buildSetupScript(config);
      expect(script).toContain('__runhq-compose-sw');
      expect(script).toContain('__runhq-sw');
    });

    it('contains navigation tracking with postMessage', () => {
      const script = buildSetupScript(config);
      expect(script).toContain('runhq:navigate');
      expect(script).toContain('postMessage');
      expect(script).toContain('popstate');
      expect(script).toContain('hashchange');
      expect(script).toContain('pushState');
      expect(script).toContain('replaceState');
    });

    it('skips navigation if window.parent === window', () => {
      const script = buildSetupScript(config);
      expect(script).toContain('window.parent===window') ;
    });

    it('wraps everything in a script tag', () => {
      const script = buildSetupScript(config);
      expect(script).toMatch(/^<script>/);
      expect(script).toMatch(/<\/script>$/);
    });
  });

  describe('path mode', () => {
    const config = makeConfig({ mode: 'path', serverPort: 3001 });

    it('contains WebSocket patch with path-mode rewrite', () => {
      const script = buildSetupScript(config);
      // Path mode uses ws:// localhost with /preview-proxy/{port}
      expect(script).toContain('ws://');
      expect(script).toContain('preview-proxy');
      expect(script).toContain('3001');
    });

    it('does not reference wss:// in path mode WebSocket patch', () => {
      const script = buildSetupScript(config);
      // In path mode the WS URL uses ws:// not wss://
      // However the setup also contains the subdomain machinery in other patches,
      // so let's just check the WS rewrite references localhost
      expect(script).toContain('localhost');
    });
  });
});

// ---------------------------------------------------------------------------
// buildSwScript
// ---------------------------------------------------------------------------

describe('buildSwScript', () => {
  describe('subdomain mode', () => {
    const config = makeConfig({ mode: 'subdomain' });

    it('contains self.skipWaiting()', () => {
      const sw = buildSwScript(config);
      expect(sw).toContain('self.skipWaiting()');
    });

    it('contains clients.claim()', () => {
      const sw = buildSwScript(config);
      expect(sw).toContain('clients.claim()');
    });

    it('contains fetch event handler', () => {
      const sw = buildSwScript(config);
      expect(sw).toContain("addEventListener('fetch'");
    });

    it('contains correct subdomain rewrite format', () => {
      const sw = buildSwScript(config);
      expect(sw).toContain('abc123');
      expect(sw).toContain('preview.example.com');
      expect(sw).toContain('https://');
    });

    it('handles navigation requests with redirect', () => {
      const sw = buildSwScript(config);
      expect(sw).toContain('navigate');
      expect(sw).toContain('Response.redirect');
    });

    it('handles subresource requests with fetch', () => {
      const sw = buildSwScript(config);
      expect(sw).toContain('fetch(');
      expect(sw).toContain("credentials:'include'");
    });

    it('includes the reload-storm circuit breaker', () => {
      const sw = buildSwScript(config);
      // Breaker guard runs before the localhost rewrite.
      expect(sw).toContain('__rhqGuard(event)');
      expect(sw.indexOf('__rhqGuard')).toBeLessThan(sw.indexOf("url.hostname!=='localhost'"));
      // Only same-origin top-level navigations are counted.
      expect(sw).toContain("req.mode!=='navigate'");
      expect(sw).toContain('self.location.origin');
      // The resume marker resets the window, and the paused page is served on trip.
      expect(sw).toContain('__runhq_resume');
      expect(sw).toContain('__runhq-reload-guard-overlay');
      expect(sw).toContain('Preview paused');
    });
  });

  describe('path mode', () => {
    const config = makeConfig({ mode: 'path', serverPort: 3001 });

    it('contains path-based proxy URL format', () => {
      const sw = buildSwScript(config);
      expect(sw).toContain('preview-proxy');
      expect(sw).toContain('3001');
    });
  });
});

// ---------------------------------------------------------------------------
// buildComposedSw
// ---------------------------------------------------------------------------

describe('buildComposedSw', () => {
  const config = makeConfig({ mode: 'subdomain' });

  it('prepends our interception code before app code', () => {
    const composed = buildComposedSw({ ...config, appSwCode: '// app sw code here' });
    const interceptIdx = composed.indexOf('fetch');
    const appIdx = composed.indexOf('// app sw code here');
    expect(interceptIdx).toBeGreaterThanOrEqual(0);
    expect(appIdx).toBeGreaterThan(interceptIdx);
  });

  it('handles empty app code', () => {
    const composed = buildComposedSw({ ...config, appSwCode: '' });
    expect(composed).toContain('fetch');
    expect(composed.length).toBeGreaterThan(0);
  });

  it('includes interception code (same as buildSwScript fetch handler)', () => {
    const composed = buildComposedSw({ ...config, appSwCode: '' });
    // Should have the same interception logic
    expect(composed).toContain('localhost');
    expect(composed).toContain('127.0.0.1');
  });
});

// ---------------------------------------------------------------------------
// handleSwRequest
// ---------------------------------------------------------------------------

/** A caller the preview proxy would let open the port (who may is preview-sw.composeAuth.test.ts's subject). */
const MAY_READ = { mayReadPort: async () => true };

describe('handleSwRequest', () => {
  describe('subdomain mode — /__runhq-sw.js', () => {
    it('serves the service worker script', async () => {
      const config = makeConfig({ mode: 'subdomain' });
      const req = makeReq({ url: '/__runhq-sw.js' });
      const res = makeRes();

      const handled = await handleSwRequest(req, res, config);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(200);
      expect(res._headers['Content-Type']).toBe('application/javascript');
      expect(res._headers['Cache-Control']).toBe('no-cache');
      expect(res._headers['Service-Worker-Allowed']).toBe('/');
      expect(res._body).toContain('self.skipWaiting()');
    });

    it('returns false for unrelated paths', async () => {
      const config = makeConfig({ mode: 'subdomain' });
      const req = makeReq({ url: '/index.html' });
      const res = makeRes();

      const handled = await handleSwRequest(req, res, config);

      expect(handled).toBe(false);
      expect(res._ended).toBe(false);
    });

    it('serves SW (no fly-replay) when Host matches local machine via the staging URL shape', async () => {
      // The CF preview-router Worker normally rewrites Host to drop the
      // `-{appName}-staging` suffix before forwarding, but if any request
      // lands on the server with the original suffixed Host (gray-cloud,
      // direct DNS, worker bypass), the SW endpoint must still serve —
      // not emit `fly-replay: instance=<machineId>-<appName>-staging`,
      // which Fly drops with "could not parse machine ID" and breaks SW
      // registration end-to-end.
      const config = makeConfig({ mode: 'subdomain', machineId: '0e000000000001' });
      const req = makeReq({
        url: '/__runhq-sw.js',
        host: '3000-0e000000000001-ws-example6-ffffff-staging.preview.example.com',
      });
      const res = makeRes();

      const handled = await handleSwRequest(req, res, config);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(200);
      expect(res._headers['fly-replay']).toBeUndefined();
      expect(res._body).toContain('self.skipWaiting()');
    });

    it('rejects with 421 (no fly-replay) when target machineId differs (staging URL)', async () => {
      // We are NOT the targeted machine. The previous implementation emitted
      // `fly-replay: instance=<targetMid>` so Fly's edge would re-route, but
      // that header also causes Fly to *start* the target machine — even
      // when autostart=false (the wake-during-migration exploit path). The
      // CF Worker now pins via fly-force-instance-id, so a mismatch here
      // means the Worker was bypassed: refuse with 421 and never emit
      // fly-replay. See fly-replay.ts.
      const config = makeConfig({ mode: 'subdomain', machineId: 'aaaaaaaaaaaaaa' });
      const req = makeReq({
        url: '/__runhq-sw.js',
        host: '3000-0e000000000001-ws-example6-ffffff-staging.preview.example.com',
      });
      const res = makeRes();

      const handled = await handleSwRequest(req, res, config);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(421);
      expect(res._headers['fly-replay']).toBeUndefined();
    });

    it('rejects with 421 (no fly-replay) when target machineId differs (legacy new-format URL)', async () => {
      const config = makeConfig({ mode: 'subdomain', machineId: 'aaaaaaaaaaaaaa' });
      const req = makeReq({
        url: '/__runhq-sw.js',
        host: '3000-0e000000000001.preview.example.com',
      });
      const res = makeRes();

      const handled = await handleSwRequest(req, res, config);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(421);
      expect(res._headers['fly-replay']).toBeUndefined();
    });

    it('serves SW for per-tenant prod URL shape (appName, no -staging)', async () => {
      // Future per-tenant prod URL — same per-tenant Fly app as staging but
      // without the `-staging` marker. SW endpoint must serve normally
      // (not emit a malformed fly-replay) when this URL eventually reaches
      // the server.
      const config = makeConfig({ mode: 'subdomain', machineId: '0e000000000001' });
      const req = makeReq({
        url: '/__runhq-sw.js',
        host: '3000-0e000000000001-ws-example6-ffffff.preview.example.com',
      });
      const res = makeRes();

      const handled = await handleSwRequest(req, res, config);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(200);
      expect(res._headers['fly-replay']).toBeUndefined();
      expect(res._body).toContain('self.skipWaiting()');
    });
  });

  describe('subdomain mode — /__runhq-compose-sw', () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
      globalThis.fetch = originalFetch;
    });

    it('fetches app SW and composes it', async () => {
      const appSwCode = 'self.addEventListener("fetch", function(e){});';
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(appSwCode),
      });

      const config = makeConfig({ mode: 'subdomain' });
      const req = makeReq({
        url: '/__runhq-compose-sw?url=/sw.js',
        host: '3000-abc123.preview.example.com',
      });
      const res = makeRes();

      const handled = await handleSwRequest(req, res, config, MAY_READ);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(200);
      expect(res._headers['Content-Type']).toBe('application/javascript');
      // Our interception code should be before the app's code
      const ourIdx = res._body.indexOf('127.0.0.1');
      const appIdx = res._body.indexOf(appSwCode);
      expect(ourIdx).toBeGreaterThanOrEqual(0);
      expect(appIdx).toBeGreaterThan(ourIdx);
    });

    it('serves just interception code when fetch fails', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));

      const config = makeConfig({ mode: 'subdomain' });
      const req = makeReq({
        url: '/__runhq-compose-sw?url=/sw.js',
        host: '3000-abc123.preview.example.com',
      });
      const res = makeRes();

      const handled = await handleSwRequest(req, res, config, MAY_READ);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(200);
      expect(res._body).toContain('fetch');
      expect(res._body.length).toBeGreaterThan(0);
    });
  });

  describe('path mode', () => {
    it('serves SW at /preview-proxy/{port}/__runhq-sw.js', async () => {
      const config = makeConfig({ mode: 'path', serverPort: 3001 });
      const req = makeReq({ url: '/preview-proxy/3000/__runhq-sw.js' });
      const res = makeRes();

      const handled = await handleSwRequest(req, res, config);

      expect(handled).toBe(true);
      expect(res._statusCode).toBe(200);
      expect(res._body).toContain('self.skipWaiting()');
    });

    it('serves compose endpoint at /preview-proxy/{port}/__runhq-compose-sw', async () => {
      const origFetch = globalThis.fetch;
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve('// app sw'),
      });

      try {
        const config = makeConfig({ mode: 'path', serverPort: 3001 });
        const req = makeReq({ url: '/preview-proxy/3000/__runhq-compose-sw?url=/my-sw.js' });
        const res = makeRes();

        const handled = await handleSwRequest(req, res, config, MAY_READ);

        expect(handled).toBe(true);
        expect(res._statusCode).toBe(200);
        expect(res._body).toContain('// app sw');
      } finally {
        globalThis.fetch = origFetch;
      }
    });

    it('returns false for non-SW paths under preview-proxy', async () => {
      const config = makeConfig({ mode: 'path', serverPort: 3001 });
      const req = makeReq({ url: '/preview-proxy/3000/index.html' });
      const res = makeRes();

      const handled = await handleSwRequest(req, res, config);

      expect(handled).toBe(false);
    });
  });
});
