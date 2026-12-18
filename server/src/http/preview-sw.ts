/**
 * Service Worker scripts and composition endpoint for the preview proxy.
 *
 * Generates:
 * 1. A setup script injected into HTML <head> (SW registration, WS patch,
 *    SW composition patch, navigation tracking)
 * 2. A standalone Service Worker (fetch interception for localhost→proxy rewrite)
 * 3. A composed Service Worker (our interception + app's original SW)
 * 4. An HTTP handler that serves these scripts and the composition endpoint
 */

import type { IncomingMessage, ServerResponse } from 'http';
import { parsePathBasedPreview, parsePreviewSubdomain, PATH_PREFIX } from './preview-proxy.js';
import type { LoopbackPreviewOrigin } from './preview-host.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SwConfig {
  machineId: string;
  previewDomain: string;
  mode: 'subdomain' | 'path';
  serverPort?: number;
  /**
   * Suffix appended to the leftmost hostname label, e.g. `-<flyAppName>`
   * for per-tenant Fly workspaces (see preview-host.ts). Empty string for
   * non-Fly deployments. Generated URLs become
   * `<port>-<machineId><extraSuffix>.<previewDomain>`.
   */
  hostExtraSuffix?: string;
  /**
   * Set when previews live under a loopback domain (preview-host.ts
   * `loopbackPreviewOrigin`): generated URLs then take its protocol and
   * port (`http://<port>-local.localhost:<serverPort>`) instead of the edge's
   * https on the default port.
   */
  loopbackOrigin?: LoopbackPreviewOrigin | null;
}

interface ComposedSwConfig extends SwConfig {
  appSwCode: string;
}

// ---------------------------------------------------------------------------
// Shared helper: proxy URL builder expression (for use inside generated JS)
// ---------------------------------------------------------------------------

/** A JS expression for the loopback preview origin of `port` (in scope), under `protocol`. */
function loopbackOriginExpr(origin: LoopbackPreviewOrigin, protocol: string): string {
  return `${JSON.stringify(`${protocol}//`)}+port+${JSON.stringify(`-${origin.machineLabel}.${origin.domain}:${origin.port}`)}`;
}

/**
 * Returns a JS expression string that, given variables `port`, `pathname`, and
 * `search` in scope, evaluates to the proxy URL.
 */
function proxyUrlExpr(config: SwConfig): string {
  if (config.mode === 'subdomain' && config.loopbackOrigin) {
    return `${loopbackOriginExpr(config.loopbackOrigin, config.loopbackOrigin.protocol)}+pathname+search`;
  }
  if (config.mode === 'subdomain') {
    const suffix = config.hostExtraSuffix ?? '';
    return `'https://'+port+'-'+${JSON.stringify(config.machineId)}+${JSON.stringify(suffix)}+'.'+${JSON.stringify(config.previewDomain)}+pathname+search`;
  }
  const sp = config.serverPort ?? 3001;
  return `'http://localhost:${sp}${PATH_PREFIX}/'+port+pathname+search`;
}

/**
 * Returns a JS expression for building WebSocket proxy URLs.
 * Variables `port`, `path`, and `search` must be in scope.
 */
function wsProxyUrlExpr(config: SwConfig): string {
  if (config.mode === 'subdomain' && config.loopbackOrigin) {
    const wsProtocol = config.loopbackOrigin.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${loopbackOriginExpr(config.loopbackOrigin, wsProtocol)}+path+search`;
  }
  if (config.mode === 'subdomain') {
    const suffix = config.hostExtraSuffix ?? '';
    return `'wss://'+port+'-'+${JSON.stringify(config.machineId)}+${JSON.stringify(suffix)}+'.'+${JSON.stringify(config.previewDomain)}+path+search`;
  }
  const sp = config.serverPort ?? 3001;
  return `'ws://localhost:${sp}${PATH_PREFIX}/'+port+path+search`;
}

// ---------------------------------------------------------------------------
// Reload-storm circuit breaker (served inside the Service Worker)
// ---------------------------------------------------------------------------

/**
 * The static HTML the Service Worker serves once a navigation storm is
 * detected. It contains no application code and never reloads, so it breaks
 * the loop. A "Retry" button re-navigates to the same URL with a
 * `__runhq_resume` marker that resets the breaker.
 *
 * Why this lives in the SW and not the injected page script: a runaway app
 * (e.g. a `ChunkErrorBoundary` that hard-reloads on a failed dynamic import)
 * calls `location.reload()`, but `location.reload` / `assign` / `replace` are
 * `[LegacyUnforgeable]` in modern browsers and cannot be overridden from page
 * script. The Service Worker is the only layer that can actually intercept the
 * resulting navigation and short-circuit it.
 */
const RELOAD_GUARD_PAUSED_HTML =
  '<!doctype html><html><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Preview paused</title></head>' +
  '<body style="margin:0;background:#0b0b0f;color:#e7e7ea;font:14px/1.5 system-ui,-apple-system,sans-serif">' +
  '<div id="__runhq-reload-guard-overlay" style="position:fixed;inset:0;display:flex;align-items:center;justify-content:center;padding:24px">' +
  '<div style="max-width:460px;text-align:center">' +
  '<div style="font-size:16px;font-weight:600;margin-bottom:8px">Preview paused</div>' +
  '<div style="opacity:.8;margin-bottom:18px">The dev server is re-optimizing dependencies and this page was reloading in a loop. ' +
  'RunHQ paused it to prevent a crash &mdash; click retry once it settles.</div>' +
  '<button id="__runhq-reload-guard-retry" style="background:#5b5bd6;color:#fff;border:0;border-radius:8px;padding:9px 18px;font:inherit;font-weight:600;cursor:pointer">Retry</button>' +
  '</div></div>' +
  '<script>document.getElementById("__runhq-reload-guard-retry").addEventListener("click",function(){' +
  'var u=new URL(location.href);u.searchParams.set("__runhq_resume","1");location.href=u.toString();});<\/script>' +
  '</body></html>';

/**
 * Sliding-window navigation breaker, prepended to every SW fetch handler.
 *
 * Counts same-origin top-level navigations in an in-memory window (the SW
 * stays alive across a rapid reload storm, so in-memory state is sufficient —
 * and resetting between storms is harmless). Once navigations exceed the cap,
 * navigation requests are answered with the static paused page instead of
 * reaching the network, breaking the loop. The `__runhq_resume` marker resets
 * the counter so the user's "Retry" gets a clean attempt.
 */
function buildReloadGuardCode(): string {
  return [
    `var __rhqNav=[];var __RHQ_WIN=10000,__RHQ_MAX=7;`,
    `var __RHQ_PAUSED=${JSON.stringify(RELOAD_GUARD_PAUSED_HTML)};`,
    `function __rhqGuard(event){`,
    `var req=event.request;`,
    `if(req.mode!=='navigate')return false;`,
    `try{`,
    `var nu=new URL(req.url);`,
    `if(nu.origin!==self.location.origin)return false;`,
    `if(nu.searchParams.has('__runhq_resume')){__rhqNav=[];return false;}`,
    `var now=Date.now();`,
    `__rhqNav=__rhqNav.filter(function(t){return now-t<__RHQ_WIN});`,
    `__rhqNav.push(now);`,
    `if(__rhqNav.length>__RHQ_MAX){`,
    `event.respondWith(new Response(__RHQ_PAUSED,{status:200,headers:{'content-type':'text/html;charset=utf-8'}}));`,
    `return true;`,
    `}`,
    `}catch(e){}`,
    `return false;`,
    `}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Shared: fetch interception code for Service Workers
// ---------------------------------------------------------------------------

/**
 * Build the fetch-interception JS code shared by both the standalone SW
 * (`buildSwScript`) and the composed SW (`buildComposedSw`).
 *
 * The returned code adds a `fetch` event listener that:
 * 1. Breaks runaway navigation/reload storms (serves a paused page), and
 * 2. Rewrites `localhost` / `127.0.0.1` requests to the proxy URL.
 */
function buildSwInterceptionCode(config: SwConfig): string {
  const pExpr = proxyUrlExpr(config);

  return [
    buildReloadGuardCode(),
    `self.addEventListener('fetch',function(event){`,
    `if(__rhqGuard(event))return;`,
    `var url=new URL(event.request.url);`,
    `if(url.hostname!=='localhost'&&url.hostname!=='127.0.0.1')return;`,
    `var port=url.port||'80';`,
    `var pathname=url.pathname;`,
    `var search=url.search;`,
    `var proxyUrl=${pExpr};`,
    `if(event.request.mode==='navigate'){`,
    `event.respondWith(Response.redirect(proxyUrl,302));`,
    `return;`,
    `}`,
    `var hasBody=event.request.method!=='GET'&&event.request.method!=='HEAD';`,
    `var opts={`,
    `method:event.request.method,`,
    `headers:event.request.headers,`,
    `body:hasBody?event.request.body:undefined,`,
    `credentials:'include',`,
    `redirect:'follow'`,
    `};`,
    `if(hasBody)opts.duplex='half';`,
    `event.respondWith(fetch(proxyUrl,opts));`,
    `});`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// 1. buildSetupScript — injected into HTML <head>
// ---------------------------------------------------------------------------

/**
 * Build the inline `<script>` tag injected into every proxied HTML page.
 *
 * Contains four sections:
 * A) SW registration
 * B) WebSocket constructor patch
 * C) SW composition patch (navigator.serviceWorker.register override)
 * D) Navigation tracking (postMessage to parent frame)
 */
export function buildSetupScript(config: SwConfig): string {
  const sectionA = [
    `if('serviceWorker' in navigator){`,
    `navigator.serviceWorker.register('/__runhq-sw.js',{updateViaCache:'none'}).catch(function(e){`,
    `console.warn('[RunHQ] SW registration failed:',e);`,
    `});`,
    `}`,
  ].join('\n');

  const wsExpr = wsProxyUrlExpr(config);
  const sectionB = [
    `(function(){`,
    `var OrigWS=window.WebSocket;`,
    `function PatchedWS(url,protocols){`,
    `var u;try{u=new URL(url)}catch(e){return new OrigWS(url,protocols)}`,
    `if(u.hostname==='localhost'||u.hostname==='127.0.0.1'){`,
    `var port=u.port||'80';`,
    `var path=u.pathname;`,
    `var search=u.search;`,
    `var proxyUrl=${wsExpr};`,
    `return protocols!==undefined?new OrigWS(proxyUrl,protocols):new OrigWS(proxyUrl);`,
    `}`,
    `return protocols!==undefined?new OrigWS(url,protocols):new OrigWS(url);`,
    `}`,
    `PatchedWS.prototype=OrigWS.prototype;`,
    `PatchedWS.CONNECTING=OrigWS.CONNECTING;`,
    `PatchedWS.OPEN=OrigWS.OPEN;`,
    `PatchedWS.CLOSING=OrigWS.CLOSING;`,
    `PatchedWS.CLOSED=OrigWS.CLOSED;`,
    `window.WebSocket=PatchedWS;`,
    `})();`,
  ].join('\n');

  const sectionC = [
    `(function(){`,
    `if(!('serviceWorker' in navigator))return;`,
    `var origRegister=navigator.serviceWorker.register.bind(navigator.serviceWorker);`,
    `navigator.serviceWorker.register=function(scriptURL,opts){`,
    `var s=String(scriptURL);`,
    `if(s.indexOf('__runhq-sw')!==-1)return origRegister(scriptURL,opts);`,
    `var composeUrl='/__runhq-compose-sw?url='+encodeURIComponent(s);`,
    `return origRegister(composeUrl,opts);`,
    `};`,
    `})();`,
  ].join('\n');

  const sectionD = [
    `(function(){`,
    `if(window.parent===window)return;`,
    `var last='';`,
    `function report(){var u=location.href;if(u===last)return;last=u;window.parent.postMessage({type:'runhq:navigate',url:u},'*')}`,
    `window.addEventListener('popstate',report);`,
    `window.addEventListener('hashchange',report);`,
    `var origPush=history.pushState;`,
    `history.pushState=function(){var r=origPush.apply(this,arguments);report();return r};`,
    `var origReplace=history.replaceState;`,
    `history.replaceState=function(){var r=origReplace.apply(this,arguments);report();return r};`,
    `report();`,
    `})();`,
  ].join('\n');

  return `<script>${sectionA}\n${sectionB}\n${sectionC}\n${sectionD}</script>`;
}

// ---------------------------------------------------------------------------
// 2. buildSwScript — standalone Service Worker file
// ---------------------------------------------------------------------------

/**
 * Build the complete `/__runhq-sw.js` Service Worker script.
 */
export function buildSwScript(config: SwConfig): string {
  const installAndActivate = [
    `self.addEventListener('install',function(){self.skipWaiting()});`,
    `self.addEventListener('activate',function(event){event.waitUntil(clients.claim())});`,
  ].join('\n');

  return `${installAndActivate}\n${buildSwInterceptionCode(config)}`;
}

// ---------------------------------------------------------------------------
// 3. buildComposedSw — interception code + app SW
// ---------------------------------------------------------------------------

/**
 * Build a composed Service Worker: our interception fetch handler prepended
 * before the application's original SW code.
 */
export function buildComposedSw(config: ComposedSwConfig): string {
  const interception = buildSwInterceptionCode(config);
  if (!config.appSwCode) return interception;
  return `${interception}\n${config.appSwCode}`;
}

// ---------------------------------------------------------------------------
// 4. handleSwRequest — HTTP handler
// ---------------------------------------------------------------------------

/**
 * Determine the target port from the request context.
 * - Subdomain mode: parse `{port}-{machineId}.{previewDomain}` from Host header
 * - Path mode: parse `/preview-proxy/{port}/...` from URL
 */
function resolvePort(
  req: IncomingMessage,
  config: SwConfig,
): number | null {
  if (config.mode === 'subdomain') {
    const host = req.headers.host || '';
    const hostname = host.split(':')[0];
    const suffix = `.${config.previewDomain}`;
    if (!hostname.endsWith(suffix)) return null;
    const label = hostname.slice(0, -suffix.length);
    const match = label.match(/^(\d{1,5})-/);
    if (!match) return null;
    const port = parseInt(match[1], 10);
    return port >= 1 && port <= 65535 ? port : null;
  }
  // Path mode: port was already extracted by parsePathBasedPreview
  const parsed = parsePathBasedPreview(req.url || '/');
  return parsed ? parsed.port : null;
}

/**
 * Who may have the composition endpoint read the previewed port.
 *
 * `/__runhq-compose-sw?url=<path>` has THIS server fetch `<path>` from the port and return the body, and it is served
 * ahead of the preview proxy's own authorization. Unjudged, it reads any GET on any local port for anyone who knows a
 * preview hostname. So the caller must clear exactly the bar the proxy sets for that port (a member's session, a
 * staff token for it, or a port that is public) — `isPreviewPortAuthorized`, wired in server.ts.
 */
export interface SwAccess {
  /** May this request's caller open `port`? Absent: nobody may (nothing is read). */
  mayReadPort?: (req: IncomingMessage, port: number) => Promise<boolean>;
}

/**
 * Serve Service Worker scripts and the composition endpoint.
 *
 * Handles:
 * - `/__runhq-sw.js` → standalone SW script
 * - `/__runhq-compose-sw?url=...` → composed SW (fetch app SW, prepend interception)
 *
 * For path mode, strips `/preview-proxy/{port}` prefix before matching.
 *
 * Returns `true` if the request was handled, `false` otherwise.
 */
export async function handleSwRequest(
  req: IncomingMessage,
  res: ServerResponse,
  config: SwConfig,
  access: SwAccess = {},
): Promise<boolean> {
  let effectivePath = req.url || '/';

  // In subdomain mode, refuse if the SW request landed on a machine that
  // isn't the target encoded in the Host header. The SW must be served with
  // the right machineId baked in — serving from the wrong machine would
  // ship a SW pinned to the wrong instance.
  //
  // Use parsePreviewSubdomain so the per-tenant URL shape
  // (`{port}-{machineId}-{appName}[-staging].{previewDomain}`) is handled
  // correctly.
  //
  // We refuse with 421 rather than emit `fly-replay`. The Worker pins via
  // `fly-force-instance-id`, so a mismatch here means the Worker was
  // bypassed (or buggy) — and an attacker who can synthesize a Host header
  // could otherwise use fly-replay to wake stopped peer machines. See
  // ee/http/fly-replay.ts for the full security rationale.
  if (config.mode === 'subdomain' && config.machineId) {
    const parsed = parsePreviewSubdomain(req.headers.host, config.previewDomain);
    if (parsed && !parsed.legacy && parsed.machineId !== config.machineId) {
      res.writeHead(421, { 'content-type': 'text/plain' });
      res.end('Misdirected request: this machine is not the routing target.\n');
      return true;
    }
  }

  // In path mode, strip the /preview-proxy/{port} prefix to get the actual path
  if (config.mode === 'path') {
    const parsed = parsePathBasedPreview(effectivePath);
    if (!parsed) return false;
    effectivePath = parsed.path;
  }

  // Split path from query string for matching
  const qIdx = effectivePath.indexOf('?');
  const pathname = qIdx === -1 ? effectivePath : effectivePath.slice(0, qIdx);

  if (pathname === '/__runhq-sw.js') {
    const body = buildSwScript(config);
    res.writeHead(200, {
      'Content-Type': 'application/javascript',
      'Cache-Control': 'no-cache',
      'Service-Worker-Allowed': '/',
    });
    res.end(body);
    return true;
  }

  if (pathname === '/__runhq-compose-sw') {
    const params = new URLSearchParams(effectivePath.slice(qIdx === -1 ? effectivePath.length : qIdx));
    const appSwUrl = params.get('url');

    const port = resolvePort(req, config);

    // Reading the port is opening it: refused to a caller the preview proxy would refuse (see SwAccess).
    if (port && !(access.mayReadPort && (await access.mayReadPort(req, port)))) {
      res.writeHead(401, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', 'X-RunHQ-Proxy': 'auth-failed' });
      res.end('Unauthorized\n');
      return true;
    }

    let appSwCode = '';
    if (appSwUrl && port && appSwUrl.startsWith('/')) {
      try {
        // The same address the preview proxy forwards to, so what was judged is what is read. A redirect is never
        // followed: it would have this server fetch wherever the app points (another port, another machine), and a
        // browser refuses a redirected service-worker script anyway.
        const fetchUrl = `http://127.0.0.1:${port}${appSwUrl}`;
        const resp = await fetch(fetchUrl, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
        if (resp.ok) {
          appSwCode = await resp.text();
        }
      } catch {
        // Fetch failed or timed out — serve just our interception code
      }
    }

    const body = buildComposedSw({ ...config, appSwCode });
    res.writeHead(200, {
      'Content-Type': 'application/javascript',
      'Cache-Control': 'no-cache',
      'Service-Worker-Allowed': '/',
    });
    res.end(body);
    return true;
  }

  return false;
}
