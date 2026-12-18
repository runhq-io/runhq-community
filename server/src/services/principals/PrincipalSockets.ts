/**
 * The server's API on a Unix socket per principal.
 *
 * `/run/runhq/<kind>/<key>/api.sock` lives in a directory only that principal's uid (and root) may enter, so the
 * kernel tells the server who is calling: a request that arrived on a principal's socket IS that principal's,
 * whatever headers it carries. The browser-cli routes are served only this way; a browser token that leaks
 * anywhere is useless outside the job's own uid.
 *
 * Node does not expose SO_PEERCRED; the directory mode is the credential, and it needs no native code. Each
 * principal gets its own `http.Server` on the same request handler as the TCP listener; the handler reads the
 * principal off the Node request ({@link socketPrincipalOf}), and Hono reads it from `c.env.incoming`.
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import { mkdirWithMode } from './dataDirModes.js';
import type { Principal } from './Principal.js';
import { principalKey, samePrincipal } from './Principal.js';

/** Where the principal of a socket request is kept on the Node request. */
const PRINCIPAL_SYMBOL = Symbol.for('runhq.socketPrincipal');

export type RequestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>;

export function socketPrincipalOf(req: http.IncomingMessage | undefined | null): Principal | null {
  if (!req) return null;
  const p = (req as unknown as Record<symbol, unknown>)[PRINCIPAL_SYMBOL];
  return (p as Principal | undefined) ?? null;
}

/** Mark a Node request as having arrived on `principal`'s socket (the listener does this; tests may too). */
export function tagSocketPrincipal(req: http.IncomingMessage, principal: Principal): void {
  (req as unknown as Record<symbol, unknown>)[PRINCIPAL_SYMBOL] = principal;
}
const tag = tagSocketPrincipal;

/** The directory and socket path of a principal under `root` (default `/run/runhq`). */
export function socketDirFor(root: string, p: Principal): string {
  return p.kind === 'service' ? path.join(root, 'service') : path.join(root, `${p.kind}s`, p.id);
}

export function socketPathFor(root: string, p: Principal): string {
  return path.join(socketDirFor(root, p), 'api.sock');
}

export interface PrincipalSocketsDeps {
  root: string;
  handler: RequestHandler;
  /** Make the socket dir the principal's alone (0700, its uid) and every socket in it its own. Called before and after listen. */
  own(dir: string, p: Principal): void;
}

export class PrincipalSockets {
  private readonly servers = new Map<string, { principal: Principal; server: http.Server; path: string }>();

  constructor(private readonly deps: PrincipalSocketsDeps) {}

  /** The principal's socket, listening; idempotent. Resolves to its path. */
  async ensure(p: Principal): Promise<string> {
    const key = principalKey(p);
    const existing = this.servers.get(key);
    if (existing) return existing.path;
    const dir = socketDirFor(this.deps.root, p);
    const sock = socketPathFor(this.deps.root, p);
    // Parents traversable, the principal's own dir closed: a 0700 `jobs/` would shut every job out of its socket.
    mkdirWithMode(path.dirname(dir), 0o755);
    // The dir is the principal's BEFORE root binds into it: root never adopts a directory that already exists (a
    // root-era job could have planted one), so it is made fresh and handed over here (ensureOwnedDir). bind(2) never
    // follows a link at the socket's name, and the unlink before it removes a link itself.
    this.deps.own(dir, p);
    fs.rmSync(sock, { force: true });
    const server = http.createServer((req, res) => {
      tag(req, p);
      void this.deps.handler(req, res);
    });
    server.keepAliveTimeout = 65_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(sock, () => {
        server.off('error', reject);
        resolve();
      });
    });
    // The socket file itself is reachable only through its dir; make it the principal's as well.
    this.deps.own(dir, p);
    this.servers.set(key, { principal: p, server, path: sock });
    return sock;
  }

  pathOf(p: Principal): string | null {
    return this.servers.get(principalKey(p))?.path ?? null;
  }

  async close(p: Principal): Promise<void> {
    const key = principalKey(p);
    const entry = this.servers.get(key);
    if (!entry) return;
    this.servers.delete(key);
    await new Promise<void>((resolve) => entry.server.close(() => resolve()));
    fs.rmSync(entry.path, { force: true });
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.servers.values()].map((e) => this.close(e.principal)));
  }

  /** Whether a request arrived on this principal's own socket. */
  static isOwn(req: http.IncomingMessage | undefined | null, p: Principal): boolean {
    const got = socketPrincipalOf(req);
    return !!got && samePrincipal(got, p);
  }
}
