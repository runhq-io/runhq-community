import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import { hostMatches } from '../sandbox/egressAllowlist.js';

/**
 * Deny-by-default HTTPS egress proxy (CONNECT only).
 *
 * Two ways to use it:
 *  - one static allowlist for every client (`{ allow }`) — the PR-preview
 *    sandbox, one proxy per preview on its veth address;
 *  - per-client policies (`{ authorize }`) — the agent sandbox's shared
 *    egress proxy (services/sandbox/EgressProxy.ts): each confined run
 *    presents its own credential in `Proxy-Authorization`, which selects that
 *    run's project allowlist and what to do about a host off it (ask a person
 *    — the approval gate — or refuse).
 *
 * Listens on TCP (`listen`) and/or a unix socket (`listenUnix`): a process in
 * a private network namespace can't reach the host's loopback, so the agent
 * sandbox binds the socket in and bridges a loopback port to it
 * (services/sandbox/netBridge.ts).
 */

export interface ProxyCredentials {
  user: string;
  password: string;
}

/** What one authenticated client may reach. */
export interface EgressClientPolicy {
  /** Allowlist patterns (exact host or `*.domain`). */
  allow: readonly string[];
  /**
   * Ports of the host's own loopback (127.0.0.1) this client may reach: its
   * project's model gateways on this machine. Loopback is never on `allow`;
   * these exact ports are let through, and no other.
   */
  loopbackPorts?: readonly number[];
  /**
   * A host off the allowlist: resolve true to let this connection through
   * (a person approved it), false to refuse. Absent: refuse.
   */
  onUnknownHost?: (host: string, port: number) => Promise<boolean>;
}

export interface AllowlistProxyOptions {
  /** One allowlist for every client. Ignored when `authorize` is given. */
  allow?: string[];
  /**
   * Per-client policy from the request's proxy credentials (null when none
   * were sent). Return null to refuse with 407.
   */
  authorize?: (credentials: ProxyCredentials | null) => EgressClientPolicy | null;
}

/** Parse a `Proxy-Authorization: Basic …` header. */
export function parseProxyAuthorization(header: string | string[] | undefined): ProxyCredentials | null {
  const value = Array.isArray(header) ? header[0] : header;
  const m = value?.match(/^\s*Basic\s+([A-Za-z0-9+/=]+)\s*$/i);
  if (!m) return null;
  const decoded = Buffer.from(m[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 0) return null;
  return { user: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
}

export class AllowlistProxy {
  private readonly servers: http.Server[] = [];
  private readonly allow: string[];
  private readonly authorize?: AllowlistProxyOptions['authorize'];

  constructor(opts: AllowlistProxyOptions) {
    this.allow = (opts.allow ?? []).map((h) => h.toLowerCase());
    this.authorize = opts.authorize;
  }

  isAllowed(host: string): boolean {
    return hostMatches(this.allow, host);
  }

  private policyFor(req: http.IncomingMessage): EgressClientPolicy | null {
    if (!this.authorize) return { allow: this.allow };
    return this.authorize(parseProxyAuthorization(req.headers['proxy-authorization']));
  }

  private createServer(): http.Server {
    const server = http.createServer((_req, res) => {
      // Plain-HTTP absolute-URI requests are not in scope — deny.
      res.writeHead(403);
      res.end('Blocked');
    });

    // HTTPS tunnelling via CONNECT — the only egress path.
    server.on('connect', (req, clientSocket: net.Socket, head) => {
      clientSocket.on('error', () => clientSocket.destroy());
      // Use last-colon split so IPv6 literals like [::1]:443 are handled correctly.
      const target = req.url ?? '';
      const lastColon = target.lastIndexOf(':');
      const rawHost = lastColon !== -1 ? target.slice(0, lastColon) : target;
      const portStr = lastColon !== -1 ? target.slice(lastColon + 1) : '443';
      // Normalize: strip IPv6 brackets so the same host value is used for both
      // the allowlist check and the dial — no divergence between checked and connected host.
      const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
      const port = Number.parseInt(portStr || '443', 10);

      const policy = this.policyFor(req);
      if (!policy) {
        clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="runhq-egress"\r\n\r\n');
        return;
      }
      if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
        clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }

      const dial = () => {
        // SSRF caveat: allowlisted hostnames that resolve to private/internal IPs
        // (RFC1918, link-local, loopback) will be reachable through this proxy.
        // Owners must only allowlist hostnames they control. A post-resolution
        // private-IP guard is a deliberate future hardening; network-namespace
        // isolation is the primary containment layer here.
        const upstream = net.connect(port, host, () => {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length > 0) upstream.write(head);
          upstream.pipe(clientSocket);
          clientSocket.pipe(upstream);
        });
        upstream.on('error', () => clientSocket.destroy());
        clientSocket.on('close', () => upstream.destroy());
      };
      const refuse = () => clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');

      // Deny-by-default: decide before any net.connect.
      if (hostMatches(policy.allow, host)) return dial();
      if (host === '127.0.0.1' && policy.loopbackPorts?.includes(port)) return dial();
      if (!policy.onUnknownHost) return refuse();
      policy.onUnknownHost(host, port).then(
        (ok) => (ok && !clientSocket.destroyed ? dial() : refuse()),
        () => refuse(),
      );
    });
    this.servers.push(server);
    return server;
  }

  /** Listen on TCP. Port 0 picks a free port; resolves with the bound port. */
  listen(addr: string, port: number): Promise<number> {
    const server = this.createServer();
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, addr, () => {
        server.off('error', reject);
        resolve((server.address() as net.AddressInfo).port);
      });
    });
  }

  /**
   * Listen on a unix socket at `socketPath` (a stale socket from a previous
   * run is replaced; anything else at the path is refused). The socket is
   * made 0600: only the server's uid — and the sandboxes it binds the socket
   * into — may connect.
   */
  listenUnix(socketPath: string): Promise<void> {
    try {
      const st = fs.lstatSync(socketPath);
      if (!st.isSocket()) return Promise.reject(new Error(`${socketPath} exists and is not a socket`));
      fs.unlinkSync(socketPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return Promise.reject(err);
    }
    const server = this.createServer();
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        try {
          fs.chmodSync(socketPath, 0o600);
        } catch (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  close(): Promise<void> {
    return Promise.all(
      this.servers.splice(0).map(
        (server) => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
      ),
    ).then(() => undefined);
  }
}
