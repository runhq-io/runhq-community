/**
 * StorageService — what is using the workspace's disk, and the reclaiming of it.
 *
 * The volume is the machine's, not any project's: a survey walks every
 * project's worktrees, the folders under the worktree root that git no longer
 * lists, the toolchains' regenerable caches and Docker's reclaimable store,
 * and holds the result in memory as one snapshot with a `surveyedAt`.
 *
 * Two rules shape it:
 *
 *  - **A survey never waits on a walk it can avoid.** Worktree sizes and
 *    divergence come from {@link WorktreeMetricsService} — persisted, measured
 *    in the background, pushed as `worktree-metrics:updated` when they land —
 *    so on a box with 300 worktrees the survey costs a `git status` per tree
 *    (four at a time) rather than a `find` per tree. Caches and leftover
 *    folders are few, and are sized under `nice -n 19` so the walk only takes
 *    CPU nothing else wants.
 *  - **Every part is best-effort.** A listing that fails, a `du` that fails,
 *    a docker daemon that is down: each lands in `warnings` (or as `null`
 *    where absence is normal), never fails the survey. The one exception is
 *    deliberate: leftover-folder detection is SKIPPED when any project's
 *    listing failed, because a listing outage must never make a real
 *    worktree look like a stray folder to delete.
 *
 * Reclaiming is per kind and re-verifies its target at action time — the
 * survey is a snapshot, and the thing it named may have changed. Worktree
 * removal itself is {@link ProjectWorktreeRemoval}'s; this service only prunes
 * removed rows from its snapshot so the page does not have to re-survey.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import type {
  StorageCache, StorageCacheId, StorageDocker, StorageDockerLine, StorageOrphanDir,
  StorageOrphanRemoveResult, StorageReclaimResult, StorageState, StorageSurvey, StorageVolume,
  StorageWorktree, StorageWorktreeRef, RepoWorktreeTask,
} from '@runhq/server-protocol';
import { storageWorktreeVerdict, STORAGE_CACHE_IDS } from '@runhq/server-protocol';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { WorktreeMetricsReading, WorktreeMetricsRequest } from './WorktreeMetricsService.js';
import { resolveWorktreeTasks, type WorktreeTaskJoinDeps } from './worktreeTaskJoin.js';
import { isCoderRuntimeState } from './git/coderRuntimePaths.js';
import { holdsWorktree, realpathOrSelf } from './git/worktreeIdentity.js';
import { runGit as defaultRunGit } from './git/gitExec.js';
import { mapWithConcurrency } from '../utils/mapWithConcurrency.js';

/** A child process, as the survey runs one: resolves with its output, rejects on a non-zero exit. */
export type StorageExec = (
  cmd: string,
  args: string[],
  opts?: { timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface StorageExecError extends Error {
  code?: string | number;
  stdout?: string;
  stderr?: string;
}

const defaultExec: StorageExec = (cmd, args, opts) => new Promise((resolve, reject) => {
  execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, timeout: opts?.timeoutMs }, (err, stdout, stderr) => {
    if (err) {
      const e = err as StorageExecError;
      e.stdout = String(stdout ?? '');
      e.stderr = String(stderr ?? '');
      reject(e);
    } else {
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    }
  });
});

export interface StorageProject {
  id: string;
  name: string;
  startingFolder?: string | null;
  baseBranch?: string | null;
  github?: { defaultBranch?: string | null } | null;
}

export interface StorageServiceDeps extends WorktreeTaskJoinDeps {
  /** The volume the survey reports — `config.dataDir`, the same read `/system-usage` does. */
  dataDir: string;
  /** Where RunHQ's own worktrees live (`~/worktrees`); leftover folders are its stray children. */
  worktreeRoot: string;
  /** The home the caches hang off (`~/.npm`, `~/.cache/…`). */
  homeDir: string;
  /** `$TMPDIR` as the entrypoint set it, or null when the process has none it should name. */
  tmpDir: string | null;
  projectService: { list(serverId: string): StorageProject[] };
  worktreeManager: {
    list(tankProjectPath: string): Promise<Array<{ branch: string; worktreePath: string; headCommit: string }>>;
    resolveBaseBranch(repoPath: string, preferred: string | null): Promise<string | null>;
    baseMeasureRef(repoPath: string, baseBranch: string): Promise<string | null>;
    resolveCommit(repoPath: string, ref: string): Promise<string | null>;
    commitTimesMs(tankProjectPath: string, shas: string[]): Promise<Map<string, number>>;
    createdAtMs(worktreePath: string): Promise<number | null>;
    diskUsageBytes(worktreePath: string): Promise<number | null>;
  };
  worktreeMetricsService: { read(req: WorktreeMetricsRequest): WorktreeMetricsReading };
  jobService?: WorktreeTaskJoinDeps['jobService'] & {
    listByProject(projectId: string, options?: { includeArchived?: boolean }): Array<{ id: string; status: string; gitBranch?: string | null; todoId?: string | null; gitWorktreePath?: string | null }>;
  };
  eventBus?: Pick<ServerEventBus, 'emit'>;
  /** Injectable for tests: `du`, `docker`, `pnpm`. */
  exec?: StorageExec;
  /** Injectable for tests: the `git status` per worktree. */
  runGit?: (cwd: string, args: string[]) => Promise<string>;
  now?: () => number;
}

/** How many `git status` reads run at once. Four: enough to hide disk latency, not enough to starve the coders. */
const STATUS_CONCURRENCY = 4;
/** Sizing walks (du / find) at once. Two: they are the survey's only real CPU. */
const SIZE_CONCURRENCY = 2;
/**
 * `docker system df` sizes every image layer and container: 20 s on a small
 * workspace on its own, longer beside the survey's other walks. Generous, and
 * started FIRST so it runs while the rest of the survey does its own work.
 */
const DOCKER_TIMEOUT_MS = 3 * 60_000;
const PRUNE_TIMEOUT_MS = 10 * 60_000;

/**
 * Docker prints sizes for humans — `4.572GB`, `63B`, `1.13GB (94%)` — in
 * DECIMAL units (go-units' HumanSize: 1 GB = 1e9). Parsed back here. null
 * for anything that is not a size.
 */
export function parseDockerSize(text: string): number | null {
  const m = /^\s*([0-9]+(?:\.[0-9]+)?)\s*([kKMGTP]?i?B)?/.exec(text);
  if (!m) return null;
  const n = parseFloat(m[1]);
  if (!Number.isFinite(n)) return null;
  const unit = (m[2] ?? 'B').replace('i', '').toUpperCase();
  const scale: Record<string, number> = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, PB: 1e15 };
  const factor = scale[unit];
  return factor === undefined ? null : Math.round(n * factor);
}

/** One line of `docker system df --format '{{json .}}'`. */
interface DockerDfLine { Type?: string; TotalCount?: string; Active?: string; Size?: string; Reclaimable?: string }

/** `docker system df --format '{{json .}}'` → the four lines, or null when any is missing. */
export function parseDockerDf(stdout: string): StorageDocker | null {
  const lines: Record<string, StorageDockerLine> = {};
  for (const raw of stdout.split('\n')) {
    const text = raw.trim();
    if (!text) continue;
    let parsed: DockerDfLine;
    try {
      parsed = JSON.parse(text) as DockerDfLine;
    } catch {
      continue;
    }
    const type = (parsed.Type ?? '').toLowerCase();
    lines[type] = {
      total: parseInt(parsed.TotalCount ?? '0', 10) || 0,
      active: parseInt(parsed.Active ?? '0', 10) || 0,
      sizeBytes: parseDockerSize(parsed.Size ?? '') ?? 0,
      reclaimableBytes: parseDockerSize(parsed.Reclaimable ?? '') ?? 0,
    };
  }
  const images = lines['images'];
  const containers = lines['containers'];
  const volumes = lines['local volumes'];
  const buildCache = lines['build cache'];
  if (!images || !containers || !volumes || !buildCache) return null;
  return { images, containers, volumes, buildCache };
}

/** `Total reclaimed space: 2.213GB` at the end of a prune — or null when docker didn't say. */
export function parseDockerReclaimed(stdout: string): number | null {
  const m = /Total reclaimed space:\s*(.+)$/m.exec(stdout);
  return m ? parseDockerSize(m[1]) : null;
}

/**
 * Count the modified + untracked files a `git status --porcelain` printed,
 * leaving out coder-runtime state (`.claude/*.lock` and kin): the harness
 * rewrites those as a session runs, and a lock file is never work at risk.
 * Same exclusion as `getResumedRoundWork`.
 */
export function countDirtyFiles(porcelain: string): number {
  let count = 0;
  for (const line of porcelain.split('\n')) {
    if (!line.trim()) continue;
    // `XY path` or `XY old -> new` for renames; the new name is the file that exists.
    const rest = line.slice(3);
    const file = rest.includes(' -> ') ? rest.slice(rest.lastIndexOf(' -> ') + 4) : rest;
    if (isCoderRuntimeState(file.replace(/^"|"$/g, ''))) continue;
    count += 1;
  }
  return count;
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The declared caches: id → where it is and how it is cleaned. A closed
 * catalog (see `STORAGE_CACHE_IDS`): the clean route takes an id, never a
 * path, so a request cannot name a folder the product did not decide to clean.
 */
interface CacheSpec {
  id: StorageCacheId;
  label: string;
  description: string;
  path: string;
  /** How cleaning works: delete the folder, or a tool's own prune (only what nothing references). */
  clean: { kind: 'delete' } | { kind: 'exec'; cmd: string; args: string[] } | { kind: 'none' };
}

/**
 * What cleaning a cache would free, from how it is cleaned: a deleted folder
 * frees its whole size; a tool's own prune (`pnpm store prune`) frees only
 * what nothing references, which cannot be known until it runs — null, so
 * the page never promises the store's full size; a cache that is not cleaned
 * frees nothing.
 */
function reclaimableOf(spec: CacheSpec, sizeBytes: number | null): number | null {
  switch (spec.clean.kind) {
    case 'delete': return sizeBytes;
    case 'exec': return null;
    case 'none': return 0;
  }
}

export class StorageService {
  private current: StorageSurvey | null = null;
  private inFlight: Promise<StorageSurvey> | null = null;
  private readonly exec: StorageExec;
  private readonly runGit: (cwd: string, args: string[]) => Promise<string>;
  private readonly now: () => number;

  constructor(private readonly deps: StorageServiceDeps) {
    this.exec = deps.exec ?? defaultExec;
    this.runGit = deps.runGit ?? defaultRunGit;
    this.now = deps.now ?? (() => Date.now());
  }

  /** The last survey and whether one is running. Synchronous: answers from what is held. */
  state(): StorageState {
    return { survey: this.current, surveying: this.inFlight !== null };
  }

  /** The volume right now — one `statfs`. What every mutation answers with. */
  volume(): StorageVolume | null {
    try {
      const stats = fs.statfsSync(this.deps.dataDir);
      const totalBytes = stats.bsize * stats.blocks;
      const freeBytes = stats.bsize * stats.bavail;
      return { path: this.deps.dataDir, totalBytes, usedBytes: totalBytes - stats.bsize * stats.bfree, freeBytes };
    } catch {
      return null;
    }
  }

  /**
   * Run a survey, or join the one running. Resolves with the finished survey;
   * announces it as `storage:changed` so every open Storage page refetches.
   */
  survey(): Promise<StorageSurvey> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runSurvey().finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async runSurvey(): Promise<StorageSurvey> {
    const started = this.now();
    const warnings: string[] = [];
    const volume = this.volume();
    if (!volume) warnings.push('The volume size could not be read.');

    // Docker's accounting is the daemon's work, not this process's — started
    // first and collected last, so its 20+ seconds overlap the rest.
    const dockerPromise = this.surveyDocker();
    const { worktrees, listedPaths, listingFailed } = await this.surveyWorktrees(warnings);
    const orphans = listingFailed
      ? (warnings.push('Leftover folders were not checked because a project’s worktree list could not be read.'), [])
      : await this.surveyOrphans(listedPaths, warnings);
    const caches = await this.surveyCaches(warnings);
    const { docker, warning: dockerWarning } = await dockerPromise;
    if (dockerWarning) warnings.push(dockerWarning);

    const survey: StorageSurvey = {
      surveyedAt: this.now(),
      durationMs: this.now() - started,
      volume,
      worktrees,
      orphans,
      caches,
      docker,
      warnings,
    };
    this.current = survey;
    this.deps.eventBus?.emit('storage:changed', { surveyedAt: survey.surveyedAt });
    return survey;
  }

  // ── Worktrees ─────────────────────────────────────────────────────────────

  private async surveyWorktrees(warnings: string[]): Promise<{
    worktrees: StorageWorktree[];
    listedPaths: Set<string>;
    listingFailed: boolean;
  }> {
    const { projectService, worktreeManager, worktreeMetricsService, serverId } = this.deps;
    const worktrees: StorageWorktree[] = [];
    const listedPaths = new Set<string>();
    let listingFailed = false;

    // Two projects may share one checkout (the same folder linked twice); the
    // first claims its worktrees so a tree is never listed — or removed — twice.
    const claimed = new Set<string>();
    for (const project of projectService.list(serverId)) {
      const folder = project.startingFolder;
      if (!folder) continue;
      const folderKey = await realpathOrSelf(folder);
      if (claimed.has(folderKey)) continue;
      claimed.add(folderKey);

      let infos: Array<{ branch: string; worktreePath: string; headCommit: string }>;
      try {
        infos = await worktreeManager.list(folder);
      } catch (err) {
        listingFailed = true;
        warnings.push(`${project.name}: the worktree list could not be read (${err instanceof Error ? err.message : String(err)}).`);
        continue;
      }
      if (infos.length === 0) continue;

      // The base, resolved exactly as the Git tab does: the project's own
      // (override, else the linked GitHub default), measured against what
      // origin holds for it. Null base ⇒ divergence null ⇒ verdict unknown.
      const base = await (async (): Promise<{ branch: string; sha: string } | null> => {
        try {
          const preferred = project.baseBranch ?? project.github?.defaultBranch ?? null;
          const baseBranch = await worktreeManager.resolveBaseBranch(folder, preferred);
          const baseRef = baseBranch ? await worktreeManager.baseMeasureRef(folder, baseBranch) : null;
          const baseSha = baseRef ? await worktreeManager.resolveCommit(folder, baseRef) : null;
          return baseRef && baseSha ? { branch: baseRef, sha: baseSha } : null;
        } catch (err) {
          warnings.push(`${project.name}: the base branch could not be resolved (${err instanceof Error ? err.message : String(err)}).`);
          return null;
        }
      })();

      const [join, commitTimes, createdAts, inUseByPath] = await Promise.all([
        resolveWorktreeTasks(this.deps, project.id),
        worktreeManager.commitTimesMs(folder, infos.map((wt) => wt.headCommit)).catch(() => new Map<string, number>()),
        Promise.all(infos.map((wt) => worktreeManager.createdAtMs(wt.worktreePath))),
        this.liveJobsByPath(project.id),
      ]);
      if (join.degraded) warnings.push(`${project.name}: task titles are unavailable (the task list could not be read).`);

      const dirtyCounts = await mapWithConcurrency(infos, STATUS_CONCURRENCY, (wt) => this.dirtyFiles(wt.worktreePath));

      for (let i = 0; i < infos.length; i += 1) {
        const wt = infos[i];
        const real = await realpathOrSelf(wt.worktreePath);
        listedPaths.add(real);
        const metrics = worktreeMetricsService.read({ projectId: project.id, worktreePath: wt.worktreePath, headSha: wt.headCommit, base });
        const signals = {
          mergedIntoBase: metrics.mergedIntoBase,
          aheadOfBase: metrics.aheadOfBase,
          divergencePending: metrics.divergencePending,
          dirtyFiles: dirtyCounts[i],
          inUseByJobId: inUseByPath.get(real) ?? null,
        };
        worktrees.push({
          projectId: project.id,
          projectName: project.name,
          // `git worktree list` names no branch for a detached HEAD.
          branch: wt.branch || null,
          worktreePath: wt.worktreePath,
          headCommit: wt.headCommit,
          task: wt.branch ? join.taskFor(wt.branch) as RepoWorktreeTask | null : null,
          sizeBytes: metrics.sizeBytes,
          sizePending: metrics.sizePending,
          createdAt: createdAts[i],
          updatedAt: commitTimes.get(wt.headCommit) ?? null,
          ...signals,
          verdict: storageWorktreeVerdict(signals),
        });
      }
    }
    return { worktrees, listedPaths, listingFailed };
  }

  /**
   * realpath → the id of a job that still holds the tree there. The same rule
   * as JobWorktreeCleanup and ProjectWorktreeRemoval (`holdsWorktree`:
   * archived jobs count), keyed by realpath so the survey's one pass over the
   * listing can look each worktree up without a realpath per (job × tree).
   */
  private async liveJobsByPath(projectId: string): Promise<Map<string, string>> {
    const byPath = new Map<string, string>();
    for (const job of this.deps.jobService?.listByProject(projectId, { includeArchived: true }) ?? []) {
      if (!holdsWorktree(job)) continue;
      const real = await realpathOrSelf(job.gitWorktreePath);
      if (!byPath.has(real)) byPath.set(real, job.id);
    }
    return byPath;
  }

  /** Modified + untracked files in the tree; null when git could not read it. */
  private async dirtyFiles(worktreePath: string): Promise<number | null> {
    try {
      // `--untracked-files=normal` overrides a repo's `status.showUntrackedFiles=no`:
      // this count feeds a safety verdict, and a config must not hide files from it.
      const out = await this.runGit(worktreePath, ['status', '--porcelain', '--untracked-files=normal']);
      return countDirtyFiles(out);
    } catch {
      return null;
    }
  }

  // ── Leftover folders ──────────────────────────────────────────────────────

  /**
   * Directories directly under the worktree root that no project's git lists.
   * `git worktree prune` already forgot them (or they never were worktrees);
   * whatever they hold is unreachable from any branch. Sized like a worktree
   * (files unique to the folder), under `nice`.
   */
  private async surveyOrphans(listedPaths: Set<string>, warnings: string[]): Promise<StorageOrphanDir[]> {
    let names: string[];
    try {
      names = (await fs.promises.readdir(this.deps.worktreeRoot, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => d.name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        warnings.push(`The worktree folder could not be read (${err instanceof Error ? err.message : String(err)}).`);
      }
      return [];
    }
    const strays: Array<{ path: string; name: string }> = [];
    for (const name of names) {
      const full = path.join(this.deps.worktreeRoot, name);
      if (listedPaths.has(await realpathOrSelf(full))) continue;
      strays.push({ path: full, name });
    }
    return mapWithConcurrency(strays, SIZE_CONCURRENCY, async (stray) => ({
      ...stray,
      sizeBytes: await this.deps.worktreeManager.diskUsageBytes(stray.path),
    }));
  }

  // ── Caches ────────────────────────────────────────────────────────────────

  private async cacheCatalog(): Promise<CacheSpec[]> {
    const home = this.deps.homeDir;
    const specs: CacheSpec[] = [
      {
        id: 'npm',
        label: 'npm cache',
        description: 'Downloaded packages npm keeps for reuse. Re-downloaded on the next install.',
        path: path.join(home, '.npm', '_cacache'),
        clean: { kind: 'delete' },
      },
      {
        id: 'pnpm',
        label: 'pnpm store',
        description: 'Every package pnpm has installed, hard-linked into each project. Pruning removes only packages no project references.',
        path: await this.pnpmStorePath(),
        clean: { kind: 'exec', cmd: 'pnpm', args: ['store', 'prune'] },
      },
      {
        id: 'playwright',
        label: 'Playwright browsers',
        description: 'Browser builds Playwright downloaded for tests. Re-downloaded by the next playwright install.',
        path: path.join(home, '.cache', 'ms-playwright'),
        clean: { kind: 'delete' },
      },
      {
        id: 'pip',
        label: 'pip cache',
        description: 'Downloaded Python packages. Re-downloaded on the next install.',
        path: path.join(home, '.cache', 'pip'),
        clean: { kind: 'delete' },
      },
      {
        id: 'cargo',
        label: 'Cargo registry',
        description: 'Downloaded Rust crates. Re-downloaded on the next build.',
        path: path.join(home, '.cargo', 'registry'),
        clean: { kind: 'delete' },
      },
      {
        id: 'tmp',
        label: 'Temporary files',
        description: 'Scratch files of running tools. Wiped on every restart; not cleaned here because running jobs may hold files open.',
        path: this.deps.tmpDir ?? '',
        clean: { kind: 'none' },
      },
    ];
    const order = new Map(STORAGE_CACHE_IDS.map((id, i) => [id, i]));
    return specs.sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  }

  /** Where pnpm's content-addressable store is — pnpm's own answer, else its default under home. */
  private async pnpmStorePath(): Promise<string> {
    try {
      const { stdout } = await this.exec('pnpm', ['store', 'path'], { timeoutMs: 15_000 });
      const p = stdout.trim();
      if (p) return p;
    } catch {
      // pnpm absent, or not answering — fall through to its default location.
    }
    return path.join(this.deps.homeDir, '.local', 'share', 'pnpm', 'store');
  }

  private async surveyCaches(warnings: string[]): Promise<StorageCache[]> {
    const specs = await this.cacheCatalog();
    return mapWithConcurrency(specs, SIZE_CONCURRENCY, async (spec) => {
      const present = !!spec.path && await isDirectory(spec.path);
      const sizeBytes = present ? await this.allocatedBytes(spec.path) : 0;
      if (present && sizeBytes === null) warnings.push(`${spec.label}: its size could not be measured.`);
      return {
        id: spec.id,
        label: spec.label,
        description: spec.description,
        path: spec.path,
        present,
        sizeBytes,
        cleanable: spec.clean.kind !== 'none',
        reclaimableBytes: reclaimableOf(spec, sizeBytes),
      };
    });
  }

  /**
   * Allocated size of a folder (`du -sk`: blocks, which is what deleting
   * frees), under the lowest scheduling priority so a walk over a 4 GB cache
   * only takes CPU nothing else wants. null when `du` could not answer.
   */
  private async allocatedBytes(dir: string): Promise<number | null> {
    const parse = (out: string): number | null => {
      const kb = parseInt(out.trim().split(/\s+/)[0] ?? '', 10);
      return Number.isFinite(kb) ? kb * 1024 : null;
    };
    const attempts: Array<[string, string[]]> = [
      ['nice', ['-n', '19', 'du', '-sk', dir]],
      ['du', ['-sk', dir]], // for an image without coreutils' nice
    ];
    for (const [cmd, args] of attempts) {
      try {
        const { stdout } = await this.exec(cmd, args, { timeoutMs: PRUNE_TIMEOUT_MS });
        return parse(stdout);
      } catch (err) {
        const e = err as StorageExecError;
        if (cmd === 'nice' && e.code === 'ENOENT') continue;
        // du exits non-zero on an unreadable subpath but still prints the total.
        if (typeof e.stdout === 'string' && e.stdout.trim()) return parse(e.stdout);
        return null;
      }
    }
    return null;
  }

  /**
   * Clean one declared cache. Measures before and after so `freedBytes` is
   * what actually came back — for `pnpm store prune`, which keeps everything a
   * project still links, that is far less than the store's size.
   */
  async cleanCache(id: StorageCacheId): Promise<StorageReclaimResult> {
    const spec = (await this.cacheCatalog()).find((s) => s.id === id);
    if (!spec) throw new StorageActionError(`Unknown cache: ${id}`, 404);
    if (spec.clean.kind === 'none') throw new StorageActionError(`${spec.label} is not cleaned by hand.`, 400);
    const present = await isDirectory(spec.path);
    const before = present ? await this.allocatedBytes(spec.path) : 0;
    if (spec.clean.kind === 'delete') {
      if (present) await fs.promises.rm(spec.path, { recursive: true, force: true });
    } else {
      try {
        await this.exec(spec.clean.cmd, spec.clean.args, { timeoutMs: PRUNE_TIMEOUT_MS });
      } catch (err) {
        const e = err as StorageExecError;
        throw new StorageActionError(
          `${spec.label} could not be pruned: ${(e.stderr || e.message || '').trim() || 'the command failed'}`,
          500,
        );
      }
    }
    const after = (await isDirectory(spec.path)) ? await this.allocatedBytes(spec.path) : 0;
    const freedBytes = before !== null && after !== null ? Math.max(0, before - after) : null;
    const volume = this.volume();
    if (this.current) {
      this.current = {
        ...this.current,
        volume: volume ?? this.current.volume,
        caches: this.current.caches.map((c) => (c.id === id
          ? { ...c, present: after !== null && after > 0, sizeBytes: after ?? c.sizeBytes, reclaimableBytes: reclaimableOf(spec, after ?? c.sizeBytes) }
          : c)),
      };
    }
    return { freedBytes, volume };
  }

  // ── Docker ────────────────────────────────────────────────────────────────

  /**
   * Docker's own accounting. null with no warning when the CLI is not on the
   * machine (ordinary: most workspaces have none); null WITH a warning when it
   * is there and did not answer — a daemon that is down or a `df` that timed
   * out must not read as "no Docker here".
   */
  private async surveyDocker(): Promise<{ docker: StorageDocker | null; warning: string | null }> {
    try {
      const { stdout } = await this.exec('docker', ['system', 'df', '--format', '{{json .}}'], { timeoutMs: DOCKER_TIMEOUT_MS });
      const docker = parseDockerDf(stdout);
      return { docker, warning: docker ? null : 'Docker’s accounting could not be read (unexpected output).' };
    } catch (err) {
      const e = err as StorageExecError;
      if (e.code === 'ENOENT') return { docker: null, warning: null };
      const reason = (e.stderr || e.message || '').trim().split('\n')[0] || 'the command failed';
      return { docker: null, warning: `Docker’s accounting could not be read (${reason}).` };
    }
  }

  /**
   * `docker system prune -f`: stopped containers, dangling images, unused
   * networks and build cache. Deliberately NOT `--volumes` (named volumes hold
   * data) and NOT `-a` (a tagged, currently-unused image may be a preview's
   * base). Reports what docker says it reclaimed, then re-reads its accounting
   * into the held survey.
   */
  async pruneDocker(): Promise<StorageReclaimResult> {
    let stdout: string;
    try {
      ({ stdout } = await this.exec('docker', ['system', 'prune', '-f'], { timeoutMs: PRUNE_TIMEOUT_MS }));
    } catch (err) {
      const e = err as StorageExecError;
      throw new StorageActionError(
        `Docker could not prune: ${(e.stderr || e.message || '').trim() || 'the command failed'}`,
        e.code === 'ENOENT' ? 404 : 500,
      );
    }
    const freedBytes = parseDockerReclaimed(stdout);
    const volume = this.volume();
    if (this.current) this.current = { ...this.current, volume: volume ?? this.current.volume, docker: (await this.surveyDocker()).docker };
    return { freedBytes, volume };
  }

  // ── Leftover folders ──────────────────────────────────────────────────────

  /**
   * Delete leftover folders. Each path must be a direct child of the worktree
   * root (no traversal, no nesting) and — re-listed NOW, not read from the
   * survey — no project's worktree. The survey's path column is data; the
   * listing is the authority.
   */
  async removeOrphans(paths: readonly string[]): Promise<StorageOrphanRemoveResult> {
    const deleted: string[] = [];
    const failed: StorageOrphanRemoveResult['failed'] = [];
    const listed = await this.listedWorktreePaths();
    // Identity by realpath, for the root as for the folders: the root is
    // `~/worktrees`, and on a workspace `~` is a symlink (`/root` →
    // `/app/data/home`), so the same folder has two honest spellings.
    const rootReal = await realpathOrSelf(this.deps.worktreeRoot);
    for (const requested of [...new Set(paths)]) {
      const resolved = path.resolve(requested);
      const name = path.basename(resolved);
      const canonical = path.join(this.deps.worktreeRoot, name);
      const parentReal = await realpathOrSelf(path.dirname(resolved));
      if (!name || name === '.' || name === '..' || name.startsWith('.') || parentReal !== rootReal) {
        failed.push({ path: requested, error: 'Not a folder under the worktree root' });
        continue;
      }
      if (listed === null) {
        failed.push({ path: requested, error: 'A project’s worktree list could not be read, so this folder was left alone' });
        continue;
      }
      if (listed.has(await realpathOrSelf(canonical))) {
        failed.push({ path: requested, error: 'This folder is a project’s worktree' });
        continue;
      }
      if (!(await isDirectory(canonical))) {
        failed.push({ path: requested, error: 'No such folder' });
        continue;
      }
      try {
        await fs.promises.rm(canonical, { recursive: true, force: true });
        deleted.push(requested);
      } catch (err) {
        failed.push({ path: requested, error: err instanceof Error ? err.message : 'Could not delete the folder' });
      }
    }
    const volume = this.volume();
    if (this.current && deleted.length > 0) {
      const gone = new Set(deleted);
      this.current = { ...this.current, volume: volume ?? this.current.volume, orphans: this.current.orphans.filter((o) => !gone.has(o.path)) };
    }
    return { deleted, failed, volume };
  }

  /** Every project's listed worktree realpaths, or null when any listing failed. */
  private async listedWorktreePaths(): Promise<Set<string> | null> {
    const paths = new Set<string>();
    for (const project of this.deps.projectService.list(this.deps.serverId)) {
      if (!project.startingFolder) continue;
      try {
        for (const wt of await this.deps.worktreeManager.list(project.startingFolder)) {
          paths.add(await realpathOrSelf(wt.worktreePath));
        }
      } catch {
        return null;
      }
    }
    return paths;
  }

  // ── Bookkeeping after a removal done elsewhere ────────────────────────────

  /**
   * Drop removed worktrees from the held survey — and refresh its volume —
   * so the page needn't re-survey. Every mutation refreshes the held volume
   * for the same reason: the page re-reads the held survey after acting, and
   * a stale volume there would undo the fresh reading the action returned.
   */
  forgetWorktrees(refs: readonly StorageWorktreeRef[]): void {
    if (!this.current || refs.length === 0) return;
    const gone = new Set(refs.map((r) => `${r.projectId}\0${r.worktreePath}`));
    this.current = {
      ...this.current,
      volume: this.volume() ?? this.current.volume,
      worktrees: this.current.worktrees.filter((w) => !gone.has(`${w.projectId}\0${w.worktreePath}`)),
    };
  }
}

/** A reclaim action that could not be carried out, with the HTTP status it deserves. */
export class StorageActionError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 500) {
    super(message);
    this.name = 'StorageActionError';
  }
}
