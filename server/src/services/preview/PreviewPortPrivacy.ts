/**
 * Which job a preview port is, for the preview proxy (http/preview-proxy.ts): a private browser job's ports
 * (services/privacy/JobPrivacy.ts) are its member's alone. Reaching one is watching and driving what the job runs, so
 * only its member's own session passes — not a teammate's, the owner's, a staff token's, nor an anonymous visitor on a
 * port marked public.
 *
 * A port is mapped to the jobs it may belong to by every source there is, and any private one decides:
 *  - the port the job was allocated (`jobs.preview_port`) and the PR-preview slot it occupies;
 *  - who LISTENS on it: `/proc/net/tcp{,6}` names the uid of every listening socket, and with Isolate jobs on each job
 *    runs as its own uid (`os_accounts`), so a dev server a private job started on any port is the job's.
 *
 * Fail closed: the listeners are read afresh for every decision (a cached reading would let a teammate through for
 * as long as it is reused after a private job started listening); a reading that cannot be had, or a listener whose
 * uid is a principal's range but no known account, refuses the port while any job is private. A connection that
 * outlives its decision (a WebSocket, a streamed response) is re-judged for its lifetime (`watch`) and closed when
 * access is lost. Another uid relaying a private port over loopback is stopped below this, by the isolation policy's
 * loopback guard (services/principals/LoopbackGuard.ts).
 */
import * as fs from 'node:fs';

export interface PreviewPortPrivacyDeps {
  privacy: {
    hasPrivateJobs(): boolean;
    privateJobIds(): string[];
    canAct(userId: string | null | undefined, jobId: string): boolean;
  };
  /** A job's allocated preview port. */
  previewPortOf(jobId: string): number | null | undefined;
  /** The job occupying a PR-preview slot on this port. */
  slotJobOfPort?(port: number): string | null;
  /** The job an OS uid runs for (PrincipalAccounts.byUid), when it is a job's. */
  jobOfUid?(uid: number): string | null;
  /** Whether a uid is an account this server allocated (any principal). */
  knownUid?(uid: number): boolean;
  /** The text of `/proc/net/tcp` and `/proc/net/tcp6` (a test seam). Throws when they cannot be read. */
  readProcNet?(): string[];
  /** How often open connections are re-judged (ms; default 1000). */
  recheckEveryMs?: number;
}

const TCP_LISTEN = '0A';
/** The lowest uid of the principal ranges (PrincipalAccounts: members, jobs, tools). */
const PRINCIPAL_UID_FLOOR = 100_000;

/** A port whose listeners could not be told: refused while any job is private. */
class UnknownListener extends Error {}

/** The uids listening on each local port, from `/proc/net/tcp{,6}` text. */
export function listenerUids(tables: string[]): Map<number, Set<number>> {
  const out = new Map<number, Set<number>>();
  for (const table of tables) {
    for (const line of table.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 8 || cols[3] !== TCP_LISTEN) continue;
      const port = parseInt(cols[1].split(':').pop() ?? '', 16);
      const uid = Number(cols[7]);
      if (!Number.isFinite(port) || !Number.isInteger(uid)) continue;
      let uids = out.get(port);
      if (!uids) out.set(port, (uids = new Set()));
      uids.add(uid);
    }
  }
  return out;
}

function readLiveProcNet(): string[] {
  // IPv4 must be readable (it always exists on Linux); IPv6 may be absent (no IPv6 stack: nothing listens there).
  const tables = [fs.readFileSync('/proc/net/tcp', 'utf8')];
  try {
    tables.push(fs.readFileSync('/proc/net/tcp6', 'utf8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  return tables;
}

interface Watcher {
  port: number;
  userId: string | null;
  close: () => void;
}

export class PreviewPortPrivacy {
  private readonly watchers = new Set<Watcher>();
  /** The reading a recheck pass shares (null outside one: every decision reads afresh). */
  private pass: Map<number, Set<number>> | 'unreadable' | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: PreviewPortPrivacyDeps) {}

  /** The jobs a port may be (allocated, slot, listener uid). Throws UnknownListener when its listeners cannot be told. */
  jobsOfPort(port: number): Set<string> {
    const jobs = new Set<string>();
    for (const jobId of this.deps.privacy.privateJobIds()) {
      if (this.deps.previewPortOf(jobId) === port) jobs.add(jobId);
    }
    const slotJob = this.deps.slotJobOfPort?.(port);
    if (slotJob) jobs.add(slotJob);
    if (this.deps.jobOfUid) {
      for (const uid of this.listenersOf(port)) {
        const jobId = this.deps.jobOfUid(uid);
        if (jobId) jobs.add(jobId);
        // A principal-range uid no account here is: whose it is cannot be told.
        else if (uid >= PRINCIPAL_UID_FLOOR && this.deps.knownUid && !this.deps.knownUid(uid)) throw new UnknownListener();
      }
    }
    return jobs;
  }

  /** May `userId` (null: no member — a staff token, a public visitor) reach `port`? */
  mayReach(port: number, userId: string | null | undefined): boolean {
    if (!this.deps.privacy.hasPrivateJobs()) return true;
    let jobs: Set<string>;
    try {
      jobs = this.jobsOfPort(port);
    } catch {
      return false; // the listeners could not be read or told apart: fail closed
    }
    for (const jobId of jobs) {
      if (!this.deps.privacy.canAct(userId ?? null, jobId)) return false;
    }
    return true;
  }

  /**
   * Keep a connection to `port` judged for its lifetime: `close` runs the first time `userId` may no longer reach it
   * (re-judged every `recheckEveryMs` and on `recheckAll`, which the server calls when a job's privacy changes).
   * Returns the unwatch.
   */
  watch(port: number, userId: string | null, close: () => void): () => void {
    const w: Watcher = { port, userId, close };
    this.watchers.add(w);
    if (!this.timer) {
      this.timer = setInterval(() => this.recheckAll(), this.deps.recheckEveryMs ?? 1_000);
      this.timer.unref?.();
    }
    return () => this.unwatch(w);
  }

  /** Re-judge every open connection; close those that lost access. Returns how many were closed. */
  recheckAll(): number {
    if (this.watchers.size === 0) return 0;
    let closed = 0;
    // One reading for the whole pass (taken now), however many connections are open.
    try {
      const tables = (this.deps.readProcNet ?? readLiveProcNet)();
      this.pass = tables.length ? listenerUids(tables) : 'unreadable';
    } catch {
      this.pass = 'unreadable';
    }
    try {
      for (const w of [...this.watchers]) {
        if (this.mayReach(w.port, w.userId)) continue;
        this.unwatch(w);
        closed++;
        try {
          w.close();
        } catch {
          // Already closed.
        }
      }
    } finally {
      this.pass = null;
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

  /** The uids listening on `port`, read now. */
  private listenersOf(port: number): Set<number> {
    if (this.pass === 'unreadable') throw new UnknownListener();
    if (this.pass) return this.pass.get(port) ?? new Set();
    let tables: string[];
    try {
      tables = (this.deps.readProcNet ?? readLiveProcNet)();
    } catch {
      throw new UnknownListener();
    }
    if (tables.length === 0) throw new UnknownListener();
    return listenerUids(tables).get(port) ?? new Set();
  }
}
