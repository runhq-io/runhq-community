/**
 * Keeps the connections of people WITHOUT workspace access open only while their port is public.
 *
 * The preview proxy (http/preview-proxy.ts) lets an anonymous visitor reach a port that a project made public
 * (services/PreviewProjectResolver.ts `isPortPublic`). That is decided when the request or WebSocket arrives, but a
 * WebSocket or a streamed response can stay open for hours: switching Public off, a job's preview taking the port,
 * or another project claiming it must end those connections too, not only refuse the next one.
 *
 * Every input of the decision can change (a project's tabs, the preview slot's occupant, a job's port), so open
 * connections are re-judged on a short interval for as long as any exist, and at once on `recheckAll` (the server
 * calls it when a project changes). Only connections that were let in BECAUSE the port is public are watched: a
 * member's session or a staff token stands on its own.
 */
export interface PublicPortAccessDeps {
  /** The live decision (PreviewProjectResolver.isPortPublicWithService). */
  isPublic(port: number): boolean;
  /** How often open connections are re-judged (ms; default 1000). */
  recheckEveryMs?: number;
}

interface Watcher {
  port: number;
  close: () => void;
}

export class PublicPortAccess {
  private readonly watchers = new Set<Watcher>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: PublicPortAccessDeps) {}

  /** How many connections are being kept judged. */
  get size(): number {
    return this.watchers.size;
  }

  /** Keep a public visitor's connection to `port` judged: `close` runs once the port stops being public. Returns the unwatch. */
  watch(port: number, close: () => void): () => void {
    const w: Watcher = { port, close };
    this.watchers.add(w);
    if (!this.timer) {
      this.timer = setInterval(() => this.recheckAll(), this.deps.recheckEveryMs ?? 1_000);
      this.timer.unref?.();
    }
    return () => this.unwatch(w);
  }

  /** Re-judge every open connection; close those whose port is no longer public. Returns how many were closed. */
  recheckAll(): number {
    let closed = 0;
    const verdicts = new Map<number, boolean>();
    for (const w of [...this.watchers]) {
      let isPublic = verdicts.get(w.port);
      if (isPublic === undefined) {
        try {
          isPublic = this.deps.isPublic(w.port);
        } catch {
          isPublic = false; // the decision could not be had: fail closed
        }
        verdicts.set(w.port, isPublic);
      }
      if (isPublic) continue;
      this.unwatch(w);
      closed++;
      try {
        w.close();
      } catch {
        // Already closed.
      }
    }
    return closed;
  }

  private unwatch(w: Watcher): void {
    this.watchers.delete(w);
    if (this.watchers.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
