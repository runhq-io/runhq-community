/**
 * memoryScope — a bounded memory domain for the heavy, arbitrary commands the
 * preview pipeline runs on a user's workspace (install/build steps).
 *
 * ## Why this exists
 *
 * A workspace machine is a small, **swapless** VM (the standard tier is 2 vCPU
 * / 8 GB). Everything on it — the RunHQ server, the user's agents, the
 * cloudflared tunnel — shares one unbounded memory domain. When a preview
 * setup command (`npm install && npm run build …`) drives that domain to its
 * ceiling, the kernel has nowhere to reclaim from and no bounded victim to
 * kill: it enters global direct reclaim and *every* task on the box starves,
 * including softirq/network work. The server stays alive but stops answering
 * `/health` and stops heart-beating, the cloud declares the workspace offline
 * after 60 s, and auto-heal restarts the machine. To the user that looks
 * exactly like "my workspace crashed".
 *
 * Measured, on a 2-CPU box:
 *
 *   - CPU saturation alone .................. server tick lag 20 ms — harmless
 *   - a real `npm install` alongside ........ server tick lag 15 ms — harmless
 *   - memory ceiling, *bounded* domain ...... offender killed, server 6 ms lag
 *   - memory ceiling, *unbounded* domain .... whole box frozen for minutes
 *
 * The difference between the last two rows is entirely whether the workload
 * had its own limit. That is what this module gives it: the setup command runs
 * in a cgroup with a memory cap, so the kernel kills the runaway build — a
 * clean, reportable failure — instead of stalling the machine.
 *
 * ## Design notes
 *
 * - **Fail open, never throw.** Confinement is a safety net, not a
 *   precondition. On a host without a writable cgroup hierarchy (macOS dev
 *   boxes, hardened containers, CI) `createMemoryScope` returns an unconfined
 *   scope and the caller behaves exactly as it did before.
 * - **The process joins itself.** `joinPath` is handed to the spawned shell so
 *   it writes its own pid into `cgroup.procs` *before* exec'ing the command.
 *   Attaching from the parent after `spawn()` would leave a window in which
 *   the workload is already allocating outside the limit.
 * - Both cgroup v1 (what Fly's VMs expose today) and v2 are supported.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';

const GiB = 1024 * 1024 * 1024;
const MiB = 1024 * 1024;

/**
 * Never hand out the last of the box — the server et al. live in what's left.
 * Measured on a live workspace: server ~230 MB, a running coder agent ~450 MB,
 * pm2 ~70 MB, cloudflared ~40 MB. 1 GiB covers that with room to breathe, and
 * the fraction takes over on bigger boxes where more is going on.
 */
const MIN_RESERVE_BYTES = 1 * GiB;
const RESERVE_FRACTION = 0.2;
/** The kernel rounds a memory limit down to this granularity. */
const PAGE_BYTES = 4096;
/** Below this a scope would kill every command instantly; run unconfined instead. */
const MIN_USABLE_LIMIT_BYTES = 16 * MiB;

const CGROUP_V1_MEMORY_ROOT = '/sys/fs/cgroup/memory';
const CGROUP_V2_ROOT = '/sys/fs/cgroup';
/** Our own subtree, so nothing we create can collide with the host's cgroups. */
const SCOPE_DIR = 'runhq';

/** The slice of filesystem behaviour this module needs; injectable for tests. */
export interface CgroupIo {
  exists(path: string): boolean;
  readFile(path: string): string;
  writeFile(path: string, data: string): void;
  mkdir(path: string): void;
  rmdir(path: string): void;
  readdir(path: string): string[];
  /** Modification time in epoch ms, or null when it cannot be read. */
  mtimeMs(path: string): number | null;
}

const nodeIo: CgroupIo = {
  exists: (p) => fs.existsSync(p),
  readFile: (p) => fs.readFileSync(p, 'utf8'),
  writeFile: (p, data) => fs.writeFileSync(p, data),
  mkdir: (p) => fs.mkdirSync(p, { recursive: true }),
  rmdir: (p) => fs.rmdirSync(p),
  readdir: (p) => fs.readdirSync(p),
  mtimeMs: (p) => { try { return fs.statSync(p).mtimeMs; } catch { return null; } },
};

/**
 * Why the kernel killed something in a scope.
 *
 * `own` — this run's own cap was the one it ran into.
 * `shared` — this run was killed while the SHARED parent budget was exhausted
 *   without this run ever reaching its own cap. The kernel picks its victim by
 *   size from the whole limited subtree, so the process it kills belongs to
 *   whichever run has the fattest process — not necessarily the run whose
 *   allocation crossed the line. Telling the two apart matters: "your setup
 *   command is too big" and "another preview was running at the same time"
 *   call for completely different responses, and the wrong one is fed straight
 *   back to the coder as the instruction for its next attempt.
 */
export type MemoryKill = 'own' | 'shared';

export interface MemoryScope {
  /**
   * Path a process writes its own pid into to join the scope, or null when the
   * scope is unconfined. Descendants inherit membership.
   */
  readonly joinPath: string | null;
  /** The cap applied, or null when unconfined. */
  readonly limitBytes: number | null;
  /** Non-null once the kernel has killed something in here for memory. */
  memoryKill(): MemoryKill | null;
  /** True ⟺ `pid` is currently a member of this scope. */
  hasMember(pid: number): boolean;
  /** Tear the scope down. Idempotent; safe to call from a `finally`. */
  release(): void;
}

export interface CreateMemoryScopeOptions {
  io?: CgroupIo;
  /** Total RAM of the box. Defaults to the real figure. */
  memTotalBytes?: number;
  /** Operator override, in MiB. Defaults to `RUNHQ_PREVIEW_SETUP_MEMORY_MB`. */
  limitMbOverride?: number;
  /** Injectable clock for the sweep's age check (tests). */
  now?: number;
}

/**
 * How much memory a preview setup command may use on a box of `memTotalBytes`.
 *
 * The reserve — what is deliberately left for the server, the user's agents and
 * the kernel — is the larger of {@link RESERVE_FRACTION} of the box and
 * {@link MIN_RESERVE_BYTES}, because a percentage alone leaves too little on a
 * small box and a fixed figure leaves too little on a large one. An 8 GB
 * workspace therefore lets a build use 6.4 GB and keeps 1.6 GB back.
 *
 * The reserve is then capped at HALF the box, so the two halves of the promise
 * survive on small tiers: a flat 1 GB reserve on a 1 GB workspace would leave
 * the setup nothing, and a floor that overrode the reserve instead would hand
 * the setup the entire box — at which point global pressure hits before the
 * cgroup limit ever does and the confinement is decorative. Splitting is the
 * only honest answer when the box is too small for both.
 *
 * Returns null when the box size is unknown — a limit guessed from nothing is
 * worse than no limit, since it could kill perfectly reasonable builds.
 */
export function computeSetupMemoryLimitBytes(
  memTotalBytes: number,
  limitMbOverride?: number,
): number | null {
  // Page-aligned, because the kernel stores the limit rounded down to a whole
  // number of pages. An unaligned value would read back different from what we
  // wrote, so "is this limit already correct?" would answer no forever and
  // rewrite the limit on every single run — see `applyLimit`.
  const align = (bytes: number): number | null => {
    // An absurd override (`Number.MAX_VALUE`) overflows the multiply into
    // Infinity, and "Infinity" is what would then get written to the kernel.
    if (!Number.isFinite(bytes) || bytes > Number.MAX_SAFE_INTEGER) return null;
    const aligned = Math.floor(bytes / PAGE_BYTES) * PAGE_BYTES;
    // Too small to run anything at all: an unconfined run is the honest answer,
    // not a cgroup that kills every command instantly.
    return aligned >= MIN_USABLE_LIMIT_BYTES ? aligned : null;
  };
  if (Number.isFinite(limitMbOverride)) {
    const mb = Math.floor(limitMbOverride as number);
    // A fractional or sub-1 MiB override floors to 0 — treat it as garbage and
    // fall through to the computed limit rather than build a 0-byte cgroup.
    if (mb > 0) return align(mb * MiB);
  }
  if (!Number.isFinite(memTotalBytes) || memTotalBytes <= 0) return null;
  const wanted = Math.max(MIN_RESERVE_BYTES, memTotalBytes * RESERVE_FRACTION);
  const reserve = Math.min(wanted, memTotalBytes / 2);
  return align(memTotalBytes - reserve);
}

/** True when this host exposes a cgroup hierarchy we could confine work in. */
export function cgroupsAvailable(io: CgroupIo = nodeIo): boolean {
  return io.exists(CGROUP_V1_MEMORY_ROOT) || io.exists(`${CGROUP_V2_ROOT}/cgroup.controllers`);
}

/**
 * Sanitise a caller-supplied label into a single safe path segment: no
 * traversal, no separators, no whitespace. The label is only ever a
 * human-readable tag, so mangling it is always preferable to escaping our root.
 */
function safeSegment(label: string): string {
  // `.` is mapped away as well: a segment of `.` or `..` would name the parent
  // or the scope root itself, and no label is worth that risk.
  const cleaned = label.trim().replace(/\s+/g, '-').replace(/[^A-Za-z0-9_-]/g, '_');
  return cleaned.slice(0, 120) || 'scope';
}

type Hierarchy = { kind: 'v1' | 'v2'; parentDir: string; dir: string };

function locateHierarchy(io: CgroupIo, name: string): Hierarchy | null {
  if (io.exists(CGROUP_V1_MEMORY_ROOT)) {
    const parentDir = `${CGROUP_V1_MEMORY_ROOT}/${SCOPE_DIR}`;
    return { kind: 'v1', parentDir, dir: `${parentDir}/${name}` };
  }
  if (io.exists(`${CGROUP_V2_ROOT}/cgroup.controllers`)) {
    let controllers = '';
    try {
      controllers = io.readFile(`${CGROUP_V2_ROOT}/cgroup.controllers`);
    } catch {
      return null;
    }
    if (!controllers.split(/\s+/).includes('memory')) return null;
    // Under v2 a cgroup only has `memory.max` if its PARENT delegated the
    // memory controller down to it — and delegation has to be enabled at every
    // level, so both the root (for `runhq`) and `runhq` itself (for the scopes
    // under it) need it. The root of a VM normally holds processes, and the
    // kernel's no-internal-process rule then refuses the delegation there; in
    // that case there is no confinement to be had and the caller runs
    // unconfined. `runhq` never holds processes of its own, so its own
    // delegation (done in `ensureParent`) always succeeds.
    if (!enableMemoryDelegation(io, CGROUP_V2_ROOT)) return null;
    const parentDir = `${CGROUP_V2_ROOT}/${SCOPE_DIR}`;
    return { kind: 'v2', parentDir, dir: `${parentDir}/${name}` };
  }
  return null;
}

/**
 * Apply `limitBytes` to an existing cgroup at `dir`. Throws if it cannot.
 *
 * Two things this must get right, both learned from the kernel rather than
 * guessed:
 *
 *  - **Don't rewrite a limit that is already correct.** Writing `memory.max` /
 *    `memory.limit_in_bytes` is not a cheap store: if the new value is below
 *    current usage the kernel performs reclaim — and possibly OOM kills —
 *    *inside the write syscall*. That syscall runs on the server's event loop,
 *    so a needless rewrite of an already-correct limit could stall exactly the
 *    thing this module exists to protect. Scopes are created per run against a
 *    shared parent, so this skips the write on every run after the first.
 *  - **On v1, order the pair by direction.** The kernel refuses
 *    `memory.limit_in_bytes > memory.memsw.limit_in_bytes` with EINVAL
 *    (verified on this host's 6.12 kernel), so raising the cap has to raise
 *    memsw first and lowering it has to lower memory first. Getting this
 *    backwards throws, and the caller's catch would silently fall back to
 *    running the build unconfined.
 */
function applyLimit(io: CgroupIo, kind: 'v1' | 'v2', dir: string, limitBytes: number): void {
  const limitFile = kind === 'v1' ? `${dir}/memory.limit_in_bytes` : `${dir}/memory.max`;
  const desired = String(limitBytes);
  const read = (file: string): string | null => {
    try { return io.readFile(file).trim(); } catch { return null; }
  };
  const current = read(limitFile);


  // A memory cap already in force is worth more than the one we wanted: keeping
  // it confines the run (perhaps more tightly than intended) where throwing
  // would drop the caller to UNCONFINED. Only a scope with NO usable cap at all
  // is worth failing over. This applies to BOTH hierarchies — a v2 branch that
  // threw here would discard a perfectly usable parent cap.
  const capInForce = (): boolean => {
    const now = read(limitFile);
    if (now === null || now === 'max') return false;
    const n = Number(now);
    // A pathological externally-created cap (a 4 KiB parent) is not "usable
    // confinement" — it would kill every setup instantly. Below the floor,
    // failing open is the honest outcome.
    return Number.isFinite(n) && n >= MIN_USABLE_LIMIT_BYTES && n <= limitBytes;
  };
  const tryWriteLimit = (): void => {
    try {
      io.writeFile(limitFile, desired);
    } catch (err) {
      if (!capInForce()) throw err;
      console.warn(
        `[memoryScope] could not set ${limitFile}: ${err instanceof Error ? err.message : String(err)} — ` +
          `keeping the existing ${read(limitFile)}-byte cap rather than running unconfined.`,
      );
    }
  };

  if (kind === 'v2') {
    if (current !== desired) tryWriteLimit();
    return;
  }

  // memsw is absent when the kernel was built without swap accounting; then
  // the memory limit alone is the whole story and ordering is moot.
  const memswFile = `${dir}/memory.memsw.limit_in_bytes`;
  const hasMemsw = io.exists(memswFile);
  const memswCurrent = hasMemsw ? read(memswFile) : desired;
  // Both must already hold: a scope adopted with the right memory limit but an
  // unlimited memsw would otherwise never get its swap cap repaired.
  if (current === desired && memswCurrent === desired) return;

  const writeMemsw = (): boolean => {
    if (!hasMemsw || memswCurrent === desired) return true;
    try { io.writeFile(memswFile, desired); return true; } catch { return false; }
  };
  const warnMemsw = (): void => {
    console.warn(
      `[memoryScope] could not set ${memswFile}; a build could exceed the memory cap via swap. ` +
        '(Workspaces run without swap, where this has no effect.)',
    );
  };

  if (current === desired) {
    if (!writeMemsw()) warnMemsw();
    return;
  }

  const raising = current !== null && Number(current) < limitBytes;
  if (raising) {
    // Raising memory past an unchanged, lower memsw is an EINVAL. Keep the
    // existing (lower, still-valid) cap instead of throwing.
    if (!writeMemsw()) {
      // Same rule as `tryWriteLimit`: keep the existing cap only if it is one
      // a build could actually run under. This path reached its `return`
      // without consulting `capInForce`, so a pathological pre-existing cap
      // (a 4 KiB parent someone else created) counted as confinement while
      // killing every setup instantly.
      if (!capInForce()) {
        throw new Error(
          `cannot raise ${memswFile}, and the existing ${current}-byte cap is too small to run anything under`,
        );
      }
      console.warn(
        `[memoryScope] could not raise ${memswFile}; leaving the existing ${current}-byte cap in place ` +
          'rather than running unconfined.',
      );
      return;
    }
    tryWriteLimit();
    return;
  }
  tryWriteLimit();
  if (!writeMemsw()) warnMemsw();
}

/** Ensure `dir`'s children can have a memory limit. True ⟺ they can. */
function enableMemoryDelegation(io: CgroupIo, dir: string): boolean {
  const control = `${dir}/cgroup.subtree_control`;
  try {
    if (io.readFile(control).split(/\s+/).includes('memory')) return true;
  } catch {
    return false;
  }
  try {
    io.writeFile(control, '+memory');
    return true;
  } catch {
    return false;
  }
}

/**
 * Create (or adopt) the shared `runhq` parent and cap it at `limitBytes`.
 *
 * The parent cap is what makes the budget an AGGREGATE one. Every preview
 * setup on the box — a PR preview boot, an AI-setup verify — gets its own
 * child scope, and a
 * per-child cap alone would let N concurrent runs commit N × the limit, which
 * is the same unbounded box the fix exists to prevent, just needing two builds
 * instead of one. Capping the parent bounds all of them together; the child
 * caps below it stay, so a single runaway is still attributed to its own run.
 */
function ensureParent(io: CgroupIo, kind: 'v1' | 'v2', parentDir: string, limitBytes: number, now: number): boolean {
  try {
    io.mkdir(parentDir);
    applyLimit(io, kind, parentDir, limitBytes);
  } catch {
    return false;
  }
  sweepEmptyScopesOnce(io, parentDir, now);
  if (kind === 'v1') return true;
  return enableMemoryDelegation(io, parentDir);
}

let sweptParents = new Set<string>();

/** A scope must have existed this long before the sweep will consider it dead. */
const SWEEP_MIN_AGE_MS = 5 * 60_000;

/**
 * Once per process, remove the empty scope directories previous runs left
 * behind — a scope hard-killed mid-run, or one this process refused to adopt
 * because it was still occupied at the time.
 *
 * `rmdir` on a cgroup that still has processes fails with EBUSY, so a running
 * setup is never at risk. The one window that is NOT protected that way is a
 * scope another process has just created but not yet enrolled its shell into:
 * empty, live, and removable. The age check closes it — a scope minutes old
 * cannot be one mid-creation — without needing to coordinate between
 * processes. One `readdir` per process, not per setup.
 */
function sweepEmptyScopesOnce(io: CgroupIo, parentDir: string, now: number): void {
  if (sweptParents.has(parentDir)) return;
  sweptParents.add(parentDir);
  let entries: string[] = [];
  try { entries = io.readdir(parentDir); } catch { return; }
  for (const entry of entries) {
    if (!entry.startsWith('preview-setup-')) continue;
    const dir = `${parentDir}/${entry}`;
    const mtime = io.mtimeMs(dir);
    if (mtime === null || now - mtime < SWEEP_MIN_AGE_MS) continue;
    try { io.rmdir(dir); } catch { /* occupied or already gone */ }
  }
}

/** Test seam: forget which parents have been swept. */
export function resetScopeSweepForTests(): void {
  sweptParents = new Set<string>();
}

/** Parse `key value` lines (memory.oom_control, memory.events) for one counter. */
function readCounter(io: CgroupIo, path: string, key: string): number | null {
  let text: string;
  try {
    text = io.readFile(path);
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    const [k, v] = line.trim().split(/\s+/);
    if (k === key) {
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    }
  }
  return null;
}

const UNCONFINED: MemoryScope = {
  joinPath: null,
  limitBytes: null,
  memoryKill: () => null,
  hasMember: () => false,
  release: () => {},
};

let warnedUnavailable = false;

/**
 * Create a memory-capped scope named `label`. Never throws: any problem with
 * the cgroup hierarchy yields an unconfined scope, and the caller runs its
 * command exactly as it would have without this module.
 */
export function createMemoryScope(label: string, opts: CreateMemoryScopeOptions = {}): MemoryScope {
  const io = opts.io ?? nodeIo;
  const memTotal = opts.memTotalBytes ?? os.totalmem();
  const override = opts.limitMbOverride ?? Number(process.env.RUNHQ_PREVIEW_SETUP_MEMORY_MB);
  const limitBytes = computeSetupMemoryLimitBytes(memTotal, override);
  if (limitBytes === null) return UNCONFINED;

  const name = safeSegment(label);
  const hierarchy = locateHierarchy(io, name);
  if (!hierarchy) {
    if (!warnedUnavailable) {
      warnedUnavailable = true;
      console.warn(
        '[memoryScope] no writable cgroup hierarchy — preview setup commands will run unconfined ' +
          'and a runaway build can stall this machine.',
      );
    }
    return UNCONFINED;
  }

  const { kind, parentDir, dir } = hierarchy;

  if (!ensureParent(io, kind, parentDir, limitBytes, opts.now ?? Date.now())) {
    console.warn(`[memoryScope] could not prepare ${parentDir} — running unconfined`);
    return UNCONFINED;
  }

  // A scope directory that already has processes in it belongs to a run that
  // is still going. Names carry a per-process token precisely so this cannot
  // happen, but a pid-reusing restart is exactly the kind of thing that makes
  // "cannot happen" false — and adopting a live scope would put two runs under
  // one cap, make teardown impossible, and read the other run's kill counters.
  // Stepping aside is always safe; stealing it is not.
  if (io.exists(`${dir}/cgroup.procs`)) {
    let occupants = '';
    try { occupants = io.readFile(`${dir}/cgroup.procs`).trim(); } catch { /* treat as empty */ }
    if (occupants.length > 0) {
      console.warn(`[memoryScope] ${dir} is still occupied by pid(s) ${occupants.split('\n').join(',')} — running unconfined`);
      return UNCONFINED;
    }
  }

  try {
    io.mkdir(dir);
    // A directory left behind by a hard-killed run is reused, so re-apply the
    // limit rather than trusting whatever the previous run wrote.
    applyLimit(io, kind, dir, limitBytes);
  } catch (err) {
    console.warn(
      `[memoryScope] could not create ${dir}: ${err instanceof Error ? err.message : String(err)} — ` +
        'running unconfined',
    );
    try { io.rmdir(dir); } catch { /* nothing to clean up */ }
    return UNCONFINED;
  }

  let released = false;
  const removeWithRetry = (attempt: number): void => {
    try {
      io.rmdir(dir);
    } catch (err) {
      // EBUSY: the kernel has not finished reaping the killed processes yet.
      // Nothing waits on teardown, so retry on a timer that cannot hold the
      // event loop open, and give up quietly rather than leak an error path.
      if (attempt >= 5) {
        console.warn(
          `[memoryScope] could not remove ${dir}: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
      const timer = setTimeout(() => removeWithRetry(attempt + 1), 200 * (attempt + 1));
      (timer as { unref?: () => void }).unref?.();
    }
  };

  // The cgroup path as `/proc/<pid>/cgroup` reports it: relative to the
  // hierarchy root, so without the `/sys/fs/cgroup[/memory]` mount prefix.
  const scopePath = `/${SCOPE_DIR}/${name}`;

  // What is actually in force, which is not always what we asked for: a write
  // can be refused and leave a tighter cap behind, and the shared parent's cap
  // binds too. Reporting the requested figure would quote a budget the run
  // never had — and, with a lower parent cap, would classify an own-cap kill
  // as someone else's fault.
  const readLimit = (d: string): number | null => {
    const file = kind === 'v1' ? `${d}/memory.limit_in_bytes` : `${d}/memory.max`;
    try {
      const raw = io.readFile(file).trim();
      if (raw === 'max') return null;
      const n = Number(raw);
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  };
  const effectiveLimitNow = (): number => {
    const caps = [readLimit(dir), readLimit(parentDir), limitBytes].filter((n): n is number => n !== null);
    return Math.min(...caps);
  };
  /**
   * True when this scope's own cap is looser than the shared parent's — i.e.
   * one run can exhaust the parent by itself, so a kill charged to the parent
   * is NOT evidence that a second preview was involved. Read fresh rather than
   * snapshotted at creation: another process (or an operator) can rewrite the
   * shared parent while this setup runs, and a stale snapshot would blame the
   * wrong party in either direction.
   */
  const couldExhaustParentAlone = (): boolean => {
    const scopeCap = readLimit(dir);
    const parentCap = readLimit(parentDir);
    return scopeCap !== null && parentCap !== null && scopeCap > parentCap;
  };

  return {
    joinPath: `${dir}/cgroup.procs`,
    get limitBytes(): number {
      return effectiveLimitNow();
    },
    hasMember(pid: number): boolean {
      // Read the PROCESS's own cgroup path rather than the scope's member list:
      // a command that moves itself into a cgroup below ours is still confined
      // by our cap, and a membership test that only accepts direct members
      // would report it as escaped on every run.
      try {
        return io
          .readFile(`/proc/${pid}/cgroup`)
          .split('\n')
          .some((line) => {
            // `<hierarchy-id>:<controllers>:<path>`. Only the line for the
            // controller that actually caps us counts: a process can sit in
            // `/runhq/<scope>` for `cpu` while having escaped the `memory`
            // hierarchy entirely, and that is precisely the case the caller's
            // warning exists to catch.
            const [, controllers = '', ...rest] = line.split(':');
            const path = rest.join(':');
            const relevant = kind === 'v2'
              ? controllers === ''
              : controllers.split(',').includes('memory');
            if (!relevant) return false;
            return path === scopePath || path.startsWith(`${scopePath}/`);
          });
      } catch {
        return false;
      }
    },
    memoryKill(): MemoryKill | null {
      // `own` ⟺ THIS scope's own limit was hit: v2 counts that as a `max`
      // event, v1 as a failcnt charge. A kill with neither means the parent's
      // shared budget ran out and the kernel picked a victim from here.
      if (kind === 'v2') {
        if ((readCounter(io, `${dir}/memory.events`, 'oom_kill') ?? 0) <= 0) return null;
        const ownMax = (readCounter(io, `${dir}/memory.events`, 'max') ?? 0) > 0;
        return ownMax || couldExhaustParentAlone() ? 'own' : 'shared';
      }
      // BOTH failcnts, because this module sets memsw == memory: with the two
      // caps equal the charge trips the memsw counter and `memory.failcnt`
      // stays 0, so testing memory alone reports every own-cap kill as
      // `shared` — the exact inversion this discriminator exists to avoid.
      // Measured on 6.12: own-cap kill → memory 0 / memsw 54; parent-cap kill
      // → memory 0 / memsw 0; oom_kill 1 in both.
      const readCount = (file: string): number => {
        try { return Number(io.readFile(`${dir}/${file}`).trim()) || 0; } catch { return 0; }
      };
      // A kill charged to the PARENT is only evidence of a concurrent run when
      // this scope could not have exhausted the parent by itself; blaming an
      // imaginary second preview would send the user to retry something that
      // fails again identically.
      const ownLimitHit = readCount('memory.failcnt') > 0
        || readCount('memory.memsw.failcnt') > 0
        || couldExhaustParentAlone();
      const kills = readCounter(io, `${dir}/memory.oom_control`, 'oom_kill');
      if (kills !== null) return kills > 0 ? (ownLimitHit ? 'own' : 'shared') : null;
      // Pre-4.13 kernels have no oom_kill counter, so fall back to failcnt:
      // the number of times a charge hit the limit. That is weaker — a charge
      // can hit the limit and then succeed after in-cgroup reclaim, with
      // nothing killed — so on such a kernel a run that failed for an
      // unrelated reason after ever touching the cap can carry the note
      // wrongly. Preferable to saying nothing about a run the cap did kill,
      // and unreachable on the 5.x/6.x kernels workspaces actually run.
      return ownLimitHit ? 'own' : null;
    },
    release(): void {
      if (released) return;
      released = true;
      removeWithRetry(0);
    },
  };
}

/** Human-readable form of a byte count, for user-facing failure messages. */
export function formatBytes(bytes: number): string {
  if (bytes >= GiB) {
    const gb = bytes / GiB;
    return `${Number.isInteger(gb) ? gb : gb.toFixed(1)} GB`;
  }
  return `${Math.round(bytes / MiB)} MB`;
}
