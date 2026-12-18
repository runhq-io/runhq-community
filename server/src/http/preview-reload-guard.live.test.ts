/**
 * Real-browser reproduction + fix verification for the preview reload-storm
 * circuit breaker (Service Worker, buildSwInterceptionCode).
 *
 * Reproduces the exact production loop: a dynamic import whose dep request
 * returns Vite's instant 504 ("Outdated Optimize Dep"), plus an app-level
 * `ChunkErrorBoundary` that hard-reloads on import failure. With the breaker
 * OFF the page reload-loops unbounded; with it ON (real setup script + real
 * Service Worker) the navigations are capped and the SW serves a recovery
 * page that breaks the loop.
 *
 * Served from 127.0.0.2 (not localhost/127.0.0.1) so the SW's localhost→proxy
 * rewrite does not fire on the test's own requests — mirroring the production
 * `*.example.net` origin where same-origin app requests are left untouched.
 *
 * Excluded from the default suite (`*.live.test.ts`); run explicitly:
 *   pnpm -F @runhq/server exec vitest run preview-reload-guard.live
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Browser, chromium } from 'playwright';
import { buildSetupScript, buildSwScript } from './preview-sw.js';

const HOST = '127.0.0.2';
const config = {
  machineId: 'abcdef01234567',
  previewDomain: 'example.net',
  mode: 'subdomain' as const,
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeServer(): { server: http.Server; getLoads: () => number } {
  let loads = 0;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${HOST}`);
    if (url.pathname === '/dep.js') {
      // Simulate Vite's instant stale-optimize-dep 504.
      res.writeHead(504);
      res.end();
      return;
    }
    if (url.pathname === '/__runhq-sw.js') {
      res.writeHead(200, {
        'content-type': 'application/javascript',
        'cache-control': 'no-cache',
        'service-worker-allowed': '/',
      });
      res.end(buildSwScript(config));
      return;
    }
    if (url.pathname === '/') {
      loads++;
      const guard = url.searchParams.get('guard') === 'on';
      const setup = guard ? buildSetupScript(config) : '';
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        `<!doctype html><html><head>${setup}</head><body>` +
          `<div id="app">loading</div>` +
          `<script type="module">` +
          `import('/dep.js?v=stale').catch(function(){` +
          `var a=document.getElementById('app');if(a)a.textContent='Updating...';` +
          `location.reload();` +
          `});` +
          `</script></body></html>`,
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  return { server, getLoads: () => loads };
}

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, HOST, resolve));
  return (server.address() as AddressInfo).port;
}

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({
    executablePath: '/usr/bin/chromium',
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
    timeout: 60000,
  });
}, 60000);
afterAll(async () => {
  await browser?.close();
}, 30000);

describe('preview reload-storm circuit breaker', () => {
  it('reproduces an UNBOUNDED reload loop when the breaker is OFF', async () => {
    const { server, getLoads } = makeServer();
    const port = await listen(server);
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`http://${HOST}:${port}/?guard=off`, { waitUntil: 'commit' }).catch(() => {});
    await sleep(5000);
    const loads = getLoads();
    await ctx.close();
    server.close();
    // eslint-disable-next-line no-console
    console.log(`[reload-guard] OFF loads in 5s = ${loads}`);
    // A real loop racks up many loads in 5s; assert clearly runaway.
    expect(loads).toBeGreaterThan(15);
  }, 30000);

  it('CAPS the reloads and serves the recovery page when the breaker is ON', async () => {
    const { server, getLoads } = makeServer();
    const port = await listen(server);
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await page.goto(`http://${HOST}:${port}/?guard=on`, { waitUntil: 'commit' }).catch(() => {});
    await sleep(6000);
    const loads = getLoads();
    // Page is now stable (SW serves the paused page) — the overlay must show.
    const overlay = await page.locator('#__runhq-reload-guard-overlay').count();
    const retry = await page.locator('#__runhq-reload-guard-retry').count();
    await ctx.close();
    server.close();
    // eslint-disable-next-line no-console
    console.log(`[reload-guard] ON loads in 6s = ${loads}, overlay=${overlay}, retry=${retry}`);
    expect(loads).toBeLessThanOrEqual(12); // MAX=7 + first-load/activation slack
    expect(overlay).toBe(1);
    expect(retry).toBe(1);
  }, 30000);
});
