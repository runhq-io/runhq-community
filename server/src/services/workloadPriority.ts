/**
 * workloadPriority — the RunHQ server outranks the work it launches.
 *
 * ## Why this exists
 *
 * Everything on a workspace machine shares its CPUs: the server (the control
 * plane every browser tab talks to) and the workloads it starts — terminals,
 * coder CLIs and everything they run (test suites, dev servers, headless
 * browsers), preview builds. At equal priority the server's share of a busy
 * box is one runnable task among dozens.
 *
 * On an idle CPU that is harmless (see `memoryScope.ts`: CPU saturation alone
 * cost the server ~20 ms of tick lag). It stops being harmless when the host
 * caps the VM: a Fly shared-CPU machine that has spent its burst balance runs
 * at its baseline quota, ~6% of each vCPU. Measured on a live 8-vCPU workspace
 * under 9 coders' worth of work: 90% steal, load average 36, and the server's
 * `/api/init` — the call that gates opening the workspace — at 3.5–8 s, so
 * the workspace sat on "No projects yet" behind a spinner. Moving the workloads
 * into a low-weight CPU group, or nicing the server's competitors, cut that
 * to ~2 s on the same throttled box; the remainder is the quota itself.
 *
 * ## Design
 *
 * - **One shared CPU group for all workloads**, not one per launch: the point
 *   is the aggregate — however many processes the jobs fan out to, together
 *   they weigh {@link WORKLOAD_SHARE} of a single server task. Weights are
 *   work-conserving, so an idle server costs the workloads nothing.
 * - **`nice` as well**, so hosts without a writable cgroup hierarchy (macOS,
 *   hardened containers) still rank the server first, and so the kernel's
 *   nice-derived I/O priority follows suit.
 * - **The process joins itself before exec'ing the workload**, exactly as
 *   `memoryScope` does: a wrapper shell writes its own pid into the group and
 *   then `exec`s, keeping the pid. Moving the child from the parent after
 *   `spawn()` would leave a window in which it forks outside the group.
 * - **Fail open, never throw.** Missing cgroups, `sh` or `nice` only take away
 *   the corresponding layer; the command always runs.
 *
 * ## Priority classes
 *
 * Not all launched work is equal. A deploy run — its test gate and its deploy
 * command — is the work someone is waiting on, and its test suite has
 * wall-clock timeouts. In the shared workload group it was one more process
 * among every job's builds and coder CLIs, so a single concurrent Android
 * build (4 vCPUs, load ~20) stretched the server suite from ~340 s to over
 * 1000 s and failed its subprocess-heavy tests at the 5 s timeout. Measured
 * with the same 12-process background load: the two affected test files took
 * 591 s with 39 of 57 tests timing out inside `runhq-workloads`, and 27 s with
 * none failing in a group of their own weighted as {@link PRIORITY_CLASSES}
 * `deploy` is below.
 *
 * So each launch names its class, and each class is its own sibling CPU group
 * with its own aggregate weight and niceness:
 *
 *   server (nice 0, root group)  >  deploy  >  workload
 *
 * A deploy still yields to the server (half of ONE server task's weight for
 * all deploy work together), and, being work-conserving, costs jobs nothing
 * while no deploy runs.
 *
 * ## Work started by work keeps its class
 *
 * A class ranks work against the server, so it is given where the server (root
 * group, nice 0) starts work. A process already running in a class — a deploy's
 * test suite exercising code that launches workloads, a server run from a job's
 * terminal — is not the server: what it launches is part of its own work, and
 * stays in its class ({@link WorkloadPriorityHost.current}). Re-classing it
 * would move a deploy's children out of `runhq-deploys` into the jobs' shared
 * group and stack a second `nice` on top (a deploy suite at 5 put its readings
 * at 15, a job's at 19), so they wait behind every job on the box — and it
 * would let a job promote what it starts into the deploy class.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { principalFromEnv, type Principal } from './principals/Principal.js';
import { currentIsolation, noteUnisolatedLaunch } from './principals/isolationRegistry.js';

/**
 * How a launch ranks against the server and against other launches:
 * - `workload` — job and user work: terminals, coder CLIs, previews (the default).
 * - `deploy` — a deploy run's test gate and deploy command, which someone waits on.
 */
export type WorkloadPriority = 'workload' | 'deploy';

interface PriorityClass {
  /** The class's CPU group, a sibling directly under the cpu hierarchy's root. */
  group: string;
  /**
   * What ALL of the class's processes together weigh against ONE nice-0 task —
   * the server — when both want the CPU. Expressed in each hierarchy's own unit below.
   */
  share: number;
  /** The niceness the class starts at (the server runs at 0). */
  niceness: number;
}

export const PRIORITY_CLASSES: Readonly<Record<WorkloadPriority, PriorityClass>> = {
  workload: { group: 'runhq-workloads', share: 0.1, niceness: 10 },
  deploy: { group: 'runhq-deploys', share: 0.5, niceness: 5 },
};

const PRIORITIES = Object.keys(PRIORITY_CLASSES) as WorkloadPriority[];

/** The niceness every workload starts at (the server runs at 0). */
export const WORKLOAD_NICENESS = PRIORITY_CLASSES.workload.niceness;
/** cgroup v1 `cpu.shares` of a nice-0 task, and of a group by default. */
const V1_DEFAULT_SHARES = 1024;
/** cgroup v2 `cpu.weight` default. */
const V2_DEFAULT_WEIGHT = 100;

const CGROUP_ROOT = '/sys/fs/cgroup';
/** v1 cpu controller mount points, in the forms distributions use. */
const V1_CPU_MOUNTS = [`${CGROUP_ROOT}/cpu,cpuacct`, `${CGROUP_ROOT}/cpu`];

const SH_CANDIDATES = ['/bin/sh', '/usr/bin/sh'];
const NICE_CANDIDATES = ['/usr/bin/nice', '/bin/nice'];

/** The slice of filesystem behaviour this module needs; injectable for tests. */
export interface WorkloadPriorityIo {
  exists(path: string): boolean;
  /** True ⟺ `path` is a file this process may execute. */
  isExecutable(path: string): boolean;
  readFile(path: string): string;
  writeFile(path: string, data: string): void;
  mkdir(path: string): void;
  /** This process's own niceness. */
  niceness(): number;
}

const nodeIo: WorkloadPriorityIo = {
  exists: (p) => fs.existsSync(p),
  isExecutable: (p) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  },
  readFile: (p) => fs.readFileSync(p, 'utf8'),
  writeFile: (p, data) => fs.writeFileSync(p, data),
  mkdir: (p) => fs.mkdirSync(p, { recursive: true }),
  niceness: () => os.getPriority(),
};

export interface WorkloadLaunch {
  command: string;
  args: string[];
  /**
   * The environment to spawn with. Unisolated, the caller's own `env` unchanged; isolated, the principal's (its HOME,
   * tmp and socket, none of the server's secrets). Callers spawn with THIS, never with the env they passed in.
   */
  env: Record<string, string>;
}

/** What a launch may say about itself beyond command, args and env. */
export interface WorkloadOptions {
  /** Who the work belongs to. Default: the job named by `RUNHQ_JOB_ID` in `env`, else the service principal. */
  principal?: Principal;
  /** Extra `cgroup.procs` the root-side wrapper joins (a memory scope); unisolated callers enrol themselves. */
  joinCgroups?: readonly string[];
  /** The directory the work runs in (its project tree is shared with the principal's group when isolated). */
  cwd?: string;
  /**
   * Server secrets (utils/safeEnv SERVER_SECRETS) this workload is given by name when isolated — honoured for a
   * `tool` principal only (OpenClaw's ANTHROPIC_API_KEY); every other secret is still stripped.
   */
  passSecrets?: readonly string[];
  /** The class the work runs in. Default `workload`. */
  priority?: WorkloadPriority;
}

/** What this host supports, resolved once per process. */
export interface WorkloadPriorityHost {
  /** `cgroup.procs` of each class's CPU group, or null where there is none. */
  joinPaths: Record<WorkloadPriority, string | null>;
  sh: string | null;
  nice: string | null;
  /**
   * The class this process itself already runs in, or null for the server
   * (root group, nice 0). Launches from inside a class keep it: see "Work
   * started by work keeps its class" above.
   */
  current: WorkloadPriority | null;
}

const NO_GROUPS: Record<WorkloadPriority, string | null> = { workload: null, deploy: null };

/**
 * Create (or adopt) every class's CPU group. Each path is the group's
 * `cgroup.procs`, or null when this host has no hierarchy we can weight.
 */
function ensurePriorityGroups(io: WorkloadPriorityIo): Record<WorkloadPriority, string | null> {
  const each = (make: (cls: PriorityClass) => string | null) =>
    Object.fromEntries(PRIORITIES.map((p) => [p, make(PRIORITY_CLASSES[p])])) as Record<WorkloadPriority, string | null>;
  const v1Root = V1_CPU_MOUNTS.find((dir) => io.exists(`${dir}/cpu.shares`));
  if (v1Root) {
    return each((cls) => writeWeight(io, `${v1Root}/${cls.group}`, 'cpu.shares', Math.round(V1_DEFAULT_SHARES * cls.share)));
  }
  if (io.exists(`${CGROUP_ROOT}/cgroup.controllers`)) {
    // v2 only gives a child `cpu.weight` once the parent delegates `cpu` — and a
    // namespaced root holding processes refuses that (no-internal-process
    // rule). Then there is no group to be had and `nice` carries it alone.
    const control = `${CGROUP_ROOT}/cgroup.subtree_control`;
    try {
      if (!io.readFile(control).split(/\s+/).includes('cpu')) io.writeFile(control, '+cpu');
    } catch {
      return { ...NO_GROUPS };
    }
    return each((cls) => writeWeight(io, `${CGROUP_ROOT}/${cls.group}`, 'cpu.weight', Math.round(V2_DEFAULT_WEIGHT * cls.share)));
  }
  return { ...NO_GROUPS };
}

function writeWeight(io: WorkloadPriorityIo, dir: string, file: string, value: number): string | null {
  try {
    io.mkdir(dir);
    const path = `${dir}/${file}`;
    if (io.readFile(path).trim() !== String(value)) io.writeFile(path, String(value));
    return `${dir}/cgroup.procs`;
  } catch (err) {
    console.warn(
      `[workloadPriority] could not prepare ${dir}: ${err instanceof Error ? err.message : String(err)} — ` +
        'this class will be niced only',
    );
    return null;
  }
}

/** Probe what this host offers. Exported for tests; app code uses {@link asWorkload}. */
export function detectWorkloadPriorityHost(
  io: WorkloadPriorityIo = nodeIo,
  platform: NodeJS.Platform = process.platform,
): WorkloadPriorityHost {
  if (platform === 'win32') return { joinPaths: { ...NO_GROUPS }, sh: null, nice: null, current: null };
  const sh = SH_CANDIDATES.find((p) => io.isExecutable(p)) ?? null;
  const nice = NICE_CANDIDATES.find((p) => io.isExecutable(p)) ?? null;
  // Joining needs the wrapper shell; without one a group would never fill.
  const joinPaths = sh && platform === 'linux' ? ensurePriorityGroups(io) : { ...NO_GROUPS };
  return { joinPaths, sh, nice, current: currentClass(io, joinPaths, platform) };
}

/**
 * The class this process already runs in. Where the classes have CPU groups,
 * the group it is in says so; where they do not, `nice` is all a class is, so
 * a process niced at least as far as a class runs in the lowest such class.
 */
function currentClass(
  io: WorkloadPriorityIo,
  joinPaths: Record<WorkloadPriority, string | null>,
  platform: NodeJS.Platform,
): WorkloadPriority | null {
  if (PRIORITIES.some((p) => joinPaths[p])) {
    const group = platform === 'linux' ? cpuGroupOfSelf(io) : null;
    // The groups are siblings under the hierarchy's root; a container without
    // its own cgroup namespace sees that root under its own path.
    const leaf = group?.split('/').pop();
    return PRIORITIES.find((p) => joinPaths[p] && PRIORITY_CLASSES[p].group === leaf) ?? null;
  }
  let niceness: number;
  try {
    niceness = io.niceness();
  } catch {
    return null;
  }
  const niced = PRIORITIES.filter((p) => niceness >= PRIORITY_CLASSES[p].niceness);
  return niced.sort((a, b) => PRIORITY_CLASSES[b].niceness - PRIORITY_CLASSES[a].niceness)[0] ?? null;
}

/** This process's cpu cgroup path (the v1 `cpu` controller's, else the v2 unified one), or null. */
function cpuGroupOfSelf(io: WorkloadPriorityIo): string | null {
  let lines: string[];
  try {
    lines = io.readFile('/proc/self/cgroup').split('\n');
  } catch {
    return null;
  }
  const entries = lines.map((l) => l.split(':')).filter((f) => f.length >= 3);
  const v1 = entries.find(([, controllers]) => controllers.split(',').includes('cpu'));
  const v2 = entries.find(([id, controllers]) => id === '0' && controllers === '');
  const entry = v1 ?? v2;
  return entry ? entry.slice(2).join(':') : null;
}

/**
 * Where `command` would be found on `pathEnv`, as execvp would look — or null
 * when it would not be found at all.
 */
export function resolveExecutable(io: WorkloadPriorityIo, command: string, pathEnv: string | undefined): string | null {
  if (command.includes('/')) return io.isExecutable(command) ? command : null;
  for (const dir of (pathEnv ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    if (io.isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * The launch that runs `command args` as a workload on `host`. Same pid as the
 * plain launch (every layer `exec`s), so signals, reapers and `/proc` reads
 * aimed at the child still reach the workload itself.
 *
 * A command that cannot be found is launched unwrapped: spawning it then fails
 * the way it always has (`ENOENT` from spawn), rather than as a wrapper that
 * starts fine and exits 127 — callers tell "not installed" apart by that.
 */
export function workloadLaunch(
  host: WorkloadPriorityHost,
  command: string,
  args: readonly string[],
  pathEnv: string | undefined,
  io: WorkloadPriorityIo = nodeIo,
  env: Record<string, string> = {},
  priority: WorkloadPriority = 'workload',
): WorkloadLaunch {
  const unwrapped = { command, args: [...args], env };
  // Already in a class: the launch inherits its group and niceness by fork.
  if (host.current) return unwrapped;
  const joinPath = host.joinPaths[priority];
  if (!host.nice && !joinPath) return unwrapped;
  const executable = resolveExecutable(io, command, pathEnv);
  if (!executable) return unwrapped;
  const target = host.nice
    ? [host.nice, '-n', String(PRIORITY_CLASSES[priority].niceness), executable, ...args]
    : [executable, ...args];
  if (joinPath && host.sh) {
    // `$0` is the group, `"$@"` the workload. A failed join (the group removed
    // under us) must not stop the command — it runs, merely unweighted.
    return {
      command: host.sh,
      args: ['-c', 'echo $$ > "$0" 2>/dev/null; exec "$@"', joinPath, ...target],
      env,
    };
  }
  return { command: target[0], args: target.slice(1), env };
}

let host: WorkloadPriorityHost | null = null;

/**
 * Wrap a launch of user/job work so it ranks below the server. Use at the
 * point where the server starts work on someone's behalf — a terminal, a coder
 * CLI, a preview build, an agent's shell command — not for the server's own
 * short-lived housekeeping. `env` is the environment the launch will get; its
 * PATH is where the command is looked up.
 */
export function asWorkload(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  options: WorkloadOptions = {},
): WorkloadLaunch {
  host ??= detectWorkloadPriorityHost();
  const priority = options.priority ?? 'workload';
  const plainEnv = definedEntries(env);
  // Isolate jobs: while the switch is on, every workload runs as its principal's own uid,
  // through the root-side wrapper that joins the CPU group itself. Off, the launch is exactly what it always was.
  const isolation = currentIsolation();
  if (isolation?.active()) {
    return isolation.launch({
      command,
      args,
      env: plainEnv,
      principal: options.principal ?? principalFromEnv(env),
      joinCgroups: options.joinCgroups,
      cwd: options.cwd,
      // Already in a class, the wrapper (our child) inherits it: join nothing, add no niceness.
      workloadJoinPath: host.current ? null : host.joinPaths[priority],
      niceness: host.current ? 0 : PRIORITY_CLASSES[priority].niceness,
      passSecrets: options.passSecrets,
    });
  }
  // Unisolated: this runs as root. Recorded first: a root workload can leave the machine
  // in a state only a restart undoes, so private browser jobs wait for the next boot.
  const who = options.principal ?? principalFromEnv(env);
  noteUnisolatedLaunch(`${path.basename(command)} ran as root for ${who.kind === 'service' ? 'the service' : `${who.kind} ${who.id}`}`);
  return workloadLaunch(host, command, args, env.PATH, nodeIo, plainEnv, priority);
}

function definedEntries(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) out[k] = v;
  return out;
}
