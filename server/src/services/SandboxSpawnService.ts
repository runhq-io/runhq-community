import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveDenyMasks, resolveHostDenyMasks } from './sandboxDenyMasks.js';
import { coderHomeBindArgs } from './coderHome.js';
import { SERVER_SECRETS } from '../utils/safeEnv.js';
import type { SandboxBackendId } from '../edition/agentSafety.js';
import { hostProbes, selectSandboxBackend, type SandboxHostProbes, type SelectedSandboxBackend } from './sandbox/backends.js';
import type { ConfinementSpec, ImmutablePath, NetworkConfinement } from './sandbox/confinementSpec.js';
import { isWithin } from './sandbox/hostDenyPaths.js';
import { seatbeltInvocation } from './sandbox/seatbeltProfile.js';
import { standaloneScript } from './sandbox/standaloneScripts.js';

/**
 * Coder-CLI credentials made available INSIDE a confined sandbox so the coding
 * tool (codex/claude) can authenticate — the sandbox otherwise hides all of
 * HOME. This is a deliberate, owner-accepted trade-off: a tool's credentials
 * are, by construction, readable by whatever drives the tool, so a widget /
 * untrusted agent CAN read these tokens. We keep the exposure minimal and
 * tamper-proof:
 *
 * - Each credential DIR is mounted as a fresh **tmpfs** (writable but EPHEMERAL)
 *   so the tool can write its history/session state, the agent's writes never
 *   reach the owner's real dotfiles, and it cannot plant a malicious
 *   `config.toml`/hook that would execute on the owner's next (unconfined) run.
 * - Only the listed auth/config files are then **RO-bound** back in from the
 *   host — readable (the accepted exposure), never writable.
 *
 * Single-file credentials (no writable dir needed) are RO-bound directly.
 * All paths are HOME-relative and existence-gated (a missing one is skipped —
 * bwrap `--bind`/`--tmpfs` require the source/mountpoint to resolve).
 */
const CODER_CREDENTIAL_DIRS: ReadonlyArray<{ dir: string; roFiles: readonly string[] }> = [
  { dir: '.codex', roFiles: ['auth.json', 'config.toml'] },
  { dir: '.claude', roFiles: ['.credentials.json'] },
];
// NOTE: the owner's `~/.claude.json` is deliberately NOT exposed — it holds MCP
// configs / project trust / other owner state an untrusted agent must not read.
// Claude's auth is `~/.claude/.credentials.json` (above); a confined claude gets
// a fresh writable `~/.claude.json` via the per-agent coder home, not the owner's.
const CODER_CREDENTIAL_FILES: readonly string[] = [];

/**
 * Bound on the number of initialized submodule gitdirs a single strict+
 * worktree run will protect (summed across both scan roots). A repo with
 * more submodules than this is pathological — refuse to spawn rather than
 * risk silently leaving some unprotected (fail closed).
 */
const MAX_SUBMODULE_GITDIRS = 512;

/**
 * Bound on the recursion depth `collectSubmoduleGitdirs` will descend
 * (intermediate path segments + nested-submodule `modules` dirs combined).
 * A legitimate submodule tree is only ever a handful of levels deep; this
 * exists purely as a backstop against a symlink cycle or an absurdly deep
 * planted tree turning the walk into an unbounded spawn-time DoS.
 */
const MAX_SUBMODULE_DEPTH = 64;

/**
 * Enumerate initialized submodule gitdirs reachable under `root` (a git
 * "modules" directory, e.g. `<worktree-gitdir>/modules` or
 * `<projectFolder>/.git/modules`). A directory is a submodule gitdir iff it
 * directly contains a regular file named `config` — the same shape as the
 * top-level worktree gitdir this function's caller already protects.
 *
 * Recurses in two ways:
 *  - Into non-gitdir intermediate directories, to handle multi-segment
 *    submodule paths: git stores the gitdir for a submodule at path `a/b`
 *    under `modules/a/b`, where `modules/a` itself has no `config` and is
 *    just a path segment.
 *  - Into `<gitdir>/modules` of every gitdir found, to pick up NESTED
 *    submodules (a submodule that itself has submodules).
 *
 * `root` and every `modules` location scanned here are RW-writable by the
 * confined coder and, when no submodule is initialized, simply ABSENT — so a
 * prior (or concurrent) session can plant `ln -s / <root>` before this walk
 * ever runs. Followed naively, that turns any host directory containing a
 * file literally named `config` (e.g. `~/.ssh/config`) into a "submodule
 * gitdir" that gets bind-mounted RW into the sandbox, and turns the walk
 * itself into an unbounded traversal of the host filesystem. This function
 * is therefore symlink-safe, containment-checked, and bounded IN-WALK (not
 * just via the caller's post-walk count check):
 *  - `root` and every directory descended into must be a real (non-symlink)
 *    directory, and its realpath must stay within `root`'s realpath.
 *  - Depth is capped at `MAX_SUBMODULE_DEPTH` and the gitdir count is capped
 *    at `MAX_SUBMODULE_GITDIRS`, both enforced DURING the walk so a
 *    malicious tree can't be fully traversed before the cap is noticed.
 *  - Any violation (symlinked dir, escaped containment, depth/count
 *    overflow, or an unreadable directory) fails closed by throwing
 *    `SandboxUnavailableError` — a legit, untampered submodule tree never
 *    hits any of these, so the happy path is unaffected.
 */
function collectSubmoduleGitdirs(root: string, projectId: string): string[] {
  const fail = (): never => {
    throw new SandboxUnavailableError(projectId);
  };

  /** lstat a path that MUST already exist; any failure (incl. ENOENT — a
   * TOCTOU race with the caller's existsSync) fails closed. */
  const lstatMustExist = (p: string): fs.Stats => {
    try {
      return fs.lstatSync(p);
    } catch {
      return fail();
    }
  };

  /** lstat a path that is legitimately OPTIONAL (a nested `modules` dir need
   * not exist). ENOENT means "not present, skip"; any other error (e.g. a
   * symlink cycle, EACCES) fails closed rather than being silently skipped. */
  const lstatIfExists = (p: string): fs.Stats | null => {
    try {
      return fs.lstatSync(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      return fail();
    }
  };

  const requireRealDir = (p: string, stat: fs.Stats): void => {
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail();
  };

  const rootStat = lstatMustExist(root);
  requireRealDir(root, rootStat);
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    return fail();
  }
  const isContained = (real: string): boolean =>
    real === rootReal || real.startsWith(rootReal + path.sep);

  const result: string[] = [];

  const visit = (dir: string, depth: number): void => {
    if (depth > MAX_SUBMODULE_DEPTH) fail();
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return fail();
    }
    for (const entry of entries) {
      // Dirent.isDirectory()/isSymbolicLink() reflect the entry itself
      // (without following the link for a symlink-to-dir, isDirectory() is
      // false); require both so a symlinked directory is never descended
      // into no matter how the platform reports it.
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const child = path.join(dir, entry.name);
      const childStat = lstatMustExist(child);
      requireRealDir(child, childStat);
      let childReal: string;
      try {
        childReal = fs.realpathSync(child);
      } catch {
        return fail();
      }
      if (!isContained(childReal)) fail();

      // lstat (NEVER follow a symlink): the coder-writable `modules` tree
      // persists across sessions, so a prior session could have planted
      // `config` here as a symlink to an arbitrary host file (e.g.
      // `~/.ssh/id_rsa`). `statSync` FOLLOWS the link, so `isFile()` would
      // read true for the SYMLINK'S TARGET, misclassifying this dir as a
      // gitdir and causing its `config` to be RO-bound below — mounting the
      // real host file readable inside the sandbox. `lstatSync` reflects the
      // link itself, so `isFile()` is false for a symlink: the dir is simply
      // NOT classified a gitdir (skipped, not thrown — a symlinked `config`
      // is indistinguishable from "no config here", and throwing would hand
      // the coder a spawn-refusal oracle for "does this host path exist").
      let isGitdir = false;
      try {
        isGitdir = fs.lstatSync(path.join(child, 'config')).isFile();
      } catch {
        isGitdir = false;
      }
      if (isGitdir) {
        result.push(child);
        if (result.length > MAX_SUBMODULE_GITDIRS) fail();
        const nestedModules = path.join(child, 'modules');
        const nestedStat = lstatIfExists(nestedModules);
        if (nestedStat) {
          requireRealDir(nestedModules, nestedStat);
          let nestedReal: string;
          try {
            nestedReal = fs.realpathSync(nestedModules);
          } catch {
            return fail();
          }
          if (!isContained(nestedReal)) fail();
          visit(nestedModules, depth + 1);
        }
      } else {
        visit(child, depth + 1);
      }
    }
  };
  visit(root, 0);
  return result;
}

/**
 * Minimal git-config-format reader for a single `section.key` value. Used
 * ONLY to read `core.worktree` out of a submodule gitdir's `config` (a file
 * git itself writes in the plain, unquoted form seen in every empirical
 * check against real `git submodule update --init` output). This is
 * deliberately not a full INI parser — git's real config grammar supports
 * line continuations, subsections, and escape sequences this doesn't handle.
 * That's an acceptable, narrow scope here: this function's caller treats
 * "value not found / doesn't parse" as `null` and falls back to skipping the
 * submodule's gitlink freeze (a legitimate, safe outcome per the "working
 * tree not checked out" edge case) rather than trusting a misparsed value.
 */
function parseGitConfigValue(content: string, section: string, key: string): string | null {
  const sectionRe = /^\[([A-Za-z0-9.-]+)(?:\s+"(?:[^"\\]|\\.)*")?\]$/;
  let current: string | null = null;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sectionMatch = line.match(sectionRe);
    if (sectionMatch) {
      current = sectionMatch[1].toLowerCase();
      continue;
    }
    if (current !== section) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const lineKey = line.slice(0, eq).trim().toLowerCase();
    if (lineKey !== key) continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1).replace(/\\(.)/g, '$1');
    }
    return value;
  }
  return null;
}

/**
 * Order comparator: shallowest path (fewest segments) first. Used to bind
 * ancestor-chain mountpoints parent-before-child, both for the gitdir
 * ancestor chain and the working-tree ancestor chain below — a child bind
 * only nests safely inside an already-established parent mountpoint.
 */
function byPathDepth(a: string, b: string): number {
  return a.split(path.sep).length - b.split(path.sep).length;
}

/**
 * Round-20 fix: enumerate every directory segment strictly between `root`
 * (already frozen as its own mountpoint by the caller — the worktree bind
 * itself) and `leaf` (inclusive), shortest-path-first, so the caller can bind
 * each as its own RW bwrap mountpoint.
 *
 * Rationale (closes the multi-segment ancestor-swap class one level deeper
 * than round-19): round-19 binds the LEAF submodule working-tree dir as a
 * mountpoint, but for a multi-segment submodule path (e.g. `vendor/foo`) the
 * INTERMEDIATE directory `<worktree>/vendor` is a plain, renameable RW
 * directory — a mountpoint only protects its OWN dentry (the same round-14
 * lesson already applied to the gitdir ancestor chain below). A confined
 * coder does `mv vendor vendor.bak` (dragging the leaf submount along
 * intact, satisfying the rename since `vendor` itself isn't a mountpoint),
 * then `mkdir -p vendor/foo` + writes a fresh, fully attacker-controlled
 * `vendor/foo/.git` — never touching the frozen leaf at all. Freezing every
 * intermediate segment (not just the leaf) closes this: `mv vendor
 * vendor.bak` now fails (EBUSY) because `vendor` is itself a mountpoint.
 *
 * `leaf` is always produced via `fs.realpathSync` by the caller, so by
 * construction none of its path components are symlinks — but this walk
 * re-verifies every segment with `lstat` anyway (never trust a prior
 * resolution against a concurrently-mutable RW tree) and fails closed
 * (`SandboxUnavailableError`) on a symlink or non-directory, matching
 * `collectSubmoduleGitdirs`'s enumerator discipline. `leaf` must be
 * contained within `root` (it always is, by construction of the caller — the
 * working tree is validated to resolve inside the worktree root before this
 * is ever called) — re-checked here as a defense-in-depth containment
 * guard, consistent with the rest of this file's fail-closed posture.
 */
function ancestorSegmentsBelow(root: string, leaf: string, projectId: string): string[] {
  if (leaf === root) return [];
  if (!leaf.startsWith(root + path.sep)) {
    throw new SandboxUnavailableError(projectId);
  }
  const rel = path.relative(root, leaf);
  const segments: string[] = [];
  let acc = root;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    acc = path.join(acc, segment);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(acc);
    } catch {
      throw new SandboxUnavailableError(projectId);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new SandboxUnavailableError(projectId);
    }
    segments.push(acc);
  }
  return segments;
}

export interface SandboxAllowlistEntry {
  hostPath: string;
  sandboxPath: string;
  mode: 'ro' | 'rw';
  tier: 2 | 3;
}

export interface ProjectSandboxState {
  projectId: string;
  enabled: boolean;
  trusted: boolean;
  projectFolder: string;
  allowlist: SandboxAllowlistEntry[];
  /** Untrusted (widget-origin) run: confine unconditionally + mask deniedGlobs + fail closed. */
  strict?: boolean;
  /** Deny-glob patterns (relative to projectFolder/worktree) to mask in strict mode. */
  deniedGlobs?: string[];
  /**
   * The run's network. Absent = the host's network (today's behaviour). Set
   * by the sandbox-params resolver from the edition's EgressPolicy
   * (sandboxParamsResolver.ts): 'proxy' confines egress to the allowlist proxy.
   */
  network?: NetworkConfinement;
}

export interface WrapInput {
  state: ProjectSandboxState;
  command: string;
  commandArgs: string[];
  cwd?: string;
  worktreePath?: string;
  sessionDir?: string;
  scrollbackDir?: string;
  /**
   * Server-private dir holding the transient env files `injectEnv` stages so
   * secret values never have to be typed into the PTY. The shell must be able
   * to `source` them, and a sandboxed shell gets `--tmpfs /tmp` (a private,
   * empty /tmp), so this has to be bound explicitly. Deliberately NOT the
   * agent's session dir — that one is exposed over the agent-files HTTP API.
   */
  envDir?: string;
  /**
   * Persistent per-agent coder HOME (`<dataDir>/coder-homes/<agentId>`, already
   * created + seeded by the caller). When set, the coder's `~/.codex`/`~/.claude`
   * are bound to it (RW, persistent), holding a live copy of the owner's sign-in
   * — so sessions survive restart and a token refresh reaches a running coder. When absent, a throwaway tmpfs is used instead
   * (ephemeral; login works but native resume won't survive the PTY).
   */
  coderHomeDir?: string;
  /**
   * The HOME the sandboxed process sees. Default: the server's own (`$HOME`, `/root`). An isolated launch
   * passes the principal's, so the coder home is bound where the CLIs will look.
   */
  home?: string;
}

export interface WrapOutput {
  command: string;
  args: string[];
}

/**
 * The confinement this host provides: a bubblewrap mode, Seatbelt (macOS),
 * a confirmed RunHQ Community container, or none.
 */
export type SandboxMode = 'userns' | 'root-nouserns' | 'seatbelt' | 'container' | 'none';

/** Probes which bwrap invocation mode works on this host. Cached once. */
export type BwrapProbe = () => 'userns' | 'root-nouserns' | 'none';

/**
 * Detect the strongest working bwrap mode.
 * - `userns`: unprivileged user namespaces work (`--unshare-user`).
 * - `root-nouserns`: userns unavailable, but the process is root so bind mounts
 *   still work without `--unshare-user` (Fly Machines with userns disabled).
 * - `none`: bwrap cannot confine at all.
 */
function probeBwrapMode(): 'userns' | 'root-nouserns' | 'none' {
  const tryArgs = (ns: string[]): boolean => {
    try {
      const res = spawnSync('bwrap', [...ns, '--ro-bind', '/', '/', '--', '/bin/true'], {
        timeout: 5000, stdio: 'ignore',
      });
      return res.status === 0;
    } catch {
      return false;
    }
  };
  if (tryArgs(['--unshare-user'])) return 'userns';
  if (tryArgs(['--unshare-pid'])) return 'root-nouserns';
  return 'none';
}

/** Thrown when a strict (untrusted) run cannot be confined and must be refused. */
export class SandboxUnavailableError extends Error {
  /**
   * `reason` distinguishes the two fail-closed cases, which have very different
   * audiences:
   *  - `'untrusted'` (default): a widget-origin agent can't be confined. An admin
   *    problem; the user sees `SANDBOX_REFUSAL_MESSAGE`.
   *  - `'sandbox-enabled'`: the project's Filesystem Sandbox is ON but this host
   *    cannot confine. The owner can act on this directly, so say how.
   */
  constructor(
    public readonly projectId: string,
    public readonly reason: 'untrusted' | 'sandbox-enabled' = 'untrusted',
  ) {
    super(
      reason === 'sandbox-enabled'
        ? `Filesystem Sandbox is enabled for project ${projectId}, but this host cannot ` +
            `confine processes (bubblewrap unavailable). Refusing to run unconfined — ` +
            `install bubblewrap, or mark the project "Trusted" to opt out of the sandbox.`
        : `Secure sandbox unavailable for project ${projectId}; refusing to spawn an ` +
            `untrusted (widget-origin) agent unconfined.`,
    );
    this.name = 'SandboxUnavailableError';
  }
}

/**
 * User-facing refusal text posted to the job's chat when a `SandboxUnavailableError`
 * is caught at a spawn call site (WidgetCoderLauncher, the live-coder delivery
 * path). Shared so both callers show the exact same wording.
 */
export const SANDBOX_REFUSAL_MESSAGE =
  "⛔ Agent can't start — secure workspace isolation is unavailable on this server, " +
  "so an externally-submitted ticket can't be run safely. An admin needs to resolve " +
  'this before this ticket can proceed.';

/**
 * What an edition configures about confinement (from its AgentSafetyPolicy —
 * the composition root passes these; the defaults are Cloud's behaviour from
 * before the policy existed).
 */
export interface SandboxSpawnOptions {
  /** Backends accepted, strongest first (SandboxPolicy.backends). Default: bubblewrap only. */
  backends?: readonly SandboxBackendId[];
  /** Host probes override (tests). The bubblewrap probe is the constructor's `probe`. */
  hostProbes?: Partial<Omit<SandboxHostProbes, 'bwrapMode'>>;
  /**
   * Absolute host paths no confined run may read (sandbox/hostDenyPaths.ts):
   * masked wherever a bound tree contains them, and never bound in through
   * the project allowlist. Default: none.
   */
  hostDenyPaths?: readonly string[];
  /**
   * 'readonly': a run with a job worktree sees the project's main checkout
   * read-only (its own worktree, and git's object store, stay writable).
   * Default 'readwrite'.
   */
  projectCheckout?: 'readonly' | 'readwrite';
  /** The `node` that runs the network bridge and helper scripts inside a sandbox. Default: this process's. */
  nodePath?: string;
  /**
   * Single files bound read-only into every bubblewrap run, with `nodePath`
   * — RunHQ's in-sandbox helpers, e.g. the coder approval-gate hook
   * (agentSafety/standalone/claudeGateHook.mts) its `--settings` names.
   */
  helperFiles?: readonly string[];
}

export class SandboxSpawnService {
  private readonly probe: BwrapProbe;
  private _backend: SelectedSandboxBackend | null = null;
  private warned = false;
  private readonly options: SandboxSpawnOptions;

  constructor(
    probe: BwrapProbe = probeBwrapMode,
    private readonly runtimeBinds: string[] = [],
    options: SandboxSpawnOptions = {},
  ) {
    this.probe = probe;
    this.options = options;
  }

  /** The backend confining runs on this host (or why none can). Probed once and cached. */
  backend(): SelectedSandboxBackend {
    if (this._backend === null) {
      const preference = this.options.backends ?? ['bubblewrap'];
      this._backend = selectSandboxBackend(preference, { ...hostProbes(this.probe), ...this.options.hostProbes, bwrapMode: this.probe });
    }
    return this._backend;
  }

  /**
   * Whether a wrapped run is confined AWAY FROM THIS SERVER: its data dir
   * (owner token, DB, secrets), other projects, the deny-masked paths and
   * egress. Bubblewrap and Seatbelt enforce the confinement spec; a container
   * boundary does not — it protects the host from everything in the
   * container, including the server itself, so a run "inside" it still reads
   * what the server reads. Only a run that confines the agent may unlock what
   * the policy reserves for confined runs (the coder CLIs' bypass modes).
   */
  confinesAgents(): boolean {
    const b = this.backend();
    return b.backend === 'bubblewrap' || b.backend === 'seatbelt';
  }

  /** The confinement mode available on this host. Probed once and cached. */
  mode(): SandboxMode {
    const b = this.backend();
    if (b.backend === 'bubblewrap') return b.bwrapMode;
    if (b.backend === 'seatbelt' || b.backend === 'container') return b.backend;
    return 'none';
  }

  private warnOnce(): void {
    if (this.warned) return;
    this.warned = true;
    const b = this.backend();
    console.error(
      '[SandboxSpawnService] no sandbox can confine on this host' +
        (b.backend === null && b.reasons.length ? ` (${b.reasons.join('; ')})` : '') +
        '. Projects that must run confined now REFUSE to spawn rather than run unconfined. ' +
        'Install bubblewrap, or mark the project "Trusted" to opt out of the sandbox.',
    );
  }

  wrapCommand(input: WrapInput): WrapOutput {
    const { state } = input;
    const strict = state.strict === true;

    if (strict) {
      // Untrusted run: confine unconditionally (ignore enabled/trusted) or refuse.
      if (!state.projectFolder) throw new SandboxUnavailableError(state.projectId);
      const b = this.backend();
      if (b.backend === 'bubblewrap') return this.buildBwrapInvocation(input, b.bwrapMode);
      if (b.backend === 'seatbelt') return this.buildSeatbeltInvocation(input);
      // A container boundary protects the HOST, not this server's own data and
      // other projects inside the container — not enough for an untrusted run,
      // which must be confined to its worktree.
      throw new SandboxUnavailableError(state.projectId);
    }

    if (!state.enabled || state.trusted) {
      return { command: input.command, args: input.commandArgs };
    }

    // The sandbox is ENABLED for this project. It used to fall back to an
    // UNSANDBOXED spawn here (one console.error, nothing user-visible) whenever
    // bwrap couldn't confine — so the settings UI showed a ticked "Enable sandbox"
    // box while delivering no protection at all.
    //
    // That is not survivable now: the git-control protections in
    // `buildBwrapInvocation` are what stop in-sandbox code planting a hook or an
    // exec directive that the server later runs as host root. A silent fallback
    // doesn't just weaken the sandbox, it reopens that escalation entirely. An
    // enabled sandbox that cannot confine must FAIL CLOSED — the user's escape
    // hatch is the explicit "Trusted project" toggle, which is a decision, not an
    // accident.
    if (!state.projectFolder) throw new SandboxUnavailableError(state.projectId, 'sandbox-enabled');
    const b = this.backend();
    switch (b.backend) {
      case 'bubblewrap':
        return this.buildBwrapInvocation(input, b.bwrapMode);
      case 'seatbelt':
        return this.buildSeatbeltInvocation(input);
      case 'container':
        return this.buildContainerInvocation(input);
      default:
        this.warnOnce();
        throw new SandboxUnavailableError(state.projectId, 'sandbox-enabled');
    }
  }

  /**
   * RO-bind a git control FILE at `p` WITHOUT ever following a symlink.
   *
   * The trees this guards are RW-writable by in-sandbox code and PERSIST across
   * sessions, so any of these control paths could have been replanted by a PRIOR
   * session as a symlink to an arbitrary host file (e.g. `~/.ssh/id_rsa`, a server
   * `.env`). A plain `existsSync` + `--ro-bind` / `--ro-bind-try` FOLLOWS the link
   * and mounts the REAL host target readable inside the sandbox — arbitrary
   * host-file disclosure. `lstat` never follows, so a SYMLINK (or any other
   * non-regular type) is ALWAYS fail-closed:
   *  - regular file  -> the legitimate, untampered case; RO-bind it.
   *  - symlink/other -> tampering; throw rather than bind whatever it resolves to.
   *  - absent        -> caller-chosen policy:
   *    `'mask'` RO-binds `/dev/null` over the path so it can never be CREATED
   *    either — in-sandbox code can otherwise delete then recreate an exec-relevant
   *    control file to inject a hostile directive that a later host-side git op runs
   *    unsandboxed.
   *    `'try'` emits `--ro-bind-try` — for paths where absence is normal and NOT
   *    itself exec-relevant (the lstat above already ruled out a symlink).
   *    `'skip'` leaves an absent path unbound — for optional overlay files
   *    (`commondir`/`gitdir`) where a missing overlay is not itself a hazard.
   */
  private roBindControlFile(
    args: string[],
    projectId: string,
    p: string,
    onAbsent: 'mask' | 'try' | 'skip',
  ): void {
    let stat: fs.Stats | null;
    try {
      stat = fs.lstatSync(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        throw new SandboxUnavailableError(projectId);
      }
      stat = null;
    }
    if (stat === null) {
      if (onAbsent === 'mask') args.push('--ro-bind', '/dev/null', p);
      else if (onAbsent === 'try') args.push('--ro-bind-try', p, p);
      return;
    }
    if (!stat.isFile()) {
      throw new SandboxUnavailableError(projectId);
    }
    args.push(onAbsent === 'skip' ? '--ro-bind-try' : '--ro-bind', p, p);
  }

  /**
   * Make a git dir's EXEC-RELEVANT control surface immutable from inside the
   * sandbox. Shared by the strict (untrusted worktree) and non-strict (ordinary
   * project sandbox) paths — the escalation is identical in both:
   *
   *   in-sandbox code plants a hook / an exec directive -> a LATER HOST-SIDE git
   *   op (WorktreeManager.pullBase's fetch/checkout/merge, the PR-preflight
   *   commit, ProjectRepoService's status/sync) executes it UNSANDBOXED, as root,
   *   in the server process.
   *
   * Two surfaces, and both are needed:
   *  - `hooks/` is shadowed with an ephemeral tmpfs. In-sandbox git still works (an
   *    empty hooks dir just means no hooks run for its own ops), but any hook it
   *    writes dies with the sandbox and never reaches the real shared `hooks/`.
   *  - `config` + `config.worktree` are masked immutably EVEN WHEN ABSENT. Config is
   *    where git reads command-EXECUTION directives (`core.hooksPath`,
   *    `core.fsmonitor`, `core.sshCommand`, `core.pager`, `alias.*`), and it is also
   *    the ONLY place the commands behind arbitrary-named `filter.<n>.clean` /
   *    `merge.<n>.driver` drivers can be defined — a `.gitattributes` entry naming a
   *    driver is INERT without a config-side definition. That is precisely why
   *    consumer-side `-c` overrides cannot stand alone (they cannot enumerate
   *    arbitrary names) and why freezing config here is the complete half of the fix.
   *
   * Binding a mountpoint inside the git dir also makes the git dir itself
   * un-renameable (rename() over a dir holding a submount -> EBUSY), which blocks the
   * `mv .git .git.bak && mkdir .git` substitution.
   *
   * Caller MUST have already bound `gitDir` (or an ancestor) — these overlay it.
   */
  private appendRepoControlBinds(args: string[], projectId: string, gitDir: string): void {
    args.push('--tmpfs', path.join(gitDir, 'hooks'));
    this.roBindControlFile(args, projectId, path.join(gitDir, 'config'), 'mask');
    this.roBindControlFile(args, projectId, path.join(gitDir, 'config.worktree'), 'mask');
    this.freezeCommondir(args, projectId, gitDir);
  }

  /**
   * Freeze `<gitDir>/commondir` so in-sandbox code can't redirect git's
   * `GIT_COMMON_DIR`. Git reads `commondir` UNCONDITIONALLY (even in a main repo,
   * where it's normally absent) and relocates where it loads config — and the
   * arbitrary-named `filter.<n>.clean` / `merge.<n>.driver` commands — from. So a
   * planted `commondir` bypasses the `config` mask entirely, and the consumer-side
   * `-c` overrides cannot enumerate the arbitrary driver name to neutralise it
   * (verified: the payload fires as host root through a planted commondir despite
   * `-c core.fsmonitor=false` etc). This is the round-18 class, on the top-level
   * `.git` rather than a worktree/submodule gitdir.
   *
   * `commondir` cannot be masked the way `config` is: `--ro-bind /dev/null` (or any
   * bind whose target bwrap has to CREATE) leaves an EMPTY placeholder file on the
   * host `.git` after the namespace tears down, and an empty `commondir` is FATAL to
   * every later host-side git op ("failed to read commondir"). So the RO-bind needs
   * a pre-existing, VALID host target: `.` — which resolves the common dir to the
   * gitdir itself, a semantic no-op for a real repo (verified: `git-common-dir`,
   * worktree detection, status, commit all unchanged). Writing it also NEUTRALISES a
   * commondir a prior session may have planted. Fail closed if we can't establish it.
   */
  private freezeCommondir(args: string[], projectId: string, gitDir: string): void {
    const p = path.join(gitDir, 'commondir');
    let stat: fs.Stats | null;
    try {
      stat = fs.lstatSync(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw new SandboxUnavailableError(projectId);
      stat = null;
    }
    // A symlink (or any non-regular type) standing in for commondir is tampering —
    // never follow it, and don't overwrite through it. Refuse.
    if (stat && !stat.isFile()) throw new SandboxUnavailableError(projectId);

    const current = stat ? fs.readFileSync(p, 'utf8').trim() : null;
    if (current !== '.') {
      // Atomic publish: a concurrent HOST-side git op reads `commondir`
      // unconditionally, so a bare `writeFileSync` would expose a transient
      // empty/partial file ("failed to read commondir"). Write a sibling temp file
      // and rename() it into place — rename is atomic within the dir, so git ever
      // sees either the old valid content or the new '.'.
      const tmp = `${p}.runhq-${process.pid}.tmp`;
      try {
        fs.writeFileSync(tmp, '.\n');
        fs.renameSync(tmp, p);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* best-effort temp cleanup */ }
        const code = (e as NodeJS.ErrnoException)?.code;
        // We run as ROOT. If root can't write here because the tree is read-only or
        // permission-denied, the confined coder — same filesystem, same-or-less
        // privilege — can't create/redirect `commondir` either, so there is nothing
        // to freeze: proceed unfrozen rather than brick a legitimate read-only-`.git`
        // project. Any OTHER failure (ENOSPC, EDQUOT, …) leaves the write surface
        // potentially coder-writable, so fail closed.
        if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') return;
        throw new SandboxUnavailableError(projectId);
      }
    }
    args.push('--ro-bind', p, p);
  }

  /**
   * Freeze a per-linked-worktree gitdir (`<repo>/.git/worktrees/<name>`) in a tree
   * that is bound RW. Host git ops run IN these worktrees (WorktreeManager.commit's
   * `add -A`/`commit`), so the dir must stay writable for index/logs/HEAD — but its
   * REDIRECTION + EXEC control files must not be. Binds the dir as a mountpoint
   * (blocks the `mv gitdir gitdir.bak && mkdir gitdir` swap), then RO-overlays:
   *  - `config` / `config.worktree` — masked immutably even when absent (exec directives);
   *  - `commondir` / `gitdir` — the redirection primitives. `git` reads `commondir`
   *    UNCONDITIONALLY to relocate where it reads config from, so an overwritable
   *    `commondir` defeats the config mask entirely (the round-18 RCE class). RO-bound
   *    when present (always, for a real worktree); left unbound when absent ('skip'),
   *    because /dev/null-masking a present-but-empty commondir breaks git.
   * lstat-never-follow throughout; a symlinked control file fails closed.
   */
  private appendWorktreeGitdirControlBinds(args: string[], projectId: string, gitdir: string): void {
    args.push('--bind', gitdir, gitdir);
    args.push('--tmpfs', path.join(gitdir, 'hooks'));
    this.roBindControlFile(args, projectId, path.join(gitdir, 'config'), 'mask');
    this.roBindControlFile(args, projectId, path.join(gitdir, 'config.worktree'), 'mask');
    this.roBindControlFile(args, projectId, path.join(gitdir, 'commondir'), 'skip');
    this.roBindControlFile(args, projectId, path.join(gitdir, 'gitdir'), 'skip');
  }

  /**
   * Freeze every submodule gitdir reachable from a bound project tree so that
   * in-sandbox code cannot turn one into a host-root code-exec vector.
   *
   * SHARED by the strict (untrusted worktree) and non-strict (ordinary project
   * sandbox) paths — the escalation is identical: a submodule gitdir is a FULL
   * control dir (its own config/hooks/commondir), and a superproject-level host
   * git op (`git status`, `git add -A`) walks it. RO-binding the gitdir in full
   * (not just masking `config`) is what closes the round-18 commondir-redirect
   * RCE — `commondir` is normally ABSENT and freely creatable in an RW-bound
   * gitdir, and git reads `<gitdir>/commondir` UNCONDITIONALLY to relocate where
   * it reads config/filter drivers from, which no consumer-side `-c` override can
   * enumerate. `freezeSubmoduleWorkingTreeGitlink` closes the round-19 sibling
   * (repointing `<sub>/.git` at an attacker gitdir).
   *
   * `worktreeRealRoot` is the realpath of the bound working-tree root that a
   * submodule's `core.worktree` must resolve under (the strict worktree, or the
   * whole project folder for non-strict).
   */
  private appendSubmoduleGitdirBinds(
    args: string[],
    projectId: string,
    submoduleGitdirsByRoot: Map<string, string[]>,
    worktreeRealRoot: string,
  ): void {
    // Round-19 fix (closes a PROVEN unsandboxed-RCE): round-18 RO-binds
    // each submodule GITDIR in full, but the submodule's WORKING-TREE
    // gitlink file — `<worktree-dir>/.git`, a small text file `gitdir:
    // <path-to-sm-gitdir>` — lives inside the RW worktree and was left
    // completely untouched. A confined coder overwrites it directly
    // (`printf 'gitdir: %s\n' "$PWD/.attacker-gitdir" > sm/.git`),
    // repointing the initialized submodule at a fully coder-controlled
    // gitdir anywhere under the RW worktree — never touching the now-RO
    // real gitdir at all. A later HOST-side git op that walks submodules
    // (`git status --porcelain`, `git add -A`, PR-preflight commit)
    // resolves the submodule via THIS gitlink and reads config/hooks from
    // the attacker location instead — the same escalation class as the
    // commondir-redirect (round 18), reached from the other end of the
    // mutual gitdir<->worktree link.
    //
    // The only pointer FROM a submodule gitdir TO its working tree is
    // `core.worktree` in the gitdir's `config` (relative to the gitdir) —
    // confirmed empirically against real `git submodule update --init`
    // output; a non-worktree submodule gitdir has no `gitdir` back-pointer
    // file (that only exists for LINKED WORKTREE gitdirs, i.e. the
    // top-level case handled above). Resolve it, validate mutually (the
    // resolved working tree must stay inside this worktree; the gitlink
    // must be a plain regular file, never a symlink; and it must point
    // straight back at THIS gitdir — anything else fails closed), then
    // freeze it: RO-bind the gitlink file so it can't be rewritten, AND
    // RW-bind the working-tree DIRECTORY itself as a mountpoint first —
    // empirically verified (raw bwrap probe) that without also binding the
    // directory, a confined coder can `mv sm sm.bak` (the RO submount on
    // `sm/.git` follows the rename, so the ORIGINAL gitlink survives
    // unharmed under `sm.bak`) and then `mkdir sm` + write a fresh,
    // completely attacker-controlled `sm/.git` — a full bypass of the
    // file-level RO bind alone. Binding the directory as its own
    // mountpoint FIRST makes it (and its ancestors) un-renameable
    // (EBUSY), closing that gap.
    //
    // Round-20 fix: these are collected here (not bound immediately) so
    // that (a) intermediate ancestor segments for a MULTI-SEGMENT
    // submodule path (e.g. `vendor/foo`) can be frozen too — see
    // `ancestorSegmentsBelow` above — and (b) segments shared across
    // multiple submodules (e.g. `vendor/foo` and `vendor/bar` both under
    // `vendor`) are bound exactly once. Emitted, shortest-path-first, once
    // every gitdir across both scan roots has been processed.
    const workingTreeMountDirs = new Set<string>();
    const workingTreeGitlinkBinds = new Set<string>();
    const freezeSubmoduleWorkingTreeGitlink = (gitdir: string): void => {
      let configContent: string;
      try {
        configContent = fs.readFileSync(path.join(gitdir, 'config'), 'utf8');
      } catch {
        throw new SandboxUnavailableError(projectId);
      }
      const coreWorktree = parseGitConfigValue(configContent, 'core', 'worktree');
      if (coreWorktree === null) return; // no working tree recorded for this gitdir — nothing to freeze

      const workTreeLexical = path.resolve(gitdir, coreWorktree);
      let workTreeReal: string;
      try {
        workTreeReal = fs.realpathSync(workTreeLexical);
      } catch {
        return; // working tree not checked out — not an exec surface via a gitlink
      }
      if (workTreeReal !== worktreeRealRoot && !workTreeReal.startsWith(worktreeRealRoot + path.sep)) {
        // core.worktree resolves OUTSIDE this worktree. This is the EXPECTED,
        // legitimate shape for a submodule gitdir enumerated from the shared
        // `<projectFolder>/.git/modules` scan root (as opposed to the
        // per-worktree `<gitdirPath>/modules` root): `git submodule add` run
        // against the MAIN checkout initializes that submodule's OWN gitdir
        // there, with `core.worktree` pointing at `<projectFolder>/<sub>` —
        // confirmed empirically (real git 2.39.5) to coexist alongside a
        // SEPARATE per-worktree gitdir (under `gitdirPath/modules`) created
        // by `git submodule update --init` run from the worktree, each with
        // its own independent `core.worktree`. `<projectFolder>/<sub>` is
        // never bound into a strict+worktree sandbox at all (only
        // `worktreePath` and `<projectFolder>/.git` are) — so its `.git`
        // gitlink is completely unreachable by the confined coder in THIS
        // run regardless of what `core.worktree` claims, and there is
        // nothing here to freeze or to be suspicious of. Skip rather than
        // throw: throwing would turn an ordinary repo (submodule
        // initialized in both the main checkout and a linked worktree,
        // exactly what round-18's existing dual-root scan already handles)
        // into one that can never spawn a confined session — a functional
        // regression this fix must not introduce.
        return;
      }
      // Round-20 fix: reject symlink indirection along `core.worktree`'s OWN
      // resolution, the same way the gitlink's target resolution and the
      // top-level worktree `.git` link are rejected elsewhere in this file —
      // if the lexical (string-join, never-follow) and realpath (follows
      // every symlink) resolutions differ, some path component between the
      // gitdir and its working tree is a symlink. This matters specifically
      // for the multi-segment ancestor freeze below: `ancestorSegmentsBelow`
      // walks segments of the ALREADY-realpath'd `workTreeReal`, which by
      // definition can never itself contain a symlink component — so a
      // symlinked INTERMEDIATE (e.g. a prior session replacing `vendor` with
      // a symlink to another directory, then recreating `vendor/foo` there)
      // would otherwise be silently resolved through and frozen at the
      // symlink's (possibly attacker-chosen) target instead of the expected
      // location, with nothing downstream ever noticing. Catching the
      // mismatch here, before any freeze happens, is the only point in this
      // flow where the indirection is still observable.
      if (workTreeLexical !== workTreeReal) {
        throw new SandboxUnavailableError(projectId);
      }

      const gitlinkPath = path.join(workTreeReal, '.git');
      let gitlinkStat: fs.Stats | null;
      try {
        gitlinkStat = fs.lstatSync(gitlinkPath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return; // not checked out — nothing to freeze
        throw new SandboxUnavailableError(projectId);
      }
      if (!gitlinkStat.isFile()) {
        // Symlink (or any other non-regular type) standing in for the gitlink —
        // tampering (or a prior escape). Never follow it; fail closed.
        throw new SandboxUnavailableError(projectId);
      }

      let linkTargetLexical: string;
      try {
        const raw = fs.readFileSync(gitlinkPath, 'utf8').trim();
        const m = raw.match(/^gitdir:\s*(.+)$/);
        if (!m) throw new Error('not a gitdir link');
        linkTargetLexical = path.resolve(workTreeReal, m[1].trim());
      } catch {
        throw new SandboxUnavailableError(projectId);
      }
      let linkTargetReal: string;
      let gitdirReal: string;
      try {
        linkTargetReal = fs.realpathSync(linkTargetLexical);
        gitdirReal = fs.realpathSync(gitdir);
      } catch {
        throw new SandboxUnavailableError(projectId);
      }
      // Reject symlink indirection along the gitlink's own resolution the same way
      // the top-level worktree `.git` link is rejected above: if the lexical and
      // realpath resolutions differ, some path component is a symlink that could be
      // re-pointed after this check runs, defeating it. And the resolved target
      // must be THIS exact gitdir — a mismatch means either a pre-tampered gitlink
      // (already repointed elsewhere before this spawn) or `core.worktree` pointing
      // at a working tree that isn't actually this submodule's; refuse either way.
      if (linkTargetLexical !== linkTargetReal || linkTargetReal !== gitdirReal) {
        throw new SandboxUnavailableError(projectId);
      }

      // Round-20 fix: freeze every intermediate segment from the worktree
      // root down to (and including) `workTreeReal`, not just the leaf —
      // see `ancestorSegmentsBelow` for the full rationale (multi-segment
      // submodule paths like `vendor/foo` otherwise leave the intermediate
      // `vendor` directory renameable, dragging the leaf submount along
      // and reopening the exact class round-19 closed for single-segment
      // paths). Collected here, not bound immediately, so segments shared
      // across multiple submodules are deduplicated and bound exactly
      // once — see the `workingTreeMountDirs` declaration above.
      for (const dir of ancestorSegmentsBelow(worktreeRealRoot, workTreeReal, projectId)) {
        workingTreeMountDirs.add(dir);
      }
      workingTreeGitlinkBinds.add(gitlinkPath);
    };

    for (const [moduleRoot, gitdirs] of submoduleGitdirsByRoot) {
      if (gitdirs.length === 0) continue;
      // A submodule gitdir is RO-BOUND IN FULL (round-18 fix — see below),
      // not RW + per-file overlays. Freeze the ANCESTOR chain (the module
      // root and every intermediate path segment that is NOT itself one of
      // the enumerated gitdirs) as RW bwrap mountpoints — same round-14/15
      // lesson as the top-level gitdir: a mountpoint only protects its OWN
      // dentry, so without this a coder could `mv` an ancestor dir (e.g.
      // the module root, or an intermediate segment of a multi-segment
      // submodule path) and recreate it with a substituted gitdir,
      // bypassing the RO bind below entirely. RW because a *directory
      // segment* that is merely a path component (not a gitdir) may still
      // need new siblings creatable under it in principle; the actual
      // protection comes from every gitdir itself being immutable. Once a
      // segment IS one of the enumerated gitdirs, stop walking deeper for
      // THIS chain — everything beneath a gitdir is inside the single RO
      // mount applied to it below (a nested submodule's gitdir living at
      // `<outer-gitdir>/modules/<inner>` is physically part of the outer
      // gitdir's subtree, so the outer RO bind already makes it immutable;
      // no separate RW ancestor-freeze is needed for anything under it).
      // Bound shortest path first so parent mounts are established before
      // their children.
      const gitdirSet = new Set(gitdirs);
      const mountDirs = new Set<string>([moduleRoot]);
      for (const gitdir of gitdirs) {
        const rel = path.relative(moduleRoot, gitdir);
        let acc = moduleRoot;
        for (const segment of rel.split(path.sep).filter(Boolean)) {
          acc = path.join(acc, segment);
          if (gitdirSet.has(acc)) break;
          mountDirs.add(acc);
        }
      }
      const orderedMountDirs = [...mountDirs].sort(byPathDepth);
      for (const dir of orderedMountDirs) args.push('--bind', dir, dir);

      // RO-bind each submodule gitdir IN FULL, replacing the previous
      // RW-dir + per-file-mask/tmpfs/skip approach.
      //
      // Round-18 fix (closes a PROVEN unsandboxed-RCE): a standalone
      // (non-worktree) submodule gitdir normally has NO `commondir` file —
      // git only writes one when the submodule itself uses `git worktree`.
      // The previous approach RW-bound the gitdir directory and then
      // RO-bound `commondir`/`gitdir` only if ALREADY PRESENT ('skip'
      // policy, chosen specifically because masking them immutably with
      // /dev/null when absent — the same policy used for `config` — breaks
      // `git status`/`add` with a fatal error on a real submodule, since
      // git reads `commondir` unconditionally whenever it's a non-empty
      // regular file, but tolerates it being ABSENT). That left "absent"
      // as the unprotected default state for exactly the file a confined
      // coder can freely create in the RW-bound gitdir. Git resolves
      // `GIT_COMMON_DIR` by reading `<gitdir>/commondir` UNCONDITIONALLY
      // when present, with NO validation that it points anywhere
      // legitimate — so a coder-planted `commondir` pointing at an
      // attacker-controlled directory (containing its own `config` with
      // `core.fsmonitor`/`core.hooksPath` and even a bare `objects`+`refs`
      // pair, which is enough for git to accept it as "a git directory"
      // long enough to read config and invoke the hook) makes git read
      // `config`/`hooks` from the ATTACKER location instead of this
      // (masked) gitdir — bypassing the config/hooks protections
      // entirely. Reproduced empirically (real git 2.39.5 + bwrap): a
      // planted `commondir` + `core.fsmonitor` payload executes
      // UNSANDBOXED the next time a HOST-side `git status --porcelain` /
      // `git add -A` (`WorktreeManager.status`/`commit`, reached via PR
      // preflight) walks into the submodule.
      //
      // RO-binding the ENTIRE gitdir directory closes this class in one
      // bind: `commondir` (and `config`, `config.worktree`, `hooks`,
      // `gitdir`) can never be created OR overwritten, present or absent,
      // because the whole directory is read-only — there is no
      // present/absent distinction left to get wrong. Verified empirically
      // (SandboxSpawnService.integration.test.ts) that this does NOT break
      // legitimate host-side git ops: `WorktreeManager.status`/`commit`
      // run as plain (non-sandboxed) host processes via `execAsync`/
      // `execFileAsync` — they never go through bwrap at all, so an RO
      // mount that exists only inside the CONFINED CODER's mount namespace
      // has no effect on them. The only capability actually removed is the
      // confined coder's own ability to write inside a submodule's gitdir
      // (e.g. `git commit` from inside a submodule during its own
      // sandboxed session) — a capability the coder never legitimately
      // needs for the untrusted widget-origin workflows this sandbox
      // exists for, and one it already couldn't fully use anyway (config/
      // hooks were already masked/tmpfs'd read-only even under the old
      // scheme).
      // Fail closed on a PRE-EXISTING (planted before this spawn, e.g. by a
      // prior session) symlinked control file inside the gitdir. The
      // whole-dir RO-bind below stops the CONFINED CODER from creating or
      // modifying any of these going forward, but it does NOT retroactively
      // neutralize a symlink that already exists on disk: resolving a
      // symlink through a read-only bind mount still follows it to
      // wherever it points, so a pre-planted `commondir`/`gitdir`/
      // `config.worktree` symlink (or a `hooks` symlink standing in for
      // the real directory) would still redirect a later HOST-side git op
      // to an attacker-chosen location, exactly the class round-16/17
      // closed for every other control file via lstat-never-follow. `config`
      // itself doesn't need a recheck here — `collectSubmoduleGitdirs`
      // already lstat-validated it as a regular file to classify this
      // directory as a gitdir in the first place.
      const validateSubmoduleControlEntry = (p: string, wantDir: boolean): void => {
        let stat: fs.Stats | null;
        try {
          stat = fs.lstatSync(p);
        } catch (e) {
          if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw new SandboxUnavailableError(projectId);
          return; // absent — fine; the whole-dir RO-bind below makes it permanently uncreatable.
        }
        if (wantDir ? !stat.isDirectory() : !stat.isFile()) {
          throw new SandboxUnavailableError(projectId);
        }
      };
      const orderedGitdirs = [...gitdirs].sort(byPathDepth);
      for (const gitdir of orderedGitdirs) {
        for (const f of ['config.worktree', 'commondir', 'gitdir']) {
          validateSubmoduleControlEntry(path.join(gitdir, f), false);
        }
        validateSubmoduleControlEntry(path.join(gitdir, 'hooks'), true);
        args.push('--ro-bind', gitdir, gitdir);
        freezeSubmoduleWorkingTreeGitlink(gitdir);
      }
    }

    // Round-20 fix: emit the working-tree ancestor-chain mountpoints
    // collected across ALL submodules (both scan roots) here, once,
    // shortest-path-first — so a shared prefix (e.g. `vendor/foo` and
    // `vendor/bar` both under `vendor`) is bound exactly once, and every
    // parent segment is a mountpoint before its child. RO-bind each
    // gitlink file only after every working-tree mountpoint is in place,
    // matching the leaf-bind-then-overlay ordering round-19 established.
    const orderedWorkingTreeMountDirs = [...workingTreeMountDirs].sort(byPathDepth);
    for (const dir of orderedWorkingTreeMountDirs) args.push('--bind', dir, dir);
    for (const gitlinkPath of workingTreeGitlinkBinds) args.push('--ro-bind', gitlinkPath, gitlinkPath);
  }

  private buildBwrapInvocation(input: WrapInput, mode: 'userns' | 'root-nouserns'): WrapOutput {
    const { state, command, commandArgs, cwd, worktreePath, sessionDir, scrollbackDir, envDir, coderHomeDir } = input;

    const args: string[] = [];
    if (mode === 'userns') args.push('--unshare-user');
    args.push(
      '--unshare-ipc', '--unshare-pid', '--unshare-uts', '--unshare-cgroup',
      '--die-with-parent',
      '--cap-drop', 'ALL',
      '--proc', '/proc',
      '--dev', '/dev',
      '--tmpfs', '/tmp',
      '--ro-bind', '/usr', '/usr',
      '--ro-bind', '/bin', '/bin',
      '--ro-bind', '/lib', '/lib',
      '--ro-bind-try', '/lib64', '/lib64',
      '--ro-bind-try', '/usr/local/bin', '/usr/local/bin',
      '--ro-bind', '/etc/ssl', '/etc/ssl',
      '--ro-bind', '/etc/resolv.conf', '/etc/resolv.conf',
    );
    // A run whose network is confined gets a private network namespace: only
    // loopback, and (for 'proxy') the bridge to the egress allowlist proxy
    // set up at the end of this invocation.
    const network = state.network ?? { mode: 'host' as const };
    if (network.mode !== 'host') args.push('--unshare-net');

    // Bind the real install dirs of runtime tools (runhq/claude/codex/...) so
    // they resolve inside the sandbox — their targets live outside /usr/local/bin
    // (e.g. /app/data/bin, ~/.local/share/claude, ~/.npm-global) and would
    // otherwise dangle as `not found` for a confined coder. Read-only; applies
    // to both strict and non-strict runs.
    for (const dir of this.runtimeBinds) args.push('--ro-bind-try', dir, dir);
    if (this.options.helperFiles?.length) {
      const nodePath = fs.realpathSync(this.options.nodePath ?? process.execPath);
      args.push('--ro-bind', nodePath, nodePath);
      for (const f of this.options.helperFiles) args.push('--ro-bind', f, f);
    }

    // Project-tree binds. A strict (untrusted widget-origin) run WITH a live
    // worktree binds ONLY the isolated worktree as the writable project tree —
    // NOT the shared `startingFolder` checkout — so a confined coder can't `cd`
    // to the main working tree and read/write non-denied uncommitted/generated
    // source (the PTY twin of the File-node shared-checkout fix). Git in the
    // worktree still needs the main repo's git metadata: the worktree's `.git`
    // gitdir link points into `<projectFolder>/.git/worktrees/<name>` whose
    // commondir is `<projectFolder>/.git`, so bind ONLY that dir, not the
    // checkout. All other cases (non-strict, or strict without a worktree)
    // bind the full projectFolder as before.
    const strictWorktree = state.strict === true && !!worktreePath;
    if (strictWorktree) {
      // The exec-relevant control-file policy is shared with the non-strict
      // (ordinary project sandbox) path — see `roBindControlFile` /
      // `appendRepoControlBinds` on the class. Bound here as a local alias so the
      // worktree-specific call sites below read unchanged.
      const roBindControlFile = (p: string, onAbsent: 'mask' | 'try' | 'skip'): void =>
        this.roBindControlFile(args, state.projectId, p, onAbsent);
      args.push('--bind', worktreePath as string, worktreePath as string);
      const gitCommonDir = path.join(state.projectFolder, '.git');
      args.push('--bind-try', gitCommonDir, gitCommonDir);
      // Freeze the shared repo's exec-relevant control surface (hooks tmpfs +
      // immutable config/config.worktree). Identical policy to the ordinary
      // project sandbox — see `appendRepoControlBinds`. Must come AFTER the `.git`
      // bind above so these overlay it.
      this.appendRepoControlBinds(args, state.projectId, gitCommonDir);
      // INVARIANT: this overlay covers the MAIN repo config. Per-linked-worktree
      // config (`.git/worktrees/<name>/config.worktree`) stays RW under the `.git`
      // bind, but git IGNORES it unless `extensions.worktreeConfig` is enabled —
      // which lives in the now-RO main `.git/config`, so an untrusted coder cannot
      // turn it on. That per-worktree file is masked immutably too, below, for the
      // case where the extension is already enabled repo-side.

      // The linked worktree's own `.git` is a regular FILE (`gitdir: <projectFolder>/
      // .git/worktrees/<name>`) living inside the RW worktree. A confined coder could
      // `rm .git && git init` to substitute a controlled repo (its own core.hooksPath/
      // sshCommand), which a later HOST-side git op in this worktree (PR-preflight
      // commit, WorktreeManager.commit cwd=worktreePath) would honor UNSANDBOXED. Fail
      // CLOSED if it isn't the expected regular gitdir file, then RO-bind it so it
      // cannot be removed/replaced (a RO bind-mount point can't be unlinked/renamed).
      const worktreeGit = path.join(worktreePath as string, '.git');
      let wtGitStat: fs.Stats | null = null;
      try { wtGitStat = fs.lstatSync(worktreeGit); } catch { wtGitStat = null; }
      if (!wtGitStat || !wtGitStat.isFile()) {
        throw new SandboxUnavailableError(state.projectId); // unexpected worktree .git shape — refuse rather than run unprotected
      }
      args.push('--ro-bind', worktreeGit, worktreeGit);
      // Also RO the redirect control files the gitdir link resolves to, so the coder
      // can't repoint the common dir at controlled config/hooks
      // (worktrees/<name>/{commondir,gitdir,config.worktree} are RW under the shared
      // `.git` bind otherwise). commondir/gitdir are the redirection primitives.
      //
      // Validation is MANDATORY, not best-effort: a pre-corrupted worktree whose
      // `.git` file reads `gitdir: .evilgit` (a path INSIDE the writable worktree,
      // e.g. planted before the worktree was ever handed to us, or by a prior
      // escape) would otherwise pass a bare "is it a regular file" check, and git
      // would then honor the attacker-controlled `.evilgit/config` + hooks —
      // executed HOST-side, unsandboxed, the next time a trusted job runs git
      // here. RO-binding a coder-controlled `.evilgit` doesn't help, so we must
      // instead verify the link resolves to the REAL shared repo's per-worktree
      // metadata before trusting/binding anything. Every step fails closed.
      let gitdirPath: string;
      try {
        const link = fs.readFileSync(worktreeGit, 'utf8').trim();
        const m = link.match(/^gitdir:\s*(.+)$/);
        if (!m) throw new Error('not a gitdir link');
        // Resolve the link both lexically (no symlink following) and via
        // realpath (follows symlinks). A legitimate `git worktree add` writes
        // an absolute, non-symlinked path straight to `.git/worktrees/<name>`,
        // so the two resolutions are identical. If they differ, some path
        // component along the way is a symlink (e.g. `gitdir: .evilgit` with
        // `.evilgit -> <real gitdir>`) — that symlink lives inside the RW
        // worktree and can be re-pointed at anything AFTER this validation
        // runs, defeating every check below. Refuse rather than trust an
        // aliased path: only a direct, non-indirected gitdir link is safe to
        // bind as an immutable mountpoint.
        const lexicalGitdir = path.resolve(worktreePath as string, m[1].trim());
        gitdirPath = fs.realpathSync(lexicalGitdir);
        if (lexicalGitdir !== gitdirPath) {
          throw new SandboxUnavailableError(state.projectId);
        }
      } catch (e) {
        if (e instanceof SandboxUnavailableError) throw e;
        throw new SandboxUnavailableError(state.projectId);
      }
      // (a) the resolved gitdir must live under the REAL shared
      // `<projectFolder>/.git/worktrees/` — not some other, coder-reachable dir.
      let worktreesReal: string;
      try {
        worktreesReal = fs.realpathSync(path.join(gitCommonDir, 'worktrees'));
      } catch {
        throw new SandboxUnavailableError(state.projectId);
      }
      if (gitdirPath !== worktreesReal && !gitdirPath.startsWith(worktreesReal + path.sep)) {
        throw new SandboxUnavailableError(state.projectId);
      }
      // (b) that dir's `commondir` must resolve back to the shared `.git` we're
      // actually binding — not a coder-planted commondir pointing elsewhere.
      let commonReal: string;
      let sharedGitReal: string;
      try {
        const commonRel = fs.readFileSync(path.join(gitdirPath, 'commondir'), 'utf8').trim();
        commonReal = fs.realpathSync(path.resolve(gitdirPath, commonRel));
        sharedGitReal = fs.realpathSync(gitCommonDir);
      } catch {
        throw new SandboxUnavailableError(state.projectId);
      }
      if (commonReal !== sharedGitReal) throw new SandboxUnavailableError(state.projectId);
      // (c) that dir's `gitdir` back-pointer must point back to THIS worktree's
      // `.git` file — confirming a genuine, mutual link, not a dir that merely
      // happens to look right.
      try {
        const backTarget = fs.readFileSync(path.join(gitdirPath, 'gitdir'), 'utf8').trim();
        const backReal = fs.realpathSync(backTarget);
        if (backReal !== fs.realpathSync(worktreeGit)) throw new SandboxUnavailableError(state.projectId);
      } catch (e) {
        if (e instanceof SandboxUnavailableError) throw e;
        throw new SandboxUnavailableError(state.projectId);
      }
      // Bind the `.git/worktrees` PARENT dir as a RW mountpoint too: a mountpoint only
      // makes its OWN dentry un-renameable, so without this the coder could
      // `mv .git/worktrees .git/worktrees.bak && recreate` — dragging the <name>
      // submount along, persisting to the host, and repointing commondir at an
      // attacker-controlled common dir that a later host git op executes UNSANDBOXED.
      // Binding it (RW, so git can still create sibling worktree dirs) makes the whole
      // chain `.git` → `.git/worktrees` → `.git/worktrees/<name>` immutable. Must come
      // after the shared `.git` RW bind (so it isn't overlaid) and before the leaf
      // `gitdirPath` bind below (so the leaf submount nests inside an already-immutable
      // parent).
      args.push('--bind', worktreesReal, worktreesReal);
      // Validated — bind the gitdir DIRECTORY itself as a RW mountpoint before
      // RO-overlaying its control files. Round-13 only RO-bound the individual
      // *files* under `gitdirPath`, leaving `gitdirPath` itself a normal,
      // writable directory under the shared `.git` RW bind — a confined coder
      // could `mv gitdirPath gitdirPath.bak && mkdir gitdirPath` and repopulate
      // it with its own config/hooks/HEAD AFTER this validation ran, and a
      // later HOST-side git op in the worktree (PR-preflight commit) would
      // then honor the substituted dir UNSANDBOXED. A directory that is
      // itself a bind-mount point cannot be renamed or removed from inside
      // the mount namespace (rename()/rmdir() on a mountpoint -> EBUSY), which
      // also blocks renaming its ancestors (`.git/worktrees`, `.git`) while it
      // holds a submount. Git still needs to write HEAD/index/logs here, so
      // the dir bind is RW; only the specific control files are RO-overlaid
      // on top, same as before. This bind MUST come after the `.git` RW bind
      // above (so it isn't itself overlaid) and before the `--ro-bind-try`
      // overlays below (so the RO files land on top of the RW dir mount).
      args.push('--bind', gitdirPath, gitdirPath);
      for (const f of ['commondir', 'gitdir']) {
        roBindControlFile(path.join(gitdirPath, f), 'skip');
      }
      // `config` and `config.worktree` need the immutable-even-when-absent
      // mask (see the shared-repo site above for the full rationale), not a
      // plain `--ro-bind-try`, since these per-worktree files are the ones
      // git actually consults once extensions.worktreeConfig is enabled.
      // Runs after the `gitdirPath` RW bind above so the /dev/null mount
      // lands inside it.
      roBindControlFile(path.join(gitdirPath, 'config'), 'mask');
      roBindControlFile(path.join(gitdirPath, 'config.worktree'), 'mask');

      // An INITIALIZED submodule has its OWN gitdir — a full git control dir
      // with its own config/hooks/etc. — living at `modules/<name>` under
      // either the worktree's own gitdir or the shared repo's `.git`, both of
      // which are bound RW above. Unlike the top-level worktree gitdir (which
      // is just linked metadata), a submodule gitdir is a REAL repo control
      // dir: writing `core.fsmonitor`/`core.hooksPath`/`core.sshCommand` into
      // its `config` gets executed UNSANDBOXED the next time any host-side git
      // op that walks submodules runs here (`git status`, `git add -A`, PR
      // preflight commit) — closing the same class of escalation as the
      // top-level gitdir protection above, just one level deeper. Scan every
      // root that could hold initialized submodule gitdirs; only those that
      // actually exist are scanned (a project with no submodules is a no-op).
      //
      // Realpath of the worktree root, computed once: used below to bound
      // `core.worktree` resolution for the working-tree-gitlink freeze
      // (round-19 fix — see `freezeSubmoduleWorkingTreeGitlink`).
      let worktreeRealRoot: string;
      try {
        worktreeRealRoot = fs.realpathSync(worktreePath as string);
      } catch {
        throw new SandboxUnavailableError(state.projectId);
      }
      const submoduleModuleRoots = [
        path.join(gitdirPath, 'modules'),
        path.join(state.projectFolder, '.git', 'modules'),
      ];
      const submoduleGitdirsByRoot = new Map<string, string[]>();
      let totalSubmoduleGitdirs = 0;
      for (const moduleRoot of submoduleModuleRoots) {
        if (!fs.existsSync(moduleRoot)) continue;
        const gitdirs = collectSubmoduleGitdirs(moduleRoot, state.projectId);
        submoduleGitdirsByRoot.set(moduleRoot, gitdirs);
        totalSubmoduleGitdirs += gitdirs.length;
      }
      // Fail closed rather than apply protection to only some of a
      // pathologically large submodule set — refuse the whole run instead.
      if (totalSubmoduleGitdirs > MAX_SUBMODULE_GITDIRS) {
        throw new SandboxUnavailableError(state.projectId);
      }

      this.appendSubmoduleGitdirBinds(args, state.projectId, submoduleGitdirsByRoot, worktreeRealRoot);
    } else {
      // A strict (untrusted) run in a GIT project MUST run in an isolated
      // worktree — binding the shared checkout RW would expose
      // `.git/config`/`.git/hooks`/control files with none of the protections
      // the strictWorktree branch above applies (an untrusted->trusted code-exec
      // escalation). If we reach here strict with no live worktree (e.g.
      // worktree provisioning failed and the launcher fell back to
      // startingFolder), fail closed rather than run unprotected. Non-git
      // projects have no `.git` escalation surface, so a strict no-worktree run
      // there still binds the project folder as before.
      if (state.strict === true && fs.existsSync(path.join(state.projectFolder, '.git'))) {
        throw new SandboxUnavailableError(state.projectId);
      }
      // A job with its own worktree writes there; the project's main checkout
      // is read-only to it when the edition says so (its `.git`, bound RW as a
      // mountpoint below, keeps the object store and refs writable for the
      // worktree's own commits).
      const checkoutReadOnly = this.options.projectCheckout === 'readonly' && !!worktreePath;
      args.push(checkoutReadOnly ? '--ro-bind' : '--bind', state.projectFolder, state.projectFolder);
      if (worktreePath) args.push('--bind', worktreePath, worktreePath);

      // The ordinary project sandbox binds the WHOLE project tree RW — `.git`
      // included. Its own threat model is a hostile npm/pip/cargo `postinstall`,
      // and an unprotected `.git` hands that adversary a HOST-ROOT code-exec
      // escalation: plant `.git/hooks/post-checkout`, or set `core.fsmonitor` /
      // define `filter.<n>.clean` in `.git/config`, and the server executes it
      // UNSANDBOXED the next time it runs git here (WorktreeManager.pullBase's
      // fetch/checkout/merge on job-worktree creation, the PR-preflight commit,
      // ProjectRepoService's status/base-sync). Same escalation the strict path
      // closed; same policy applied here.
      //
      // Protect every git dir reachable in the bound tree, reusing the SAME
      // machinery the strict path hardened over rounds 16–20 — the escalation is
      // identical, only the topology differs (here the whole tree is bound at one
      // path, and the repo's own `.git` is a real directory). Anything less than
      // the full strict treatment is a known-vulnerable half-measure: masking
      // `config` alone leaves the round-18 `commondir`-redirect RCE open, since git
      // reads `<gitdir>/commondir` unconditionally to relocate where it loads config
      // (and arbitrary-named filter drivers) from — which no consumer-side `-c`
      // override can neutralise.
      const projectGitDir = path.join(state.projectFolder, '.git');
      let gitDirStat: fs.Stats | null;
      try {
        gitDirStat = fs.lstatSync(projectGitDir); // lstat: a symlinked `.git` is tampering
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw new SandboxUnavailableError(state.projectId);
        gitDirStat = null;
      }
      if (gitDirStat && gitDirStat.isDirectory()) {
        // Bind `.git` ITSELF as a mountpoint before overlaying anything inside it.
        // A bwrap mountpoint only makes its OWN dentry un-renameable; the RO/tmpfs
        // overlays below live INSIDE `.git`, so without this a `mv .git .git.bak &&
        // mkdir .git` renames the whole dir out from under them (the submounts follow
        // the rename) and recreates a pristine, fully attacker-controlled `.git` with
        // none of the freezes — a host-root RCE (verified under real bwrap). RW so git
        // can still write objects/refs; the specific control files are RO-overlaid on
        // top. This is the round-14/15 lesson the strict path already encodes (it
        // binds `gitCommonDir` and `.git/worktrees` as mountpoints for the same
        // reason). Must precede every overlay below.
        args.push('--bind', projectGitDir, projectGitDir);

        // Freeze the repo's own control surface (hooks tmpfs + immutable config).
        this.appendRepoControlBinds(args, state.projectId, projectGitDir);

        // Per-linked-worktree gitdirs under `.git/worktrees/*`. Symlink-safe
        // enumeration (lstat, fail closed on a non-directory entry — the same
        // discipline collectSubmoduleGitdirs applies), shallowest-first.
        const worktreesDir = path.join(projectGitDir, 'worktrees');
        let wtNames: string[] = [];
        try {
          wtNames = fs.readdirSync(worktreesDir);
        } catch (e) {
          if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw new SandboxUnavailableError(state.projectId);
        }
        const wtGitdirs: string[] = [];
        for (const name of wtNames) {
          const wtGitdir = path.join(worktreesDir, name);
          let st: fs.Stats;
          try {
            st = fs.lstatSync(wtGitdir);
          } catch (e) {
            // TOCTOU: a concurrent host-side `git worktree prune`/`remove` can delete
            // an entry between the readdir above and this lstat. A vanished entry is
            // benign — skip it. Any other error is unexpected → fail closed, matching
            // the fs-probe discipline everywhere else in this file.
            if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
            throw new SandboxUnavailableError(state.projectId);
          }
          if (st.isSymbolicLink()) throw new SandboxUnavailableError(state.projectId);
          if (st.isDirectory()) wtGitdirs.push(wtGitdir);
        }
        if (wtGitdirs.length > 0) {
          // Same ancestor-rename defence one level down: bind `.git/worktrees` as a
          // mountpoint so `mv .git/worktrees …` can't drag the leaf gitdir submounts
          // away and recreate a poisoned one. Must precede the per-gitdir binds.
          args.push('--bind', worktreesDir, worktreesDir);
          for (const gitdir of wtGitdirs.sort(byPathDepth)) {
            this.appendWorktreeGitdirControlBinds(args, state.projectId, gitdir);
          }
        }

        // Initialized submodule gitdirs — RO-bound IN FULL (+ working-tree gitlink
        // freeze) by the shared strict machinery.
        const modulesRoot = path.join(projectGitDir, 'modules');
        if (fs.existsSync(modulesRoot)) {
          const gitdirs = collectSubmoduleGitdirs(modulesRoot, state.projectId);
          if (gitdirs.length > MAX_SUBMODULE_GITDIRS) throw new SandboxUnavailableError(state.projectId);
          let projectRealRoot: string;
          try {
            projectRealRoot = fs.realpathSync(state.projectFolder);
          } catch {
            throw new SandboxUnavailableError(state.projectId);
          }
          this.appendSubmoduleGitdirBinds(
            args,
            state.projectId,
            new Map([[modulesRoot, gitdirs]]),
            projectRealRoot,
          );
        }
      } else if (gitDirStat) {
        // `.git` exists but is NOT a directory: either the project folder is itself
        // a linked worktree (`.git` is a `gitdir:` FILE) or it's tampering. RO-bind
        // it so the gitlink can't be repointed at an attacker gitdir that a later
        // host git op honours unsandboxed. Fail CLOSED (throw) rather than the
        // previous silent skip — `roBindControlFile('mask')` refuses a symlink and
        // pins a regular file. (The gitlink's TARGET gitdir, if it lives inside the
        // bound tree, is a residual noted in the design doc.)
        this.roBindControlFile(args, state.projectId, projectGitDir, 'mask');
      }

      // A linked worktree's own `.git` is a regular FILE (`gitdir: …`) living in the
      // RW tree. Left writable, in-sandbox code repoints it at a fully controlled
      // gitdir (its own config + hooks) that a later HOST-side git op in this
      // worktree honours UNSANDBOXED. RO-bind it so it cannot be rewritten;
      // `roBindControlFile` fail-closes if it isn't the regular file we expect.
      if (worktreePath) {
        this.roBindControlFile(args, state.projectId, path.join(worktreePath, '.git'), 'try');
      }
    }

    if (sessionDir) args.push('--bind', sessionDir, sessionDir);
    if (scrollbackDir) args.push('--bind', scrollbackDir, scrollbackDir);
    if (envDir) args.push('--bind', envDir, envDir);

    const hostDeny = this.options.hostDenyPaths ?? [];
    const allowlist = state.allowlist.filter((entry) => {
      // An allowlist entry never re-exposes a denied host path (a key dir, the
      // data dir): the deny list is the edition's floor, not a default.
      const denied = hostDeny.find((d) => isWithin(d, entry.hostPath));
      if (denied) console.warn(`[SandboxSpawnService] not binding allowlisted ${entry.hostPath}: it is inside denied ${denied}`);
      return !denied;
    });
    for (const entry of allowlist) {
      args.push(entry.mode === 'rw' ? '--bind' : '--ro-bind', entry.hostPath, entry.hostPath);
    }

    // Host deny masks (credentials, keychains, browser profiles, the data dir)
    // over every bound tree that contains one — a project folder that IS the
    // owner's HOME, an allowlisted parent dir. They come after every tree bind
    // so they win; the deliberate binds that live inside a masked dir (this
    // run's session/scrollback/env dirs, RunHQ's helper bin) are bound again
    // on top so they stay reachable.
    if (hostDeny.length) {
      const boundRoots = [
        ...(strictWorktree ? [] : [state.projectFolder]),
        ...(worktreePath ? [worktreePath] : []),
        ...allowlist.map((e) => e.hostPath),
      ];
      const masks = resolveHostDenyMasks(boundRoots, hostDeny);
      for (const m of masks) {
        if (m.kind === 'dir') args.push('--tmpfs', m.path);
        else args.push('--ro-bind', '/dev/null', m.path);
      }
      const maskedDirs = masks.filter((m) => m.kind === 'dir').map((m) => m.path);
      const underMask = (p: string) => maskedDirs.some((d) => isWithin(d, p));
      for (const dir of this.runtimeBinds) if (underMask(dir)) args.push('--ro-bind-try', dir, dir);
      for (const dir of [sessionDir, scrollbackDir, envDir]) if (dir && underMask(dir)) args.push('--bind', dir, dir);
    }

    // Coder-CLI HOME. The sandbox otherwise hides HOME, which logs the coding
    // tool out. With a per-agent coder home wired (the normal path), bind it in
    // PERSISTENT, holding a copy of the owner's sign-in the server keeps current,
    // so the tool authenticates — for as long as it runs — AND its sessions
    // survive a restart (see coderHome.ts). Without one (only when preparing the
    // home failed), fall back to an ephemeral tmpfs + RO auth: login works at
    // launch, but native resume won't persist, and since a file bind pins the
    // inode, a token the owner refreshes later never reaches this process.
    const homeDir = input.home || process.env.HOME || '/root';
    if (coderHomeDir) {
      args.push(...coderHomeBindArgs(homeDir, coderHomeDir));
    } else {
      for (const { dir, roFiles } of CODER_CREDENTIAL_DIRS) {
        const absDir = path.join(homeDir, dir);
        if (!fs.existsSync(absDir)) continue;
        args.push('--tmpfs', absDir);
        for (const f of roFiles) {
          const fp = path.join(absDir, f);
          if (fs.existsSync(fp)) args.push('--ro-bind', fp, fp);
        }
      }
      for (const f of CODER_CREDENTIAL_FILES) {
        const fp = path.join(homeDir, f);
        if (fs.existsSync(fp)) args.push('--ro-bind', fp, fp);
      }
    }

    // Transparent GitHub auth — parity with unsandboxed terminals. The image's
    // entrypoint wires `credential.helper=/usr/local/bin/runhq-git-credential`
    // (+ credential.useHttpPath) into the GLOBAL gitconfig; inside a job the
    // helper authenticates AS THE JOB (RUNHQ_JOB_ID + RUNHQ_READY_TOKEN, in its
    // environment) and gets a token for its own project's repository only
    // (http/routes/gitCredential.ts). The server's own credential secret
    // (`<dataDir>/.runhq-cred-token`, which also signs every job's token) is
    // never bound into any sandbox. The gitconfig bind is RO — which also makes
    // hostGitPolicy's standing assumption ("the global gitconfig is bound
    // READ-ONLY inside the sandbox, so in-sandbox code can't rewrite it")
    // actually true. Not for strict runs: an untrusted operator gets no git
    // credentials at all (the route refuses untrusted jobs too).
    if (!state.strict) {
      const globalGitconfig = path.join(homeDir, '.gitconfig');
      args.push('--ro-bind-try', globalGitconfig, globalGitconfig);
    }

    // Strict deny masks overlay the bound folders (they must come after the
    // --bind entries so the later mount wins). Mask roots must match what's
    // actually bound: for a strict+worktree run only the worktree is bound, so
    // masking under startingFolder would target a path with no mount in the
    // sandbox.
    if (state.strict && state.deniedGlobs?.length) {
      const roots = strictWorktree
        ? [worktreePath as string]
        : ([state.projectFolder, worktreePath].filter(Boolean) as string[]);
      for (const m of resolveDenyMasks(roots, state.deniedGlobs)) {
        if (m.kind === 'dir') args.push('--tmpfs', m.path);
        else args.push('--ro-bind', '/dev/null', m.path);
      }
    }

    const sandboxCwd = cwd ?? worktreePath ?? state.projectFolder;
    const home = input.home || process.env.HOME || '/root';

    // PATH must list the SAME dirs we bind, or a bound tool is present in the
    // namespace but unreachable — bash reports "command not found".
    //
    // The coder CLIs are installed HOME-relative by the image entrypoint
    // (`$HOME/.claude/bin`, `$HOME/.local/bin`, `$HOME/.npm-global/bin`; see
    // server/Dockerfile's ENV PATH), none of which are under /usr. Hardcoding
    // `/usr/local/bin:/usr/bin:/bin` therefore hid `claude` and `codex` from
    // every confined terminal. (`runhq` only worked by accident: it has a
    // symlink in /usr/local/bin.) Deriving PATH from `runtimeBinds` keeps the
    // bind set and the lookup set in lockstep — add a tool to the bind list
    // and it is automatically findable.
    const sandboxPath = [...this.runtimeBinds, '/usr/local/bin', '/usr/bin', '/bin']
      .filter((d, i, all) => all.indexOf(d) === i)
      .join(':');

    // The server's own secrets never cross into the sandbox, whatever env the
    // spawner handed bwrap. A terminal strips them before spawning, but the
    // coder chat processes (claude stream-json, codex app-server) inherit the
    // server's env by design — they need its login — so the boundary is the
    // one place this can be guaranteed for every confined process.
    for (const name of SERVER_SECRETS) args.push('--unsetenv', name);

    // Egress through the allowlist proxy: its unix socket is bound in (a
    // socket on a read-only bind still accepts connections) and the command
    // runs under the bridge, which serves the proxy on the namespace's
    // loopback and points the proxy variables at it (sandbox/standalone/netBridge.mts).
    let finalCommand = [command, ...commandArgs];
    if (network.mode === 'proxy') {
      const nodePath = fs.realpathSync(this.options.nodePath ?? process.execPath);
      const bridge = standaloneScript('netBridge');
      args.push(
        '--ro-bind', network.socketPath, network.socketPath,
        '--ro-bind', nodePath, nodePath,
        '--ro-bind', bridge, bridge,
      );
      finalCommand = [
        nodePath, bridge,
        '--socket', network.socketPath, '--user', network.proxyUser, '--password', network.proxyPassword,
        ...(network.loopbackPorts ?? []).flatMap((port) => ['--forward', String(port)]),
        '--', ...finalCommand,
      ];
    }

    args.push(
      '--setenv', 'HOME', home,
      '--setenv', 'PATH', sandboxPath,
      '--chdir', sandboxCwd,
      '--',
      ...finalCommand,
    );

    return { command: 'bwrap', args };
  }

  /** PATH inside a confined run: the bound tool dirs first, then the system's. */
  private sandboxPath(extra: string[] = []): string {
    return [...this.runtimeBinds, ...extra, '/usr/local/bin', '/usr/bin', '/bin']
      .filter((d, i, all) => all.indexOf(d) === i)
      .join(':');
  }

  /**
   * The policy of one run as backend-neutral data (sandbox/confinementSpec.ts)
   * — what the Seatbelt and container backends enforce. Mirrors the decisions
   * buildBwrapInvocation expresses as mounts: the same trees writable, the same
   * checkout read-only, the same git control files immutable, the same masks.
   */
  confinementSpec(input: WrapInput): ConfinementSpec {
    const { state, worktreePath, sessionDir, scrollbackDir, envDir, coderHomeDir } = input;
    const strictWorktree = state.strict === true && !!worktreePath;
    const gitDir = path.join(state.projectFolder, '.git');
    const lstat = (p: string): fs.Stats | null => {
      try {
        return fs.lstatSync(p);
      } catch {
        return null;
      }
    };
    // Same fail-closed rule as the bwrap path: an untrusted run in a git
    // project needs its own worktree.
    if (state.strict === true && !worktreePath && lstat(gitDir)) throw new SandboxUnavailableError(state.projectId);
    const gitStat = lstat(gitDir);
    if (gitStat?.isSymbolicLink()) throw new SandboxUnavailableError(state.projectId);

    const writable: string[] = [];
    const readOnly: string[] = [];
    const denied: string[] = [...(this.options.hostDenyPaths ?? [])];
    const reallow: ConfinementSpec['reallow'] = [];
    const immutable: ImmutablePath[] = [];

    if (strictWorktree) {
      // Only the worktree and the shared git dir — the main checkout is invisible.
      denied.push(state.projectFolder);
      reallow.push({ path: worktreePath as string, mode: 'rw' });
      if (gitStat?.isDirectory()) reallow.push({ path: gitDir, mode: 'rw' });
      denied.push(path.join(input.home || process.env.HOME || '/root', '.gitconfig'));
    } else {
      const checkoutReadOnly = this.options.projectCheckout === 'readonly' && !!worktreePath;
      (checkoutReadOnly ? readOnly : writable).push(state.projectFolder);
      if (worktreePath) writable.push(worktreePath);
      if (checkoutReadOnly && gitStat?.isDirectory()) writable.push(gitDir);
    }

    // Git's exec-relevant control surface: immutable in every tree a run can
    // write (see appendRepoControlBinds for why each one matters).
    if (gitStat?.isDirectory()) {
      immutable.push(
        { path: gitDir, scope: 'self' },
        { path: path.join(gitDir, 'config'), scope: 'self' },
        { path: path.join(gitDir, 'config.worktree'), scope: 'self' },
        { path: path.join(gitDir, 'commondir'), scope: 'self' },
        { path: path.join(gitDir, 'hooks'), scope: 'tree' },
        { path: path.join(gitDir, 'modules'), scope: 'tree' },
        { path: path.join(gitDir, 'worktrees'), scope: 'self' },
      );
      let names: string[] = [];
      try {
        names = fs.readdirSync(path.join(gitDir, 'worktrees'));
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code !== 'ENOENT') throw new SandboxUnavailableError(state.projectId);
      }
      for (const name of names) {
        const wt = path.join(gitDir, 'worktrees', name);
        immutable.push(
          { path: wt, scope: 'self' },
          { path: path.join(wt, 'config'), scope: 'self' },
          { path: path.join(wt, 'config.worktree'), scope: 'self' },
          { path: path.join(wt, 'commondir'), scope: 'self' },
          { path: path.join(wt, 'gitdir'), scope: 'self' },
          { path: path.join(wt, 'hooks'), scope: 'tree' },
        );
      }
    } else if (gitStat) {
      immutable.push({ path: gitDir, scope: 'self' });
    }
    if (worktreePath) immutable.push({ path: path.join(worktreePath, '.git'), scope: 'self' });

    if (state.strict && state.deniedGlobs?.length) {
      const roots = strictWorktree ? [worktreePath as string] : ([state.projectFolder, worktreePath].filter(Boolean) as string[]);
      for (const m of resolveDenyMasks(roots, state.deniedGlobs)) denied.push(m.path);
    }

    for (const entry of state.allowlist) {
      if ((this.options.hostDenyPaths ?? []).some((d) => isWithin(d, entry.hostPath))) continue;
      (entry.mode === 'rw' ? writable : readOnly).push(entry.hostPath);
    }
    for (const dir of [sessionDir, scrollbackDir, envDir, coderHomeDir]) if (dir) reallow.push({ path: dir, mode: 'rw' });
    for (const dir of this.runtimeBinds) reallow.push({ path: dir, mode: 'ro' });

    // A tree the run is given that sits inside a denied path (a project kept in
    // the data dir) is a deliberate exposure: carve it back out.
    const insideDenied = (p: string) => denied.some((d) => d !== p && isWithin(d, p));
    const keepWritable = writable.filter((p) => !insideDenied(p));
    const keepReadOnly = readOnly.filter((p) => !insideDenied(p));
    for (const p of writable) if (insideDenied(p)) reallow.push({ path: p, mode: 'rw' });
    for (const p of readOnly) if (insideDenied(p)) reallow.push({ path: p, mode: 'ro' });

    // The coder CLIs find their sign-in and sessions under HOME: a confined
    // run's HOME is its per-agent coder home (Seatbelt can't remount ~/.claude
    // the way bwrap does).
    const home = coderHomeDir ?? input.home ?? process.env.HOME ?? '/root';
    const network = state.network ?? { mode: 'host' as const };
    const setEnv: Record<string, string> = { HOME: home, PATH: this.sandboxPath(['/opt/homebrew/bin']) };
    if (network.mode === 'proxy') {
      const url = `http://${encodeURIComponent(network.proxyUser)}:${encodeURIComponent(network.proxyPassword)}@127.0.0.1:${network.tcpPort}`;
      Object.assign(setEnv, {
        HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url,
        NODE_USE_ENV_PROXY: '1', NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
      });
    }

    return {
      writable: keepWritable,
      readOnly: keepReadOnly,
      denied,
      reallow,
      immutable,
      network,
      unsetEnv: [...SERVER_SECRETS],
      setEnv,
      cwd: input.cwd ?? worktreePath ?? state.projectFolder,
    };
  }

  /** macOS: `sandbox-exec` with the run's generated profile (sandbox/seatbeltProfile.ts). */
  private buildSeatbeltInvocation(input: WrapInput): WrapOutput {
    const spec = this.confinementSpec(input);
    const { command, args } = seatbeltInvocation(spec, input.command, input.commandArgs, { tmpDir: process.env.TMPDIR });
    return { command, args };
  }

  /**
   * The server runs in a confirmed RunHQ Community container: the container is
   * the boundary (sandbox/containerDetection.ts), so the process runs as-is,
   * minus the server's secrets, in its working directory. The container's own
   * network decides egress; the proxy variables point cooperating tools at
   * the allowlist proxy.
   */
  private buildContainerInvocation(input: WrapInput): WrapOutput {
    const spec = this.confinementSpec(input);
    const env: string[] = [];
    for (const name of spec.unsetEnv) env.push('-u', name);
    for (const [k, v] of Object.entries(spec.setEnv)) {
      if (k === 'HOME' && !input.coderHomeDir) continue;
      env.push(`${k}=${v}`);
    }
    return {
      command: '/usr/bin/env',
      args: [...env, '/bin/sh', '-c', 'cd "$1" && shift && exec "$@"', 'runhq-sandbox', spec.cwd, input.command, ...input.commandArgs],
    };
  }
}
