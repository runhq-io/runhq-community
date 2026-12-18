import type { Database, Statement } from 'better-sqlite3';
import * as fs from 'fs';
import type { WorktreeMetricsUpdatedPayload } from '@runhq/server-protocol';
import type { ServerEventBus } from '../events/ServerEventBus.js';

/**
 * The expensive, derived columns of the Git tab's worktree list — each
 * worktree's disk size and its divergence from the base branch — served from a
 * persisted cache and computed in the background, so the LIST never waits on
 * them.
 *
 * Why this exists: the size is a `find` walk over every file in a checkout and
 * the divergence a `git rev-list --cherry-pick` per worktree. /repo/worktrees
 * used to block its response on both whenever its in-memory cache was empty —
 * which, since the cache lived in process memory, meant after every server
 * restart. On a workspace with ~70 worktrees (~330k files) that first visit
 * took 40–70+ seconds on a cold disk with the coders competing for two cores.
 *
 * The contract, shared by {@link read} and the pushed
 * {@link WorktreeMetricsUpdatedPayload}:
 *
 *  - `read()` is SYNCHRONOUS. It answers from what's known — nothing yet, a
 *    stale value, or a fresh one — and schedules whatever work would make the
 *    answer current. `sizePending` / `divergencePending` tell the caller that
 *    a push is coming for that worktree.
 *  - Size is a property of the worktree alone: stale-while-revalidate, expiring
 *    after `sizeTtlMs` and re-measured in the background with the stale number
 *    served meanwhile. Divergence is a property of (worktree, BASE BRANCH) —
 *    projects sharing a checkout need not share a base — and is an EXACT memo
 *    on (head SHA, base SHA): a pure function of the two tips, so unchanged tips
 *    never schedule work, while a moved tip serves the previous answer as
 *    stale and recomputes.
 *  - Work runs one job at a time per kind (walks are `nice -n 19` already, and
 *    fanning them out is what starved the server before), deduped per key,
 *    and every settled job is pushed as `worktree-metrics:updated` to every
 *    project that asked — each push holding that project's own reading.
 *  - Results are persisted (`worktree_metrics`, `worktree_divergence`) so a
 *    restart serves them instantly. {@link invalidate} removes a worktree's
 *    rows and guarantees, via a per-path generation, that neither a queued nor
 *    an in-flight job for the old tree can write back or answer for a tree
 *    recreated at the same path.
 */

/** The raw probes (WorktreeManager provides them): each one process per call. */
export interface WorktreeMetricsProbes {
  diskUsageBytes(worktreePath: string): Promise<number | null>;
  baseDivergence(
    worktreePath: string,
    baseBranch: string,
  ): Promise<{ aheadOfBase: number | null; mergedIntoBase: boolean | null }>;
  resolveCommit(repoPath: string, ref: string): Promise<string | null>;
}

export interface WorktreeMetricsRequest {
  /** The project whose listing asked — addressed by the resulting push. */
  projectId: string;
  worktreePath: string;
  /** The worktree's HEAD, as the caller currently sees it (memo key). */
  headSha: string;
  /**
   * The project's base branch and its tip, or null when no base resolves for
   * the repo — in which case divergence is reported null and no work is
   * scheduled.
   */
  base: { branch: string; sha: string } | null;
}

export interface WorktreeMetricsReading {
  sizeBytes: number | null;
  sizePending: boolean;
  aheadOfBase: number | null;
  mergedIntoBase: boolean | null;
  divergencePending: boolean;
}

export interface WorktreeMetricsDeps {
  sqlite: Database;
  probes: WorktreeMetricsProbes;
  eventBus?: Pick<ServerEventBus, 'emit'>;
  /** Injectable clock (ms epoch) so the size TTL is testable. */
  now?: () => number;
  /** How long a measured size is served without re-measuring. */
  sizeTtlMs?: number;
}

interface SizeEntry { bytes: number | null; measuredAt: number }
interface DivergenceEntry {
  headSha: string;
  baseSha: string;
  aheadOfBase: number | null;
  mergedIntoBase: boolean | null;
}

/**
 * Who asked, and against which base — so a push can carry each project's own
 * divergence, and the pending flags for ITS base. `null` = the project has no
 * resolvable base.
 */
type Requesters = Map<string, string | null>;

interface Job {
  /** Dedupe key: the worktree path for size jobs, path + base for divergence. */
  key: string;
  path: string;
  /** The path's generation when scheduled; a mismatch at run time means "discard". */
  gen: number;
  requesters: Requesters;
}
interface DivergenceJob extends Job {
  baseBranch: string;
  headSha: string;
  baseSha: string;
}

const DEFAULT_SIZE_TTL_MS = 5 * 60_000;

/**
 * One-at-a-time job runner, deduped by key. A key has at most one QUEUED job
 * (later requests merge into it — their requesters, and their newer
 * generation/tips) and at most one RUNNING job; a request arriving while the
 * key's job is already running queues a follow-up, which re-checks at its turn
 * whether any work is still needed. That is what makes an invalidation
 * mid-walk safe: the follow-up runs against the new tree.
 *
 * When a job finishes with a follow-up already queued behind it, its push
 * reports pending (the follow-up is real) — so the follow-up INHERITS the
 * finished job's requesters: whoever was told "more is coming" is told when it
 * has come, even if the follow-up finds nothing left to do.
 */
class SerialQueue<J extends Job> {
  private chain: Promise<void> = Promise.resolve();
  private readonly queued = new Map<string, J>();
  private readonly running = new Map<string, J>();

  constructor(private readonly run: (job: J) => Promise<void>) {}

  enqueue(job: J): void {
    const existing = this.queued.get(job.key);
    if (existing) {
      // The newer request describes the tree/tips — and, per project, the
      // base — that are current NOW, so it overwrites what the queued job holds.
      for (const [projectId, base] of job.requesters) existing.requesters.set(projectId, base);
      Object.assign(existing, { ...job, requesters: existing.requesters });
      return;
    }
    this.queued.set(job.key, job);
    this.chain = this.chain.then(async () => {
      if (this.queued.get(job.key) !== job) return;
      this.queued.delete(job.key);
      this.running.set(job.key, job);
      try {
        await this.run(job);
      } catch (err) {
        // The runner settles every probe outcome itself, so this is a bug in the
        // runner — never let it wedge the queue, but never hide it either.
        console.warn('[worktree-metrics] background job failed:', job.key, err);
      } finally {
        this.running.delete(job.key);
        // The follow-up was queued AFTER this job, so what it holds per project
        // is newer; it only inherits the projects it doesn't already know.
        const followUp = this.queued.get(job.key);
        if (followUp) {
          for (const [projectId, base] of job.requesters) {
            if (!followUp.requesters.has(projectId)) followUp.requesters.set(projectId, base);
          }
        }
      }
    });
  }

  /** Is work for `key` still outstanding — other than `except` (the job asking)? */
  has(key: string, except?: Job): boolean {
    if (this.queued.has(key)) return true;
    const running = this.running.get(key);
    return running !== undefined && running !== except;
  }

  /** Is any job for this worktree path (under any key) queued or running — other than `except`? */
  hasPath(path: string, except?: Job): boolean {
    for (const job of this.queued.values()) if (job.path === path) return true;
    for (const job of this.running.values()) if (job.path === path && job !== except) return true;
    return false;
  }

  get outstanding(): number {
    return this.queued.size + this.running.size;
  }

  async idle(): Promise<void> {
    while (this.outstanding > 0) await this.chain;
  }
}

export class WorktreeMetricsService {
  private readonly sizes = new Map<string, SizeEntry>();
  /** path → base branch → memo. */
  private readonly divergences = new Map<string, Map<string, DivergenceEntry>>();
  /**
   * Per-path generation, bumped by {@link invalidate}. A job carries the
   * generation it was scheduled under and is discarded — never run, never
   * written back — if the path was invalidated since. Entries exist only
   * while something could consult them (outstanding work), then are pruned.
   */
  private readonly gen = new Map<string, number>();
  private readonly sizeQueue: SerialQueue<Job>;
  private readonly divergenceQueue: SerialQueue<DivergenceJob>;
  private readonly now: () => number;
  private readonly sizeTtlMs: number;
  private readonly upsertSize: Statement;
  private readonly upsertDivergence: Statement;
  private readonly deleteSize: Statement;
  private readonly deleteDivergence: Statement;

  constructor(private readonly deps: WorktreeMetricsDeps) {
    this.now = deps.now ?? Date.now;
    this.sizeTtlMs = deps.sizeTtlMs ?? DEFAULT_SIZE_TTL_MS;
    this.upsertSize = deps.sqlite.prepare(`
      INSERT INTO worktree_metrics (worktree_path, size_bytes, size_measured_at)
      VALUES (?, ?, ?)
      ON CONFLICT(worktree_path) DO UPDATE SET
        size_bytes = excluded.size_bytes,
        size_measured_at = excluded.size_measured_at
    `);
    this.upsertDivergence = deps.sqlite.prepare(`
      INSERT INTO worktree_divergence (worktree_path, base_branch, head_sha, base_sha, ahead_of_base, merged_into_base)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(worktree_path, base_branch) DO UPDATE SET
        head_sha = excluded.head_sha,
        base_sha = excluded.base_sha,
        ahead_of_base = excluded.ahead_of_base,
        merged_into_base = excluded.merged_into_base
    `);
    this.deleteSize = deps.sqlite.prepare('DELETE FROM worktree_metrics WHERE worktree_path = ?');
    this.deleteDivergence = deps.sqlite.prepare('DELETE FROM worktree_divergence WHERE worktree_path = ?');
    this.sizeQueue = new SerialQueue((job) => this.runSize(job));
    this.divergenceQueue = new SerialQueue((job) => this.runDivergence(job));
    this.hydrate();
  }

  /**
   * Load persisted metrics. Rows whose worktree is gone from disk (removed
   * behind the server's back, or by a previous instance mid-delete) are
   * dropped here rather than kept forever — and so a tree recreated at that
   * path is measured afresh instead of inheriting the dead one's numbers.
   */
  private hydrate(): void {
    const sizeRows = this.deps.sqlite.prepare('SELECT * FROM worktree_metrics').all() as Array<{
      worktree_path: string; size_bytes: number | null; size_measured_at: number;
    }>;
    for (const row of sizeRows) {
      if (!fs.existsSync(row.worktree_path)) {
        this.deleteSize.run(row.worktree_path);
        continue;
      }
      this.sizes.set(row.worktree_path, { bytes: row.size_bytes, measuredAt: row.size_measured_at });
    }
    const divergenceRows = this.deps.sqlite.prepare('SELECT * FROM worktree_divergence').all() as Array<{
      worktree_path: string; base_branch: string; head_sha: string; base_sha: string;
      ahead_of_base: number | null; merged_into_base: number | null;
    }>;
    for (const row of divergenceRows) {
      if (!fs.existsSync(row.worktree_path)) {
        this.deleteDivergence.run(row.worktree_path);
        continue;
      }
      this.divergencesOf(row.worktree_path).set(row.base_branch, {
        headSha: row.head_sha,
        baseSha: row.base_sha,
        aheadOfBase: row.ahead_of_base,
        mergedIntoBase: row.merged_into_base === null ? null : row.merged_into_base === 1,
      });
    }
  }

  /**
   * The worktree's current metrics for this project, answered synchronously
   * from the cache, scheduling in the background whatever would make the
   * answer current.
   */
  read(req: WorktreeMetricsRequest): WorktreeMetricsReading {
    const { worktreePath: path, projectId } = req;
    const gen = this.gen.get(path) ?? 0;
    const baseBranch = req.base?.branch ?? null;

    const size = this.sizes.get(path);
    if (!size || this.sizeExpired(size)) {
      this.sizeQueue.enqueue({ key: path, path, gen, requesters: new Map([[projectId, baseBranch]]) });
    }

    let divergence: DivergenceEntry | undefined;
    let divergencePending = false;
    if (req.base) {
      divergence = this.divergences.get(path)?.get(req.base.branch);
      if (!divergence || divergence.headSha !== req.headSha || divergence.baseSha !== req.base.sha) {
        this.divergenceQueue.enqueue({
          key: divergenceKey(path, req.base.branch), path, gen,
          requesters: new Map([[projectId, req.base.branch]]),
          baseBranch: req.base.branch, headSha: req.headSha, baseSha: req.base.sha,
        });
      }
      divergencePending = this.divergenceQueue.has(divergenceKey(path, req.base.branch));
    }

    return {
      sizeBytes: size?.bytes ?? null,
      sizePending: this.sizeQueue.has(path),
      aheadOfBase: divergence?.aheadOfBase ?? null,
      mergedIntoBase: divergence?.mergedIntoBase ?? null,
      divergencePending,
    };
  }

  /**
   * Forget everything about a worktree path: the tree is gone, and its
   * numbers must not answer for a future tree recreated at the same path.
   */
  invalidate(worktreePath: string): void {
    this.sizes.delete(worktreePath);
    this.divergences.delete(worktreePath);
    this.deleteSize.run(worktreePath);
    this.deleteDivergence.run(worktreePath);
    if (this.sizeQueue.hasPath(worktreePath) || this.divergenceQueue.hasPath(worktreePath)) {
      // Outstanding work was scheduled against the old tree — retire it.
      this.gen.set(worktreePath, (this.gen.get(worktreePath) ?? 0) + 1);
    } else {
      this.gen.delete(worktreePath);
    }
  }

  /** Resolves once no background work is queued or running (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.sizeQueue.outstanding + this.divergenceQueue.outstanding > 0) {
      await Promise.all([this.sizeQueue.idle(), this.divergenceQueue.idle()]);
    }
  }

  private sizeExpired(size: SizeEntry): boolean {
    return this.now() - size.measuredAt >= this.sizeTtlMs;
  }

  private isCurrent(job: Job): boolean {
    return (this.gen.get(job.path) ?? 0) === job.gen;
  }

  private async runSize(job: Job): Promise<void> {
    try {
      if (!this.isCurrent(job)) return;
      const existing = this.sizes.get(job.path);
      if (existing && !this.sizeExpired(existing)) {
        // An earlier pass (or a cold walk this one queued behind) already
        // refreshed it — nothing to measure, but the requesters were promised
        // a push once their pending flag clears.
        this.push(job, this.sizeQueue);
        return;
      }
      let bytes: number | null = null;
      try {
        bytes = await this.deps.probes.diskUsageBytes(job.path);
      } catch {
        bytes = null; // unmeasurable — settled as unavailable, not left pending
      }
      if (!this.isCurrent(job)) return; // invalidated mid-walk: the old tree's answer
      const measuredAt = this.now();
      this.upsertSize.run(job.path, bytes, measuredAt);
      this.sizes.set(job.path, { bytes, measuredAt });
      this.push(job, this.sizeQueue);
    } finally {
      this.pruneGen(job.path, job);
    }
  }

  private async runDivergence(job: DivergenceJob): Promise<void> {
    try {
      if (!this.isCurrent(job)) return;
      const existing = this.divergences.get(job.path)?.get(job.baseBranch);
      if (existing && existing.headSha === job.headSha && existing.baseSha === job.baseSha) {
        this.push(job, this.divergenceQueue);
        return;
      }
      // Key the memo by the tips the computation actually ran against — refs
      // may have moved since the caller quoted its own — so the caller's next
      // read (quoting the new tips) hits, and a read quoting older tips misses.
      let headSha = job.headSha;
      let baseSha = job.baseSha;
      let result: { aheadOfBase: number | null; mergedIntoBase: boolean | null } = { aheadOfBase: null, mergedIntoBase: null };
      try {
        const [head, base] = await Promise.all([
          this.deps.probes.resolveCommit(job.path, 'HEAD'),
          this.deps.probes.resolveCommit(job.path, job.baseBranch),
        ]);
        headSha = head ?? headSha;
        baseSha = base ?? baseSha;
        result = await this.deps.probes.baseDivergence(job.path, job.baseBranch);
      } catch {
        // Unknown for this pair of tips — recorded as such so it isn't retried
        // on every read; a moved tip re-keys and recomputes.
      }
      if (!this.isCurrent(job)) return;
      this.upsertDivergence.run(
        job.path, job.baseBranch, headSha, baseSha, result.aheadOfBase,
        result.mergedIntoBase === null ? null : (result.mergedIntoBase ? 1 : 0),
      );
      this.divergencesOf(job.path).set(job.baseBranch, { headSha, baseSha, ...result });
      this.push(job, this.divergenceQueue);
    } finally {
      this.pruneGen(job.path, job);
    }
  }

  private divergencesOf(path: string): Map<string, DivergenceEntry> {
    let byBase = this.divergences.get(path);
    if (!byBase) {
      byBase = new Map();
      this.divergences.set(path, byBase);
    }
    return byBase;
  }

  /** Drop the generation tombstone once no job that could consult it remains. */
  private pruneGen(path: string, finishing: Job): void {
    if (this.sizeQueue.hasPath(path, finishing) || this.divergenceQueue.hasPath(path, finishing)) return;
    this.gen.delete(path);
  }

  /**
   * Push each requesting project ITS reading of the worktree — its base's
   * divergence and pending flags, with the flags computed as they'll stand
   * once `finishing` is off the queue — so a receiver can overwrite its row
   * and know whether more is coming.
   */
  private push(finishing: Job, queue: SerialQueue<Job> | SerialQueue<DivergenceJob>): void {
    if (!this.deps.eventBus) return;
    const path = finishing.path;
    const sizePending = this.sizeQueue.has(path, queue === this.sizeQueue ? finishing : undefined);
    for (const [projectId, baseBranch] of finishing.requesters) {
      const divergence = baseBranch === null ? undefined : this.divergences.get(path)?.get(baseBranch);
      const divergencePending = baseBranch === null
        ? false
        : this.divergenceQueue.has(divergenceKey(path, baseBranch), queue === this.divergenceQueue ? finishing : undefined);
      const payload: WorktreeMetricsUpdatedPayload = {
        projectId,
        worktreePath: path,
        sizeBytes: this.sizes.get(path)?.bytes ?? null,
        sizePending,
        aheadOfBase: divergence?.aheadOfBase ?? null,
        mergedIntoBase: divergence?.mergedIntoBase ?? null,
        divergencePending,
      };
      this.deps.eventBus.emit('worktree-metrics:updated', payload);
    }
  }
}

/**
 * Divergence jobs are keyed per (worktree, base branch). NUL can appear in
 * neither a path nor a ref name, so it can't collide — written as an escape,
 * never a raw byte, so git keeps treating this file as text.
 */
function divergenceKey(worktreePath: string, baseBranch: string): string {
  return `${worktreePath}\u0000${baseBranch}`;
}
