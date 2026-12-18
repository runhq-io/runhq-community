/**
 * Preview Manager
 *
 * Manages preview port allocation for sessions. Each session can serve
 * a preview (e.g., a dev server) from its git worktree. This service
 * handles port assignment and URL generation — it does not start or
 * stop the actual dev servers (agents do that).
 */

import * as net from 'net';

export interface PreviewInfo {
  sessionId: string;
  port: number;
  url: string;
  status: 'starting' | 'running' | 'stopped';
}

interface PreviewEntry {
  port: number;
  /**
   * Number of consecutive ports reserved starting at `port` (inclusive). 1 for
   * a plain single-port allocation; >1 for a contiguous block (e.g. a PR preview
   * running a frontend on $PORT and a backend on $((PORT+1))). The whole block
   * is treated as in-use for collision checks and freed together on release.
   */
  size: number;
  status: 'starting' | 'running' | 'stopped';
}

const DEFAULT_PORT_MIN = 3100;
const DEFAULT_PORT_MAX = 3199;

export class PreviewManager {
  private allocatedPorts: Map<string, PreviewEntry> = new Map();
  /**
   * Serializes allocations. The check-probe-record sequence awaits an external
   * bind-probe, and two interleaved allocations could otherwise claim
   * overlapping windows, double-allocate a session that asked twice, or
   * falsely report exhaustion while another caller's doomed window was still
   * mid-probe. Running them one at a time removes every such interleaving.
   */
  private allocationQueue: Promise<void> = Promise.resolve();
  private portRange: { min: number; max: number };
  private baseUrl: string;

  /**
   * `baseUrl` sets the preview host outright; otherwise it is derived from
   * `publicUrl` — the server's own configured PUBLIC_URL, handed in by whoever
   * composes the server (never read from the process-global config, which a
   * server started with an explicit config does not use).
   */
  constructor(options?: { portMin?: number; portMax?: number; baseUrl?: string; publicUrl?: string | null }) {
    this.portRange = {
      min: options?.portMin ?? DEFAULT_PORT_MIN,
      max: options?.portMax ?? DEFAULT_PORT_MAX,
    };
    this.baseUrl = options?.baseUrl ?? previewBaseUrlFor(options?.publicUrl ?? null);

    console.log(
      `[PreviewManager] Initialized with port range ${this.portRange.min}-${this.portRange.max}, base URL: ${this.baseUrl}`
    );
  }

  /**
   * Allocate a single preview port for a session.
   * If the session already has an allocation, returns its base port.
   * Throws if no ports are available in the range.
   */
  async allocatePort(sessionId: string): Promise<number> {
    return this.allocatePortBlock(sessionId, 1);
  }

  /**
   * Allocate a contiguous block of `size` ports for a session and return the
   * base port. The base is what consumers export as `$PORT`; the remaining
   * `size - 1` ports (`$((PORT+1))`, …) are reserved alongside it so a multi-
   * process preview (e.g. frontend on $PORT + backend on $((PORT+1))) can bind
   * them without racing another allocation. The whole block is freed together
   * by {@link releasePort}.
   *
   * If the session already has an allocation, returns its existing base port
   * (the requested size is ignored — re-allocation is idempotent).
   * Throws if no window of `size` consecutive free ports exists in the range.
   */
  async allocatePortBlock(sessionId: string, size: number): Promise<number> {
    // Answer already-allocated sessions from current state, before queueing:
    // a queued duplicate would run after any releasePort issued while it
    // waited and silently recreate the released allocation.
    const existing = this.allocatedPorts.get(sessionId);
    if (existing) {
      console.log(`[PreviewManager] Session ${sessionId} already has port ${existing.port}`);
      return existing.port;
    }

    const run = this.allocationQueue.then(() => this.allocatePortBlockExclusive(sessionId, size));
    this.allocationQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Reserve one SPECIFIC contiguous block, or fail.
   *
   * Unlike {@link allocatePortBlock}, this never slides to another window. In
   * slot mode the base port is the preview's stable public URL, so a taken port
   * is a condition the user must be told about — most often a hand-started dev
   * server sitting on it — not something to route around silently.
   *
   * Shares {@link allocationQueue} with the scanning allocator so a pinned
   * reservation and a scan can never interleave and double-book a port.
   */
  async reservePortBlock(
    sessionId: string,
    base: number,
    size: number,
    opts?: { waitForFreeMs?: number; isStale?: () => boolean },
  ): Promise<number> {
    const existing = this.allocatedPorts.get(sessionId);
    if (existing) {
      console.log(`[PreviewManager] Session ${sessionId} already has port ${existing.port}`);
      return existing.port;
    }

    // Handoff grace. Closing a PTY only SIGHUPs it; the reaper escalates to
    // SIGTERM/SIGKILL over ~2s, so the OUTGOING dev server still holds the
    // pinned port for a moment after the slot hands it over. Without this wait
    // every takeover and every restore would fail with "port in use" — the
    // handover is the normal path, not an error.
    //
    // Deliberately OUTSIDE the allocation queue: a 10s wait inside the critical
    // section would stall unrelated allocations (e.g. the other projects being
    // restored at boot). The queued check below stays authoritative — this only
    // avoids entering it while we already know the answer is "not yet".
    const waitMs = opts?.waitForFreeMs ?? 0;
    if (waitMs > 0) await this.waitForBlockFree(base, Math.max(1, Math.floor(size)), waitMs);

    const run = this.allocationQueue.then(() =>
      this.reservePortBlockExclusive(sessionId, base, size, opts?.isStale));
    this.allocationQueue = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  /**
   * Poll until every port in `[base, base+size)` is unbound, or `timeoutMs`
   * elapses. Returns either way — the caller's authoritative check reports the
   * conflict, so a timeout here just means "we waited long enough".
   */
  private async waitForBlockFree(base: number, size: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let busy: number | null = null;
      for (let p = base; p < base + size; p++) {
        if (await this.isPortInUse(p)) { busy = p; break; }
      }
      if (busy === null) return;
      if (Date.now() >= deadline) {
        console.warn(`[PreviewManager] Port ${busy} still bound after ${timeoutMs}ms — giving up the handoff wait`);
        return;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  }

  /** Pinned-reservation critical section. See {@link allocationQueue}. */
  private async reservePortBlockExclusive(
    sessionId: string,
    base: number,
    size: number,
    isStale?: () => boolean,
  ): Promise<number> {
    const blockSize = Math.max(1, Math.floor(size));
    const existing = this.allocatedPorts.get(sessionId);
    if (existing) return existing.port;

    // Staleness is checked HERE, inside the critical section, not just by the
    // caller after we resolve. A superseded generation that reserves first would
    // otherwise hold the pinned block long enough for the CURRENT generation —
    // queued behind it — to be rejected with "already reserved", and the
    // current one is the one the user is waiting on.
    if (isStale?.()) {
      throw new Error(`[PreviewManager] Reservation for ${sessionId} was superseded before it ran`);
    }

    for (const [otherId, entry] of this.allocatedPorts) {
      if (base < entry.port + entry.size && entry.port < base + blockSize) {
        throw new Error(
          `[PreviewManager] Port ${Math.max(base, entry.port)} is already reserved by session ${otherId}`
        );
      }
    }

    for (let p = base; p < base + blockSize; p++) {
      if (await this.isPortInUse(p)) {
        throw new Error(
          `[PreviewManager] Port ${p} is in use by another process — stop whatever is bound to it, or change the project's preview base port`
        );
      }
    }

    this.allocatedPorts.set(sessionId, { port: base, size: blockSize, status: 'starting' });
    console.log(
      `[PreviewManager] Reserved pinned ${blockSize === 1 ? `port ${base}` : `block ${base}-${base + blockSize - 1}`} for session ${sessionId}`
    );
    return base;
  }

  /**
   * The allocation critical section. Only ever runs with no other allocation
   * in flight (see {@link allocationQueue}), so nothing else can mutate the
   * reservation state between the free-checks and the record below — the
   * existing-session check also sees any allocation a concurrent duplicate
   * call just completed, keeping re-allocation idempotent under concurrency.
   */
  private async allocatePortBlockExclusive(sessionId: string, size: number): Promise<number> {
    const blockSize = Math.max(1, Math.floor(size));
    const existing = this.allocatedPorts.get(sessionId);
    if (existing) {
      console.log(`[PreviewManager] Session ${sessionId} already has port ${existing.port}`);
      return existing.port;
    }

    for (let base = this.portRange.min; base <= this.portRange.max - blockSize + 1; base++) {
      // Reject the window if any port in it is already reserved internally.
      if (!this.isWindowInternallyFree(base, blockSize)) continue;

      // Then confirm none of them are externally bound by another process.
      let externallyClear = true;
      for (let p = base; p < base + blockSize; p++) {
        if (await this.isPortInUse(p)) {
          console.log(`[PreviewManager] Port ${p} is externally in use, skipping window at ${base}`);
          externallyClear = false;
          break;
        }
      }
      if (!externallyClear) continue;

      this.allocatedPorts.set(sessionId, { port: base, size: blockSize, status: 'starting' });
      console.log(
        `[PreviewManager] Allocated ${blockSize === 1 ? `port ${base}` : `port block ${base}-${base + blockSize - 1}`} for session ${sessionId}`
      );
      return base;
    }

    throw new Error(
      `[PreviewManager] No ${blockSize === 1 ? 'available port' : `available block of ${blockSize} ports`} in range ${this.portRange.min}-${this.portRange.max}`
    );
  }

  /**
   * Release a port back to the pool.
   */
  releasePort(sessionId: string): void {
    const entry = this.allocatedPorts.get(sessionId);
    if (entry) {
      console.log(`[PreviewManager] Released port ${entry.port} from session ${sessionId}`);
      this.allocatedPorts.delete(sessionId);
    }
  }

  /**
   * Update the status of a session's preview.
   */
  setStatus(sessionId: string, status: PreviewInfo['status']): void {
    const entry = this.allocatedPorts.get(sessionId);
    if (entry) {
      entry.status = status;
    }
  }

  /**
   * Get the preview URL for a session, or null if no port is allocated.
   */
  getPreviewUrl(sessionId: string): string | null {
    const entry = this.allocatedPorts.get(sessionId);
    if (!entry) return null;
    return `${this.baseUrl}:${entry.port}`;
  }

  /**
   * Get the allocated port for a session, or null if none.
   */
  getPort(sessionId: string): number | null {
    return this.allocatedPorts.get(sessionId)?.port ?? null;
  }

  /**
   * List all active preview allocations.
   */
  listPreviews(): PreviewInfo[] {
    const previews: PreviewInfo[] = [];
    for (const [sessionId, entry] of this.allocatedPorts) {
      previews.push({
        sessionId,
        port: entry.port,
        url: `${this.baseUrl}:${entry.port}`,
        status: entry.status,
      });
    }
    return previews;
  }

  /**
   * True when no port in [base, base+size) overlaps an existing allocation.
   */
  private isWindowInternallyFree(base: number, size: number): boolean {
    for (const entry of this.allocatedPorts.values()) {
      if (base < entry.port + entry.size && entry.port < base + size) return false;
    }
    return true;
  }

  /**
   * Check if a port is currently bound by another process.
   */
  private isPortInUse(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const server = net.createServer();
      server.once('error', () => resolve(true));
      server.once('listening', () => {
        server.close(() => resolve(false));
      });
      server.listen(port, '0.0.0.0');
    });
  }
}

/**
 * The host previews are reached on: the server's public URL (PUBLIC_URL)
 * without its port or path, else localhost.
 */
export function previewBaseUrlFor(publicUrl: string | null): string {
  if (publicUrl) {
    try {
      const u = new URL(publicUrl);
      return `${u.protocol}//${u.hostname}`;
    } catch {
      console.warn(`[PreviewManager] PUBLIC_URL is not a URL (${publicUrl}); previews use localhost`);
    }
  }
  return 'http://localhost';
}
