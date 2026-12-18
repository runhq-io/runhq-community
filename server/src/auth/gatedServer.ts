/**
 * The HTTP server every edition listens with: its ingress gate and request
 * guard judge EVERY HTTP request and EVERY WebSocket upgrade before any
 * handler sees it.
 *
 * It sits in the HTTP server itself (`NetworkGatedServer` intercepts the
 * `request` and `upgrade` events), not in a middleware or a listener, so
 * there is no ordering to get wrong: the Hono app, the preview proxy, the
 * service worker routes, `/ws`, dictation and every upgrade listener added in
 * the future are all behind it.
 *
 * The gate is the edition's (`ServerEdition.createNetworkAccess`): the cloud's
 * IP allowlist (ee/auth/networkGate.ts), or `OpenIngressGate` where no address
 * is restricted. Either way it resolves each request's client origin first,
 * which auth, whoami and sockets read later (./clientIp.ts).
 */
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import type { IpNotAllowedBody } from '@runhq/server-protocol';
import type { ClientIpResolver, ClientOrigin } from './clientIp.js';
import { CORS_ALLOW_HEADERS, CORS_ALLOW_METHODS, CORS_ALLOW_ORIGIN } from '../http/cors.js';

export type GateVerdict = { admit: true } | { admit: false; refusal: IpNotAllowedBody };

/** What the server asks of the gate in front of it. */
export interface IngressGate {
  /** Decide one request; synchronous whenever it can be, so the common path adds no tick. */
  check(req: http.IncomingMessage): GateVerdict | Promise<GateVerdict>;
  /** The origin the gate resolved for `req`. */
  originOf(req: http.IncomingMessage): ClientOrigin;
  /** Answer a refused HTTP request. */
  refuseHttp(req: http.IncomingMessage, res: http.ServerResponse, refusal: IpNotAllowedBody): void;
}

const ADMIT: GateVerdict = { admit: true };

/** A gate that restricts no address: it only resolves (and records) each request's origin. */
export class OpenIngressGate implements IngressGate {
  constructor(private readonly resolver: ClientIpResolver) {}

  check(req: http.IncomingMessage): GateVerdict {
    this.resolver.resolve(req);
    return ADMIT;
  }

  originOf(req: http.IncomingMessage): ClientOrigin {
    return this.resolver.resolve(req);
  }

  refuseHttp(req: http.IncomingMessage, res: http.ServerResponse, refusal: IpNotAllowedBody): void {
    respondNetworkRefusal(req, res, refusal, { preview: false });
  }
}

/**
 * Answer a request refused by the network policy. A browser navigation to a
 * preview gets a page saying so (the person is looking at a tab, not parsing
 * JSON); everything else gets the 403 `IpNotAllowedBody` every RunHQ surface
 * uses. Readable cross-origin, so the web client can show its blocked screen.
 */
export function respondNetworkRefusal(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  refusal: IpNotAllowedBody,
  opts: { preview: boolean },
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.setHeader('Access-Control-Allow-Origin', CORS_ALLOW_ORIGIN);
  res.setHeader('Cache-Control', 'no-store');
  // A preflight carries no credentials and is answered with nothing; failing
  // it would hide the 403 below from the client behind a CORS error. Never on
  // a preview host, where OPTIONS belongs to the tenant app — except
  // `/__preview/*`, which the workspace itself answers.
  if (req.method === 'OPTIONS' && req.headers['access-control-request-method']
    && (!opts.preview || (req.url ?? '').startsWith('/__preview/'))) {
    res.writeHead(204, {
      'Access-Control-Allow-Methods': CORS_ALLOW_METHODS.join(','),
      'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS.join(','),
      'Content-Length': '0',
    });
    res.end();
    return;
  }
  if (opts.preview && isBrowserNavigation(req)) {
    const html = renderBlockedPage(refusal);
    res.writeHead(403, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Length': Buffer.byteLength(html),
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
    });
    res.end(req.method === 'HEAD' ? undefined : html);
    return;
  }
  const json = JSON.stringify(refusal);
  res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json) });
  res.end(req.method === 'HEAD' ? undefined : json);
}

/** Refuse a WebSocket upgrade before the handshake: 403 + the refusal body. */
export function refuseUpgrade(socket: Duplex, refusal: IpNotAllowedBody): void {
  if (socket.destroyed) return;
  const json = JSON.stringify(refusal);
  socket.end(
    'HTTP/1.1 403 Forbidden\r\n'
    + 'Content-Type: application/json\r\n'
    + `Content-Length: ${Buffer.byteLength(json)}\r\n`
    + `Access-Control-Allow-Origin: ${CORS_ALLOW_ORIGIN}\r\n`
    + 'Connection: close\r\n\r\n'
    + json,
  );
}

type ServerConstructor = new (...args: any[]) => http.Server;
type LocalOnlyGuard = (req: http.IncomingMessage) => string | null;

/**
 * The network gate built into a Node server class (http, or https for a
 * server that terminates TLS itself). `request` and `upgrade` are the only two
 * ways Node hands a client to application code, and both are dispatched here —
 * refused ones never reach a listener.
 */
function withNetworkGate<TBase extends ServerConstructor>(Base: TBase) {
  return class Gated extends Base {
    /** Set by the concrete class's constructor, right after `super`. */
    gate!: IngressGate;
    /**
     * Under `AUTH_MODE=none`, `unauthenticatedLocalRefusal`
     * (auth/localOnlyGuard.ts); otherwise the edition's request guard, if any
     * (Community: edition/community/accounts/requestGuard.ts). Judged before
     * the network policy, on every request and upgrade alike.
     */
    localOnly?: LocalOnlyGuard;

    /** The local-only refusal for `req`, logged; null to go on. */
    localOnlyRefusal(req: http.IncomingMessage): string | null {
      const reason = this.localOnly?.(req) ?? null;
      if (reason) {
        console.warn(`[localOnly] refused ${req.method} ${pathnameOf(req.url) ?? '?'} (host ${JSON.stringify(req.headers.host ?? null)}, origin ${JSON.stringify(req.headers.origin ?? null)}, sec-fetch-site ${JSON.stringify(req.headers['sec-fetch-site'] ?? null)})`);
      }
      return reason;
    }

    // `emit` is the one choke point Node's HTTP machinery calls for both events.
    override emit(event: string | symbol, ...args: any[]): boolean {
      if (event === 'request') {
        const [req, res] = args as [http.IncomingMessage, http.ServerResponse];
        const local = this.localOnlyRefusal(req);
        if (local) {
          // No CORS header: the page that sent it must not even read the refusal.
          const json = JSON.stringify({ success: false, error: local });
          res.writeHead(403, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(json), 'Cache-Control': 'no-store' });
          res.end(req.method === 'HEAD' ? undefined : json);
          return true;
        }
        return this.dispatch(req, () => super.emit('request', req, res), (refusal) => this.gate.refuseHttp(req, res, refusal), () => {
          if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Internal server error' }));
        });
      }
      if (event === 'upgrade') {
        const [req, socket, head] = args as [http.IncomingMessage, Duplex, Buffer];
        if (this.localOnlyRefusal(req)) {
          socket.on('error', () => socket.destroy());
          socket.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
          return true;
        }
        // Node stops watching an upgraded socket's errors once it emits; until a
        // listener takes it over, a client reset must not become an uncaught error.
        const onError = () => socket.destroy();
        socket.on('error', onError);
        return this.dispatch(
          req,
          () => {
            socket.off('error', onError);
            if (socket.destroyed) return true;
            return super.emit('upgrade', req, socket, head);
          },
          (refusal) => {
            socket.off('error', onError);
            refuseUpgrade(socket, refusal);
          },
          () => {
            socket.off('error', onError);
            socket.destroy();
          },
        );
      }
      return super.emit(event as string, ...args);
    }

    dispatch(
      req: http.IncomingMessage,
      admit: () => boolean,
      refuse: (refusal: IpNotAllowedBody) => void,
      fail: () => void,
    ): boolean {
      let verdict: GateVerdict | Promise<GateVerdict>;
      try {
        verdict = this.gate.check(req);
      } catch (err) {
        console.error('[IngressGate] check failed — refusing:', err);
        fail();
        return true;
      }
      if (!(verdict instanceof Promise)) {
        if (verdict.admit) return admit();
        refuse(verdict.refusal);
        return true;
      }
      verdict.then(
        (v) => (v.admit ? admit() : refuse(v.refusal)),
        (err) => {
          console.error('[IngressGate] check failed — refusing:', err);
          fail();
        },
      );
      return true;
    }
  };
}

/** The HTTP server with the network gate built in. */
export class NetworkGatedServer extends withNetworkGate(http.Server) {
  constructor(gate: IngressGate, requestListener: http.RequestListener, localOnly?: LocalOnlyGuard) {
    super(requestListener);
    this.gate = gate;
    this.localOnly = localOnly;
  }
}

/** The same server terminating TLS itself (Community's `TLS_CERT_FILE` + `TLS_KEY_FILE`). */
export class NetworkGatedTlsServer extends withNetworkGate(https.Server as unknown as ServerConstructor) {
  constructor(gate: IngressGate, tlsOptions: https.ServerOptions, requestListener: http.RequestListener, localOnly?: LocalOnlyGuard) {
    super(tlsOptions, requestListener);
    this.gate = gate;
    this.localOnly = localOnly;
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

export function pathnameOf(url: string | undefined): string | null {
  try {
    return new URL(url || '/', 'http://gate.invalid').pathname;
  } catch {
    return null;
  }
}

/** A top-level or framed page load, as opposed to a fetch/XHR/asset. */
export function isBrowserNavigation(req: http.IncomingMessage): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const mode = req.headers['sec-fetch-mode'];
  if (typeof mode === 'string') return mode === 'navigate';
  const dest = req.headers['sec-fetch-dest'];
  if (typeof dest === 'string') return dest === 'document' || dest === 'iframe' || dest === 'frame';
  const accept = req.headers.accept;
  return typeof accept === 'string' && accept.includes('text/html');
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

/** The page a blocked browser sees on a preview: the address to give an admin, copyable. */
export function renderBlockedPage(refusal: IpNotAllowedBody): string {
  const ip = refusal.ip ? escapeHtml(refusal.ip) : null;
  const names = refusal.workspaces.map((w) => w.name).filter(Boolean);
  const whose = names.length ? ` by ${escapeHtml(names.join(', '))}` : '';
  const address = ip
    ? `<p>Your IP address</p>
<div class="ip"><code id="ip">${ip}</code><button type="button" id="copy">Copy</button></div>
<p class="hint">Ask a workspace admin to add it to the allowlist.</p>`
    : `<p class="hint">RunHQ could not determine your IP address.</p>`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Your IP address is blocked</title>
<style>
  :root { color-scheme: light dark; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; }
  main { max-width: 26rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.25rem; margin: 0 0 .5rem; }
  p { margin: .5rem 0; opacity: .8; }
  .ip { display: inline-flex; gap: .5rem; align-items: center; margin: .25rem 0 .75rem; }
  code { font-size: 1.1rem; padding: .35rem .6rem; border-radius: .4rem; background: rgba(127,127,127,.15); user-select: all; }
  button { font: inherit; padding: .35rem .7rem; border-radius: .4rem; border: 1px solid rgba(127,127,127,.4); background: transparent; cursor: pointer; }
  .hint { font-size: .9rem; }
</style>
</head>
<body>
<main>
<h1>Your IP address is blocked</h1>
<p>This workspace is restricted to approved networks${whose}.</p>
${address}
</main>
${ip ? `<script>
document.getElementById('copy').addEventListener('click', function () {
  var b = this;
  navigator.clipboard.writeText(document.getElementById('ip').textContent).then(function () {
    b.textContent = 'Copied';
    setTimeout(function () { b.textContent = 'Copy'; }, 1500);
  });
});
</script>` : ''}
</body>
</html>`;
}
