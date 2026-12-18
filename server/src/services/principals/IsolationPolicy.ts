/**
 * Isolated jobs behind a per-workspace switch. "Isolate jobs" in Server settings, off by
 * default: off, every launch is exactly what it always was (root, unwrapped). On, every process started on someone's
 * behalf runs as its principal's own uid, through {@link buildIsolatedLaunch}; nothing is launched as root while the
 * switch is on — a host that cannot isolate refuses the launch instead ({@link IsolationLaunchError}).
 *
 * Turning the switch on activates once per process: the data dir is closed to other uids, the work group and the
 * known accounts are (re)written, `/etc/gitconfig` learns what jobs need, `/proc` is asked to hide other users'
 * processes, and the self-check runs. Turning it off just stops wrapping new launches (the modes stay — harmless
 * for root; the sockets close with their principals).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { SERVER_SECRETS, isLoaderEnvName } from '../../utils/safeEnv.js';
import { coderHomeDirFor, prepareCoderHome } from '../coderHome.js';
import { applyHomePlan } from '../homePlan.js';
import { hostGitArgs } from '../git/hostGitPolicy.js';
import { WORKLOAD_NICENESS } from '../workloadPriority.js';
import { jobPrincipal, principalKey, SERVICE_PRINCIPAL, type Principal } from './Principal.js';
import { PrincipalAccounts, type OsAccount } from './PrincipalAccounts.js';
import { detectIsolationHost, type IsolationHost } from './isolationHost.js';
import { buildIsolatedLaunch } from './principalLaunch.js';
import { ensureOwnedDir, ensureSharedTree, exposeToolDirs, mkdirWithMode, projectTreeAllowed, protectedHardlinks, shareTree, tightenDataDir, type ProjectTreeRoots } from './dataDirModes.js';
import { PrincipalSockets, socketDirFor, socketPathFor } from './PrincipalSockets.js';
import { writeFileForAccount } from './safeOwnedFile.js';
import { disabledReport, execLaunch, runSelfCheck, type IsolationReport } from './isolationSelfCheck.js';
import { LoopbackGuard } from './LoopbackGuard.js';
import { registerIsolation, type IsolatedLaunchRequest, type IsolatedLaunchResult } from './isolationRegistry.js';
import { BootTaint } from './bootTaint.js';
import { liveProcTable, snapshotProcesses, unaccountedRootProcesses, type ProcTable } from './rootCensus.js';
import { PrivateTreeStore, type PrivateTreeRecord } from './privateTrees.js';

export class IsolationLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IsolationLaunchError';
  }
}

export interface IsolationPolicyDeps {
  dataDir: string;
  ownerHome: string;
  /** The switch, read on every launch (a settings row, not a cached flag): flipping it needs no restart. */
  enabled(): boolean;
  accounts: PrincipalAccounts;
  /**
   * Whether a job is a private browser job: it runs in a tree no other uid can write (its own, under
   * `private-trees/`), holds no shared group, and its launch anywhere else is refused. True from the job's creation
   * (JobPrivacy.makePrivate), so a job never stops being private under a running process.
   */
  isPrivateJob(jobId: string): boolean;
  /**
   * Records a branch a private job publishes as that job's for good (JobPrivacy.recordBranch), BEFORE it lands in the
   * shared repo: the merge guard, worktree creation and the repo routes refuse it to everyone but the member.
   */
  recordPrivateBranch?(jobId: string, branch: string): void;
  /** The request handler the TCP listener uses; principal sockets serve the same one. */
  requestHandler(req: IncomingMessage, res: ServerResponse): void | Promise<void>;
  /** Directories under the owner's HOME holding the coder CLIs (runtimeToolBinds); opened for traversal. */
  toolDirs(): string[];
  /**
   * The only places a project tree may be shared with isolated jobs: the projects base (config/paths.ts) and the
   * worktrees root. A tree must sit strictly under one. Default: the owner's HOME and `~/worktrees`.
   */
  projectRoots?(): string[];
  socketRoot?: string;
  host?: IsolationHost;
  /** Write the system gitconfig and the kernel knobs on activation (default). Tests turn this off. */
  systemEffects?: boolean;
  /**
   * The loopback guard (LoopbackGuard.ts): no other uid talks to a private job's ports. Default: the machine's
   * (nftables) when `systemEffects` is on, none otherwise (a test passes its own, on a table of its own).
   */
  loopbackGuard?: LoopbackGuard | null;
  /** Where the jobs-only gitconfig is written (`GIT_CONFIG_SYSTEM` for principals). Default `/etc/runhq/gitconfig`. */
  gitConfigPath?: string;
  /** A test seam: force a principal's HOME, to prove a HOME owned by another account refuses the launch. */
  homeOverride?(p: Principal): string | null;
  /** The pids of job/member workloads this process started that are NOT isolated (started while the switch was off). */
  unisolatedPids?(): number[];
  /** Stop (so they relaunch isolated) the workloads of a pid: the restore path respawns a job's terminals. */
  relaunchPid?(pid: number): void;
  /**
   * The boot's record of unisolated launches and its process baseline (bootTaint.ts).
   * The server makes ONE at its start (`/run/runhq-isolation`) and hands it here and to the launch recorder. Default:
   * under the data dir.
   */
  bootTaint?: BootTaint;
  /** The process table the root census reads (default: the live /proc). */
  procTable?: ProcTable;
  /** Only these pids are judged by the root census (tests: what the test made). Default: every process. */
  rootCensusCandidates?(): number[];
  /**
   * Where a private browser job's tree starts from: the project's reviewed upstream,
   * which root fetches into a server-held copy no job can write, and whose commit it pins at the job's creation. Null
   * (or absent): the project has none, and the tree starts empty. Never a shared tree's refs: any collaborative job
   * can move those.
   */
  privateBase?(projectId: string | null): Promise<PrivateBaseSource | null>;
  /** How often the full self-check is re-run while the switch is on (default {@link SELF_CHECK_INTERVAL_MS}; 0: never). */
  selfCheckIntervalMs?: number;
  log?: (msg: string) => void;
}

/** The full self-check's period while the switch is on; the kernel guards are also re-read on every availability ask. */
export const SELF_CHECK_INTERVAL_MS = 5 * 60_000;

/** The jobs-only gitconfig, default location. Root's own git never reads it (`GIT_CONFIG_SYSTEM` names it per launch). */
export const DEFAULT_JOBS_GITCONFIG = '/etc/runhq/gitconfig';

export const DEFAULT_SOCKET_ROOT = '/run/runhq';
/** Under the data dir: each principal's private `/tmp`, in a root-owned parent (see privateTmpFor). */
export const PRINCIPAL_TMP_DIR = 'principal-tmp';
export const SWITCH_OFF_REASON = 'Turn on Isolate jobs in Server settings to use your browser in jobs.';

/**
 * A reviewed upstream a private job's tree is seeded from: a URL root fetches (an https remote, never a path a job can
 * write) and the ref there. `env` carries a credential for the fetch as git config in the environment
 * (`GIT_CONFIG_COUNT`…), never in an argv another uid could read.
 */
export interface PrivateBaseSource {
  url: string;
  ref: string;
  env?: Record<string, string>;
}

/** Whether private browser jobs may start here, why not, and whether only a restart of the machine can change that. */
export interface BrowserJobsAvailability {
  available: boolean;
  reason: string | null;
  /** Only a restart of the workspace machine makes them available (something ran unisolated on this boot). */
  restartRequired?: boolean;
}

export class IsolationPolicy {
  readonly host: IsolationHost;
  readonly sockets: PrincipalSockets;
  private readonly socketRoot: string;
  /** Which project trees are shared already: root's alone (the data dir's `isolation/`), never inside a tree. */
  private readonly sharedTreeMarkers: string;
  private activated = false;
  private workGid: number | null = null;
  private report: IsolationReport;
  private selfCheck: Promise<IsolationReport> | null = null;
  private readonly log: (msg: string) => void;
  private readonly gitConfigPath: string;
  /** Homes prepared in this process, so a launch of a live principal costs one stat, not a walk. */
  private readonly preparedHomes = new Set<string>();
  /** The private jobs' trees, persisted root-only (privateTrees.ts): they survive a restart (§13.2, §13.3). */
  private readonly privateTrees: PrivateTreeStore;
  /**
   * A random per-activation nonce, kept root-only under the data dir. Mixed into a job's browser token so a token
   * copied while the switch was off (or during a previous activation) is useless after it is (re)turned on.
   */
  private activationNonce = '';
  /** The switch as this process last saw it (null: not yet), to tell an OFF→ON from a restart while it stayed on. */
  private lastSwitch: boolean | null = null;
  /** Re-runs the full self-check while the switch is on (the guards it proves can be changed under a running server). */
  private selfCheckTimer: ReturnType<typeof setInterval> | null = null;
  /** No other uid talks to a private job's ports (null: a test without system effects). */
  private readonly loopback: LoopbackGuard | null;
  /** Why the loopback guard could not be installed at activation, or null. */
  private loopbackFailure: string | null = null;
  /** The boot's unisolated-launch record (§13.1). */
  readonly bootTaint: BootTaint;
  private readonly procTable: ProcTable;
  /** The root processes present when this boot's first server came up (rootCensus.ts); null where there is none. */
  private readonly baseline: ReadonlySet<string> | null;
  /** When the switch was last turned on in this process (clock ticks since boot): the root census's epoch. */
  private epochTicks = 0;

  constructor(private readonly deps: IsolationPolicyDeps) {
    this.host = deps.host ?? detectIsolationHost();
    this.loopback = deps.loopbackGuard !== undefined ? deps.loopbackGuard : deps.systemEffects !== false ? new LoopbackGuard() : null;
    this.socketRoot = deps.socketRoot ?? DEFAULT_SOCKET_ROOT;
    this.sharedTreeMarkers = path.join(deps.dataDir, 'isolation', 'shared-trees');
    this.gitConfigPath = deps.gitConfigPath ?? DEFAULT_JOBS_GITCONFIG;
    this.log = deps.log ?? ((m) => console.log(m));
    this.report = disabledReport(SWITCH_OFF_REASON);
    // The server hands its one record (/run/runhq-isolation, shared with the boot-hooks runner); a policy built without
    // one keeps it under its own data dir (a test's), never the machine's.
    this.bootTaint = deps.bootTaint ?? new BootTaint(path.join(deps.dataDir, 'isolation', 'boot'), undefined, this.log);
    this.procTable = deps.procTable ?? liveProcTable;
    this.privateTrees = new PrivateTreeStore(path.join(deps.dataDir, 'isolation', 'private-trees.json'), this.log);
    // The boot's process baseline is taken by its FIRST server, now, before this one launches anything (the policy is
    // built before any workload starts); later servers of the same boot read it back.
    this.baseline = this.host.blocker ? null : this.bootTaint.baseline(() => snapshotProcesses(this.procTable));
    this.sockets = new PrincipalSockets({
      root: this.socketRoot,
      handler: (req, res) => deps.requestHandler(req, res),
      own: (dir, p) => {
        // The socket file itself must be the principal's: connecting needs write permission on it, and listen()
        // made it root's. The dir holds one file, so re-owning the whole of it every time is nothing.
        // Only the dir and the socket files directly in it, each with lchown: never a walk, never through a link the
        // principal may have put there.
        const a = this.deps.accounts.forPrincipal(p);
        ensureOwnedDir(dir, a.uid, a.gid);
        for (const name of fs.readdirSync(dir)) {
          const entry = path.join(dir, name);
          const st = fs.lstatSync(entry);
          if (st.isSocket() && (st.uid !== a.uid || st.gid !== a.gid)) fs.lchownSync(entry, a.uid, a.gid);
        }
      },
    });
    this.register();
  }

  /** Make this policy the one every launch asks (isolationRegistry). The constructor does; tests that swap it back too. */
  register(): void {
    registerIsolation({
      active: () => this.active(),
      launch: (req) => this.launch(req),
      homeFor: (p) => this.homeFor(p),
      accountFor: (p) => { const a = this.deps.accounts.forPrincipal(p); return { uid: a.uid, gid: a.gid }; },
      git: (cwd, args, env) => this.gitLaunch(cwd, args, env),
      noteRootGit: (cwd) => this.noteRootGit(cwd),
      privateTreeOf: (jobId) => this.privateTreeOf(jobId),
      ready: (p) => this.sockets.ensure(p).then(() => undefined),
    });
  }

  /** The switch is on. Every launch asks this; activation happens on the first true answer. */
  active(): boolean {
    const on = this.deps.enabled();
    if (on && !this.activated) this.activate();
    if (on !== this.lastSwitch) this.switchTurned(on);
    this.markSwitch(on);
    return on;
  }

  /**
   * The switch as this process last saw it changed (or is seen for the first time). Each OFF→ON is a NEW activation
   * with a NEW nonce: a browser token computed — or a nonce read — while the switch was
   * off, or during an earlier activation, never verifies again. Off clears it, on disk too, so the next activation
   * cannot reuse it. The first sight of the switch ON in a process (a restart while it stayed on) keeps the nonce on
   * disk, so the shells of running jobs keep working tokens.
   */
  private switchTurned(on: boolean): void {
    const firstSight = this.lastSwitch === null;
    this.lastSwitch = on;
    const file = path.join(this.deps.dataDir, 'isolation', 'activation-nonce');
    if (!on) {
      this.activationNonce = '';
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // a read-only data dir (tests)
      }
      return;
    }
    this.activationNonce = (firstSight ? readNonce(file) : null) ?? mintNonce(file);
    try {
      this.epochTicks = this.procTable.nowTicks();
    } catch {
      this.epochTicks = Number.MAX_SAFE_INTEGER; // no clock: no child of the server is accounted for by its start time
    }
  }

  /** `<dataDir>/.isolate-jobs` mirrors the switch for the boot-time shell (the entrypoint, the boot-hooks runner). */
  private markSwitch(on: boolean): void {
    const marker = path.join(this.deps.dataDir, '.isolate-jobs');
    try {
      const exists = fs.existsSync(marker);
      if (on && !exists) fs.writeFileSync(marker, '', { mode: 0o600 });
      else if (!on && exists) fs.rmSync(marker, { force: true });
    } catch {
      // a read-only data dir (tests): the marker is advisory
    }
  }

  /** The current report: the switch's state and, when on, what the self-check proved. */
  currentReport(): IsolationReport {
    if (!this.active()) return disabledReport(SWITCH_OFF_REASON);
    return this.report;
  }

  /**
   * Private browser jobs may start: the switch is on, the self-check held, the kernel guards it proved are STILL in
   * place (re-read live: fs.protected_hardlinks, fs.protected_symlinks, /proc hidepid — someone turning one off after
   * the check must not leave browser jobs offered), AND no job workload is still running as root (one started before
   * the switch could read a private job's tokens or files — §5.7a). All cheap (a few /proc reads and one /proc walk),
   * run on demand; the full self-check is re-run on a timer and before every browser job starts (verifyBrowserJobs).
   */
  browserJobsAvailable(): BrowserJobsAvailability {
    const r = this.currentReport();
    if (!r.available) return { available: r.available, reason: r.reason };
    const lost = liveGuardFailures();
    if (lost.length > 0) {
      return { available: false, reason: `Isolation no longer holds on this machine (${lost.join(', ')} changed since it was checked), so jobs cannot use your browser.` };
    }
    // Something job- or member-controlled ran as root on this boot (§13.1): whatever it left behind, only a restart of
    // the machine is sure to remove it. Not restarted automatically: the owner chooses when.
    const taint = this.bootTaint.read();
    if (taint) {
      const what = taint.untrustworthy ? `the record of what ran is not trustworthy: ${taint.reasons[0]}` : `first: ${taint.reasons[0] ?? 'a workload'}`;
      return {
        available: false,
        restartRequired: true,
        reason: `Something ran without isolation on this machine since it started (${what}), and it could have left something behind that reaches a private job. Restart the workspace machine (Server settings › Machine › Restart) to use your browser in jobs.`,
      };
    }
    const stale = this.unisolatedWorkloads();
    if (stale.length > 0) {
      return { available: false, reason: `${stale.length} job process(es) started before Isolate jobs was turned on are still running as root; they are being relaunched isolated. Try again in a moment.` };
    }
    // The second check: every root process on the machine is accounted for (rootCensus.ts).
    const unaccounted = this.unaccountedRootProcesses();
    if (unaccounted.length > 0) {
      const first = unaccounted.slice(0, 3).map((p) => `${p.pid} ${p.cmd}`).join('; ');
      return {
        available: false,
        restartRequired: true,
        reason: `${unaccounted.length} process(es) run as root on this machine that RunHQ did not start isolated (${first}). Restart the workspace machine (Server settings › Machine › Restart) to use your browser in jobs.`,
      };
    }
    return { available: true, reason: null };
  }

  /** The root census (rootCensus.ts): uid-0 processes nothing accounts for, since the switch was turned on. */
  unaccountedRootProcesses(): ReturnType<typeof unaccountedRootProcesses> {
    return unaccountedRootProcesses({
      table: this.procTable,
      serverPid: process.pid,
      epochTicks: this.epochTicks,
      baseline: this.baseline,
      candidates: this.deps.rootCensusCandidates?.(),
    });
  }

  /** Root git is about to run in `cwd` with the switch off: a tree jobs or members write taints the boot (§13.1). */
  private noteRootGit(cwd: string): void {
    if (this.host.blocker) return; // no isolation is possible here: no browser job ever is, nothing to protect
    let writable: boolean;
    try {
      writable = this.gitPrincipalFor(cwd) !== null;
    } catch {
      writable = true; // owned by a stranger uid: certainly not root's own
    }
    if (writable) this.bootTaint.record(`the server's git ran as root in ${cwd}, a tree jobs can write`);
  }

  /** The whole self-check, run again now, then {@link browserJobsAvailable}: what a browser job's start awaits. */
  async verifyBrowserJobs(): Promise<BrowserJobsAvailability> {
    if (!this.active()) return { available: false, reason: SWITCH_OFF_REASON };
    await this.runSelfCheck();
    return this.browserJobsAvailable();
  }

  /**
   * Everything that must be true before the first isolated launch. Idempotent per process; a failure of a
   * best-effort layer is logged, a failure of a required one makes the self-check report say so.
   */
  activate(): void {
    if (this.activated) return;
    this.activated = true;
    if (this.host.blocker) {
      this.report = disabledReport(`Jobs cannot be isolated on this machine: ${this.host.blocker}.`);
      this.log(`[isolation] ${this.host.blocker}`);
      return;
    }
    try {
      const changed = tightenDataDir(this.deps.dataDir, this.deps.ownerHome);
      if (changed.length) this.log(`[isolation] closed ${changed.length} path(s) under the data dir to other users`);
    } catch (err) {
      this.log(`[isolation] could not tighten the data dir: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.workGid = this.deps.accounts.ensureWorkGroup();
    const sync = this.deps.accounts.syncAll();
    if (sync.failed) this.log(`[isolation] ${sync.failed}/${sync.total} account(s) could not be written to /etc/passwd`);
    if (this.workGid !== null) {
      // The worktrees root itself (not its contents): `git worktree add` by a job needs to create entries in it.
      const worktrees = path.join(this.deps.ownerHome, 'worktrees');
      if (fs.existsSync(worktrees)) shareTree(worktrees, this.workGid, undefined, 1);
    }
    try {
      exposeToolDirs(this.deps.ownerHome, this.deps.toolDirs());
    } catch (err) {
      this.log(`[isolation] could not expose the coder CLIs: ${err instanceof Error ? err.message : String(err)}`);
    }
    // The jobs-only gitconfig is written to the deps' own path (a test's data dir, `/etc/runhq/gitconfig` in
    // production): not a machine-wide effect, so it is written even when the machine-wide ones are held.
    this.systemGitConfig();
    if (this.deps.systemEffects !== false) {
      this.kernelKnobs();
    }
    mkdirWithMode(this.socketRoot, 0o755);
    this.installLoopbackGuard();
    void this.runSelfCheck();
    const every = this.deps.selfCheckIntervalMs ?? SELF_CHECK_INTERVAL_MS;
    if (every > 0 && !this.selfCheckTimer) {
      this.selfCheckTimer = setInterval(() => {
        if (this.deps.enabled()) void this.runSelfCheck();
      }, every);
      this.selfCheckTimer.unref?.();
    }
  }

  /**
   * The loopback guard, for every private job this server has an account for (each is protected again at its launch).
   * A failure is kept for the self-check, which then withholds browser jobs; a private job's launch is refused.
   */
  private installLoopbackGuard(): void {
    if (!this.loopback) return;
    try {
      const blocker = this.loopback.blocker();
      if (blocker) throw new Error(blocker);
      const privateUids = this.deps.accounts.jobAccounts()
        .filter((a) => a.principal.kind === 'job' && this.deps.isPrivateJob(a.principal.id))
        .map((a) => a.uid);
      this.loopback.install(privateUids);
      this.loopbackFailure = null;
    } catch (err) {
      this.loopbackFailure = err instanceof Error ? err.message : String(err);
      this.log(`[isolation] loopback guard: ${this.loopbackFailure}`);
    }
  }

  /**
   * The gitconfig jobs read (their HOME is not the owner's), written to a file of its own and named by
   * `GIT_CONFIG_SYSTEM` in each principal's environment — NEVER the machine-wide `/etc/gitconfig`, which the server's
   * own root git reads. In particular `safe.directory = *` lives only here: root git must never be told to trust
   * every directory, or a repo config in a job-writable tree would run as root. Jobs are deprivileged, so trusting
   * foreign-owned checkouts for them is safe; `core.sharedRepository=group` keeps a shared repo's new files
   * group-writable; the credential helper answers over the job's own socket.
   */
  private systemGitConfig(): void {
    const body =
      '# Written by RunHQ job isolation. Read only by isolated jobs (GIT_CONFIG_SYSTEM),\n' +
      '# never by the server\'s own root git. safe.directory=* is confined here: root must not trust job-writable trees.\n' +
      '[safe]\n\tdirectory = *\n' +
      '[core]\n\tsharedRepository = group\n' +
      '[credential]\n\thelper = /usr/local/bin/runhq-git-credential\n\tuseHttpPath = true\n';
    try {
      mkdirWithMode(path.dirname(this.gitConfigPath), 0o755);
      writeFileForAccount(this.gitConfigPath, body, 0, 0, 0o644); // every job reads it: 0644 whatever the umask
    } catch (err) {
      this.log(`[isolation] could not write ${this.gitConfigPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (this.deps.systemEffects !== false) {
      // Earlier builds set these machine-wide (`git config --system`), where root's OWN git reads them — telling root
      // to trust every job-writable tree. Remove them from the system gitconfig; isolated jobs get them from the
      // jobs-only file above (GIT_CONFIG_SYSTEM). Best effort: a machine that never set them exits non-zero, fine.
      for (const key of ['safe.directory', 'core.sharedRepository']) {
        spawnSync('git', ['config', '--system', '--unset-all', key], { stdio: 'ignore', timeout: 5000 });
      }
    }
  }

  /** The current activation nonce (empty while the switch is off): bound into a job's browser token. */
  currentActivationNonce(): string {
    this.active();
    return this.activationNonce;
  }

  /** Best effort, root only: hide other users' processes; defang symlink/hardlink games in the sticky /tmp. */
  private kernelKnobs(): void {
    if (!this.host.mount) return;
    spawnSync(this.host.mount, ['-o', 'remount,hidepid=invisible', '/proc'], { stdio: 'ignore', timeout: 5000 });
    for (const [knob, value] of [['fs.protected_symlinks', '1'], ['fs.protected_hardlinks', '1'], ['fs.protected_regular', '2'], ['fs.protected_fifos', '2']]) {
      try {
        fs.writeFileSync(`/proc/sys/${knob.replace(/\./g, '/')}`, value);
      } catch {
        // read-only /proc/sys (the dev container): the uid separation does not depend on these
      }
    }
  }

  // ---- homes --------------------------------------------------------------------------------------------------

  /**
   * Where a principal's HOME is — one per job (never shared): keying it by anything two jobs can coincide on (a
   * channel, an agent) let B read A's transcripts and plant A's `.bashrc`, so it is keyed by the job id alone.
   */
  homeFor(p: Principal): string {
    const override = this.deps.homeOverride?.(p);
    if (override) return override;
    if (p.kind === 'job') return coderHomeDirFor(this.deps.dataDir, `job-${p.id}`);
    if (p.kind === 'member') return path.join(this.deps.dataDir, 'principals', `member-${p.id}`);
    if (p.kind === 'tool') return path.join(this.deps.dataDir, 'principals', `tool-${p.id}`);
    return path.join(this.deps.dataDir, 'principals', 'service');
  }

  socketPathFor(p: Principal): string {
    return socketPathFor(this.socketRoot, p);
  }

  /**
   * A principal's HOME, owned by it: the coder CLIs signed in (the owner's credentials mirrored, as confined coders
   * have them), a login profile, its tmp. Prepared by root, then handed over whole.
   */
  private prepareHome(p: Principal, account: OsAccount, cwd: string | undefined): string {
    // A private job's tree is never pre-trusted for its coder (§13.2): what is in it is untrusted until the member's
    // own job creates or approves it (Claude Code's folder-trust question, asked in the job's own terminal).
    if (p.kind === 'job' && this.privateTrees.get(p.id)) cwd = undefined;
    const home = this.homeFor(p);
    const key = `${principalKey(p)}@${home}`;
    // A HOME that already belongs to ANOTHER job's account is never re-owned (that would hand B ownership of A's home
    // and whatever A wrote there): the launch is refused instead.
    const existing = lstatOrNull(home);
    if (existing && existing.isDirectory() && existing.uid !== 0 && existing.uid !== account.uid) {
      const owner = this.deps.accounts.byUid(existing.uid);
      if (!owner || principalKey(owner.principal) !== principalKey(p)) {
        throw new IsolationLaunchError(`${home} belongs to another account (uid ${existing.uid}); refusing to run ${principalKey(p)} there.`);
      }
    }
    // Only a HOME that is already this account's is used as it is. One that exists root-owned is NEVER adopted: a job
    // that ran as root while the switch was off could have pre-planted it (a hardlink to remote-browser.key inside),
    // so it is set aside whole into a root-only quarantine and a fresh one made (ensureOwnedDir, §12.3). From then on
    // root never writes into it by path: everything below runs AS the principal (homePlan.ts), so a link it plants
    // reaches only what it could write itself.
    ensureOwnedDir(home, account.uid, account.gid);
    if (!this.preparedHomes.has(key)) {
      try {
        prepareCoderHome(home, this.deps.ownerHome, cwd);
        applyHomePlan(home, [
          ...['.npm-global/bin', '.local/bin', '.pm2'].map((rel) => ({ op: 'mkdir' as const, rel })),
          ...Object.entries(HOME_SEED).map(([rel, body]) => ({ op: 'write' as const, rel, b64: Buffer.from(body).toString('base64'), mode: 0o600, when: 'absent' as const })),
        ]);
      } catch (err) {
        this.log(`[isolation] could not prepare ${home}: ${err instanceof Error ? err.message : String(err)}`);
      }
      this.preparedHomes.add(key);
    } else if (cwd) {
      // A new working directory for a known home: only the trust entry.
      try {
        prepareCoderHome(home, this.deps.ownerHome, cwd);
      } catch {
        // a missing trust entry costs one prompt
      }
    }
    return home;
  }

  /** The real roots a project tree may sit under, and the real paths it may never touch. */
  private treeRoots(): ProjectTreeRoots {
    const real = (p: string): string | null => {
      try {
        return fs.realpathSync(p);
      } catch {
        return null;
      }
    };
    const allowedUnder = (this.deps.projectRoots?.() ?? [this.deps.ownerHome, path.join(this.deps.ownerHome, 'worktrees')])
      .map(real)
      .filter((p): p is string => p !== null);
    const protectedPaths = [this.deps.ownerHome, this.deps.dataDir].map(real).filter((p): p is string => p !== null);
    return { allowedUnder, protectedPaths };
  }

  /**
   * The real, allowed project tree a launch directory belongs to, or an {@link IsolationLaunchError}. Symlinks are
   * followed HERE, once, so that what gets shared is what is really on disk — and judged by an allowlist: strictly
   * under a project root, never the owner's HOME or the data dir, never a system path.
   */
  assertShareable(dir: string): string {
    let realDir: string;
    try {
      realDir = fs.realpathSync(dir);
    } catch (err) {
      throw new IsolationLaunchError(`${dir} cannot be resolved: ${err instanceof Error ? err.message : String(err)}`);
    }
    const top = projectRootOf(realDir);
    const verdict = projectTreeAllowed(top, this.treeRoots());
    if (!verdict.ok) {
      throw new IsolationLaunchError(`This project's folder cannot be shared with isolated jobs: ${verdict.reason}. Move the project into a folder of its own under the projects directory.`);
    }
    return top;
  }

  /** The project tree of a launch, group-shared — only ever an allowed tree (see {@link assertShareable}). */
  private shareProjectOf(cwd: string | undefined): void {
    if (!cwd || this.workGid === null) return;
    // Root re-groups trees jobs can write to: a hardlink a job made there to a file of root's would be re-grouped and
    // made group-writable with them. Only where the kernel refuses such links (fs.protected_hardlinks), or not at all.
    if (!protectedHardlinks()) {
      throw new IsolationLaunchError('fs.protected_hardlinks is off on this machine, so project folders cannot be shared with isolated jobs safely. Turn Isolate jobs off, or let the machine set it (Server settings › Isolate jobs explains).');
    }
    const top = this.assertShareable(cwd);
    ensureSharedTree(top, this.workGid, this.sharedTreeMarkers);
    // A worktree's index, HEAD and locks live in the main checkout's `.git/worktrees/<name>`; its objects and refs
    // in the main `.git`. Share that too, or the job can read its files and commit nothing. A `.git` file can name
    // any directory as the gitdir, so the common dir is judged like a tree of its own.
    const common = gitCommonDirOf(top);
    if (!common) return;
    let realCommon: string;
    try {
      realCommon = fs.realpathSync(common);
    } catch {
      return;
    }
    if (realCommon === path.join(top, '.git')) return;
    const verdict = projectTreeAllowed(realCommon, this.treeRoots());
    if (!verdict.ok) throw new IsolationLaunchError(`This worktree's repository cannot be shared with isolated jobs: ${verdict.reason}.`);
    ensureSharedTree(realCommon, this.workGid, this.sharedTreeMarkers);
  }

  // ---- launches -----------------------------------------------------------------------------------------------

  /** The isolated launch of a workload. Throws when the switch is on and the host cannot honour it. */
  launch(req: IsolatedLaunchRequest): IsolatedLaunchResult {
    if (!this.activated) this.activate();
    if (this.host.blocker || !this.host.sh || !this.host.setpriv) {
      throw new IsolationLaunchError(`Isolate jobs is on, but ${this.host.blocker ?? 'this host cannot isolate'}. Turn it off in Server settings or fix the machine.`);
    }
    const account = this.deps.accounts.forPrincipal(req.principal);
    // A private browser job holds NO shared group (so no shared tree is writable to it, and none of its files to
    // anyone) and runs only in its own private tree; a tool holds none either. Everyone else shares the work group.
    const privateJobId = req.principal.kind === 'job' && this.deps.isPrivateJob(req.principal.id) ? req.principal.id : null;
    const collaborative = privateJobId === null && req.principal.kind !== 'tool';
    if (collaborative) this.shareProjectOf(req.cwd);
    else if (privateJobId !== null) this.assertInPrivateTree(privateJobId, req.cwd);
    // A private job's uid is guarded before anything of it runs: no other uid ever completes a connection to a port
    // it listens on (LoopbackGuard). Unguardable, it does not run.
    if (privateJobId !== null && this.loopback) {
      try {
        this.loopback.protect(account.uid);
      } catch (err) {
        throw new IsolationLaunchError(`This private job cannot start: its ports could not be closed to other jobs (${err instanceof Error ? err.message : String(err)}).`);
      }
    }
    const home = this.prepareHome(req.principal, account, req.cwd);
    const socketDir = socketDirFor(this.socketRoot, req.principal);
    ensureOwnedDir(socketDir, account.uid, account.gid);
    this.sockets.ensure(req.principal).catch((err) => this.log(`[isolation] socket for ${principalKey(req.principal)}: ${err instanceof Error ? err.message : String(err)}`));

    const tmpDir = this.privateTmpFor(account);
    // A tool (OpenClaw) may be handed named server secrets it needs to work; nothing else ever is.
    const allowed = req.principal.kind === 'tool' ? new Set(req.passSecrets ?? []) : new Set<string>();
    const env = this.principalEnv(req.env, account, home, tmpDir, allowed);
    const launch = buildIsolatedLaunch({
      uid: account.uid,
      gid: account.gid,
      groups: collaborative && this.workGid !== null ? [this.workGid] : [],
      joinCgroups: [req.workloadJoinPath, ...(req.joinCgroups ?? [])].filter((p): p is string => !!p),
      tmpDir,
      tools: { sh: this.host.sh, setpriv: this.host.setpriv, unshare: this.host.privateTmp ? this.host.unshare : null, mount: this.host.privateTmp ? this.host.mount : null, nice: this.host.nice, chown: this.host.chown, tty: this.host.tty },
      command: req.command,
      args: req.args,
      niceness: req.niceness ?? WORKLOAD_NICENESS,
      env,
    });
    if (launch.skippedEnv.length) this.log(`[isolation] ${principalKey(req.principal)}: left out environment variable(s) no POSIX shell can pass: ${launch.skippedEnv.join(', ')}`);
    // `launch.env` is what the ROOT part is spawned with (a fixed PATH and the opaque carriers of `env`): nothing of
    // the workload's environment is read by root's shell, setpriv or dynamic loader (principalLaunch.ts).
    return { command: launch.command, args: launch.args, env: launch.env };
  }

  /**
   * The principal's private `/tmp` (bound over `/tmp` by the root part, and its TMPDIR): `<dataDir>/principal-tmp/
   * <account>`, owned by the principal, in a ROOT-owned parent it cannot write. Never inside its HOME: root's `mount
   * --bind` resolves this path before the drop, and a directory in the principal's own HOME it could swap for a link.
   */
  private privateTmpFor(account: OsAccount): string {
    const parent = path.join(this.deps.dataDir, PRINCIPAL_TMP_DIR);
    mkdirWithMode(parent, 0o711);
    const st = fs.lstatSync(parent);
    if (!st.isDirectory() || st.uid !== 0) throw new IsolationLaunchError(`${parent} is not a root-owned directory; refusing to bind a private /tmp from it.`);
    if ((st.mode & 0o7777) !== 0o711) fs.chmodSync(parent, 0o711);
    const dir = path.join(parent, account.name);
    ensureOwnedDir(dir, account.uid, account.gid);
    return dir;
  }

  /** The environment of an isolated process: its own HOME and tmp, its socket, and none of the server's secrets. */
  private principalEnv(base: NodeJS.ProcessEnv, account: OsAccount, home: string, tmpDir: string, allowedSecrets: ReadonlySet<string> = new Set()): Record<string, string> {
    const env: Record<string, string> = {};
    const secret = new Set<string>(SERVER_SECRETS.filter((k) => !allowedSecrets.has(k)));
    const refused: string[] = [];
    for (const [k, v] of Object.entries(base)) {
      if (v === undefined || secret.has(k)) continue;
      // Loader variables (LD_PRELOAD, GCONV_PATH, …) are refused: no workload is given one.
      if (isLoaderEnvName(k)) refused.push(k);
      else env[k] = v;
    }
    if (refused.length) this.log(`[isolation] ${principalKey(account.principal)}: refused loader variable(s) ${refused.join(', ')} in its environment`);
    delete env.CLAUDE_CONFIG_DIR; // the owner's live sign-in slot is root's; the job has its mirror in ~/.claude
    env.HOME = home;
    env.USER = account.name;
    env.LOGNAME = account.name;
    env.TMPDIR = tmpDir;
    env.NPM_CONFIG_PREFIX = path.join(home, '.npm-global');
    env.PM2_HOME = path.join(home, '.pm2');
    env.RUNHQ_API_SOCKET = this.socketPathFor(account.principal);
    // The jobs-only gitconfig (safe.directory=*, the credential helper): named here, so root's own git never reads it.
    env.GIT_CONFIG_SYSTEM = this.gitConfigPath;
    const own = [path.join(home, '.npm-global', 'bin'), path.join(home, '.local', 'bin')];
    env.PATH = [...own, ...(env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(':').filter((d) => d && !own.includes(d))].join(':');
    return env;
  }

  // ---- self-check ---------------------------------------------------------------------------------------------

  /** Run (or re-run) the probe as a throwaway principal; the report is what the UI and the browser gate read. */
  runSelfCheck(): Promise<IsolationReport> {
    if (this.selfCheck) return this.selfCheck;
    this.selfCheck = this.doSelfCheck().finally(() => {
      this.selfCheck = null;
    });
    return this.selfCheck;
  }

  private async doSelfCheck(): Promise<IsolationReport> {
    const probe = jobPrincipal('__selfcheck__');
    const foreign = jobPrincipal('__selfcheck_other__');
    try {
      // In the shared /tmp itself — what a principal's private /tmp is bound over — never $TMPDIR, which on a workspace
      // machine is elsewhere (/app/data/tmp): a canary there is always visible, and the probe could never pass.
      const canary = path.join('/tmp', `.runhq-isolation-canary-${process.pid}`);
      fs.writeFileSync(canary, '', { mode: 0o644 });
      const foreignAccount = this.deps.accounts.forPrincipal(foreign);
      ensureOwnedDir(socketDirFor(this.socketRoot, foreign), foreignAccount.uid, foreignAccount.gid);
      const sharedTree = path.join(this.deps.dataDir, 'principals', 'selfcheck-tree');
      mkdirWithMode(sharedTree, 0o755);
      if (this.workGid !== null) shareTree(sharedTree, this.workGid);
      const launch = this.launch({ command: this.host.sh!, args: ['-c', '"$0"', 'placeholder'], env: process.env, principal: probe, cwd: undefined });
      // The placeholder makes the argv shape identical to a real launch; the script replaces the last argument.
      const targets = {
        serverPid: process.pid,
        secretFiles: ['remote-browser.key', 'server.db', '.runhq-cred-token'].map((f) => path.join(this.deps.dataDir, f)).filter((f) => fs.existsSync(f)),
        sharedTmpCanary: canary,
        foreignSocketDir: socketDirFor(this.socketRoot, foreign),
        ownSocketDir: socketDirFor(this.socketRoot, probe),
        sharedTree,
      };
      const report = await runSelfCheck(targets, async (script) => {
        const args = [...launch.args];
        args[args.length - 2] = script; // sh -c <script> placeholder → the probe's script
        args[args.length - 1] = 'selfcheck';
        return execLaunch(launch.command, args, launch.env);
      });
      fs.rmSync(canary, { force: true });
      if (this.loopback) {
        const failure = await this.probeLoopback(foreignAccount, this.deps.accounts.forPrincipal(probe));
        report.probes.push({ name: 'loopback guard', required: true, ok: failure === null, ...(failure ? { detail: failure } : {}) });
        if (failure && report.available) {
          report.available = false;
          report.reason = `Another job could reach a private job's ports over loopback: ${failure}.`;
        }
      }
      this.report = report;
      this.log(`[isolation] self-check: level=${report.level} available=${report.available}${report.reason ? ` (${report.reason})` : ''}`);
      return report;
    } catch (err) {
      const reason = `Isolation could not be checked: ${err instanceof Error ? err.message : String(err)}`;
      this.report = disabledReport(reason);
      this.report.enabled = true;
      this.log(`[isolation] ${reason}`);
      return this.report;
    } finally {
      await this.sockets.close(probe).catch(() => undefined);
    }
  }

  /**
   * The loopback guard, proved: installed as recorded (read back from the kernel), and live — a listener as the
   * throwaway `guarded` principal (protected for good: it is never a real job) is unreachable to the `other`
   * principal's uid and reachable to its own. Null when it holds; otherwise why not.
   */
  private async probeLoopback(guarded: OsAccount, other: OsAccount): Promise<string | null> {
    if (!this.loopback) return null;
    if (this.loopbackFailure) return this.loopbackFailure;
    try {
      this.loopback.protect(guarded.uid);
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
    const readBack = this.loopback.verify();
    if (readBack) return readBack;
    return probeLoopbackLive(guarded, other);
  }

  // ---- the server's own git -----------------------------------------------------------------------------------

  /**
   * The server's `git` in `cwd`, as the account that owns the tree when it is one jobs can write — the service
   * account for a shared project tree, the job itself for its private tree — never root there. Null when `cwd` is no
   * job's to write (a bare mirror root made, a system path): the caller runs root git as before. The hardening `-c`
   * set is still applied as defence in depth.
   */
  gitLaunch(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): (IsolatedLaunchResult & { principal: Principal }) | null {
    if (!this.active()) return null;
    const principal = this.gitPrincipalFor(cwd);
    if (!principal) return null;
    const base: NodeJS.ProcessEnv = { ...env };
    // GIT_CONFIG_NOSYSTEM would hide the jobs-only gitconfig (GIT_CONFIG_SYSTEM) the principal needs for
    // safe.directory and the credential helper; principalEnv sets GIT_CONFIG_SYSTEM instead.
    delete base.GIT_CONFIG_NOSYSTEM;
    const launch = this.launch({ command: 'git', args: hostGitArgs([...args]), env: base, principal, cwd });
    return { ...launch, principal };
  }

  /** Whose tree `cwd` is: a private job's (it or under it), a shared project tree's (the service), or none (null). */
  private gitPrincipalFor(cwd: string): Principal | null {
    let real: string;
    try {
      real = fs.realpathSync(cwd);
    } catch {
      return null;
    }
    const owned = this.privateTrees.owning(real);
    if (owned) return jobPrincipal(owned.jobId);
    const top = projectRootOf(real);
    // The tree's actual owner on disk (§13.3), whatever any record says: a tree (or its `.git`) owned by a principal's
    // account is that principal's to run git in — a private tree the registry lost, a repo a job made inside a shared
    // tree. Root never runs git there; one owned by a uid that is no RunHQ account is refused outright.
    const byOwner = this.ownerPrincipalOf(top);
    if (byOwner) return byOwner;
    return projectTreeAllowed(top, this.treeRoots()).ok ? SERVICE_PRINCIPAL : null;
  }

  /** The principal whose account owns `top` or its `.git` (null: both root's or absent); throws for a stranger uid. */
  private ownerPrincipalOf(top: string): Principal | null {
    const service = this.deps.accounts.forPrincipal(SERVICE_PRINCIPAL).uid;
    for (const p of [top, path.join(top, '.git')]) {
      const st = lstatOrNull(p);
      if (!st || st.uid === 0) continue;
      if (st.uid === service) return SERVICE_PRINCIPAL;
      const account = this.deps.accounts.byUid(st.uid);
      if (!account) throw new IsolationLaunchError(`${p} is owned by uid ${st.uid}, which is no RunHQ account; refusing to run git there as root.`);
      return account.principal;
    }
    return null;
  }

  // ---- private browser-job trees ------------------------------------------------------------------------------

  /** Where a private job's own checkout lives: owned by the job, under a root-only parent, in no shared group. */
  privateTreeDir(jobId: string): string {
    return path.join(this.deps.dataDir, 'private-trees', jobId);
  }

  /** The private tree of a job (persisted: it survives a restart), or null. */
  privateTreeOf(jobId: string): string | null {
    return this.privateTrees.get(jobId)?.tree ?? null;
  }

  /** A private job's whole record: its tree, branch and the commit it was seeded from. */
  privateTreeRecord(jobId: string): PrivateTreeRecord | null {
    return this.privateTrees.get(jobId);
  }

  private assertInPrivateTree(jobId: string, cwd: string | undefined): void {
    const tree = this.privateTrees.get(jobId)?.tree;
    // Browser jobs no longer need the switch: one started while it was off has no tree of its
    // own, and is not run in a shared one now that it is on.
    if (!tree) throw new IsolationLaunchError(`This browser job was started while Isolate jobs was off, so it has no tree of its own, and it is not run in a shared one. Start a new job with “Use my browser”.`);
    // No directory named: refused, never "wherever the server happens to be" (§13.2).
    if (cwd === undefined) throw new IsolationLaunchError(`A private browser job runs only in its own tree (${tree ?? this.privateTreeDir(jobId)}); this launch named no directory.`);
    let real: string;
    try {
      real = fs.realpathSync(cwd);
    } catch {
      throw new IsolationLaunchError(`${cwd} cannot be resolved for private job ${jobId}.`);
    }
    if (!tree || (real !== tree && !real.startsWith(tree + path.sep))) {
      throw new IsolationLaunchError(`A private browser job runs only in its own tree (${this.privateTreeDir(jobId)}), never in ${real}, where another job could plant code it would run.`);
    }
  }

  /**
   * Make a private browser job's tree, at the job's creation: a fresh repo owned by the
   * job, seeded from a commit the SERVER pins now, read from a server-held copy no job can write — never from a shared
   * tree's refs, which any collaborative job can move (a `.claude/settings.json` hook committed there would arrive in
   * the private tree, and run as the private job). The server-held copy is a root-only bare repo under the data dir
   * that root fetches the project's reviewed upstream into; the pinned commit is kept under a ref of its own there and
   * in the job's record. The base reaches the job as a git BUNDLE (a static stream: no remote, no hooks, no foreign
   * config, no alternates) cut by root from its own repo. The tree gets no remote: its work leaves only through
   * {@link publishPrivateBranch}. Its coder does not trust it in advance (prepareHome).
   */
  async startPrivateJob(opts: { jobId: string; projectId: string | null; branch: string }): Promise<PrivateTreeRecord> {
    if (!this.active()) throw new IsolationLaunchError('Isolate jobs is off; a private browser job cannot be made.');
    if (!this.deps.isPrivateJob(opts.jobId)) throw new IsolationLaunchError(`Job ${opts.jobId} is not a private browser job.`);
    const existing = this.privateTrees.get(opts.jobId);
    if (existing) return existing;
    const { runGit } = await import('../git/gitExec.js');
    const job = jobPrincipal(opts.jobId);
    const account = this.deps.accounts.forPrincipal(job);
    const dir = this.privateTreeDir(opts.jobId);
    const branch = sanitizeBranch(opts.branch);
    const base = await this.pinBase(opts.jobId, opts.projectId);
    ensureOwnedDir(dir, account.uid, account.gid);
    const record: PrivateTreeRecord = { jobId: opts.jobId, tree: fs.realpathSync(dir), branch, baseCommit: base?.commit ?? null, createdAt: Date.now() };
    // Recorded before the job's git runs in it: git there runs as the job (gitPrincipalFor), never as root.
    this.privateTrees.put(record);
    this.prepareHome(job, account, undefined);
    if (!base) {
      await runGit(record.tree, ['init', '-q', '-b', branch]);
      return record;
    }
    const inTree = path.join(record.tree, '.base.bundle');
    writeFileForAccount(inTree, base.bundle, account.uid, account.gid, 0o600);
    try {
      await runGit(record.tree, ['init', '-q', '-b', '__runhq_bootstrap__']); // a throwaway HEAD: fetch refuses to write the checked-out branch
      await runGit(record.tree, ['fetch', '--no-tags', inTree, `${base.ref}:refs/heads/${branch}`]);
      await runGit(record.tree, ['checkout', '-q', branch]);
      await runGit(record.tree, ['branch', '-q', '-D', '__runhq_bootstrap__']).catch(() => undefined);
      const head = (await runGit(record.tree, ['rev-parse', 'HEAD'])).trim();
      if (head !== base.commit) throw new IsolationLaunchError(`The private tree of ${opts.jobId} is at ${head}, not the pinned ${base.commit}.`);
    } finally {
      fs.rmSync(inTree, { force: true });
    }
    return record;
  }

  /**
   * The server-held copy of a project's upstream (a root-only bare repo, root's own config: no job ever writes it),
   * fetched now, the commit pinned under `refs/runhq/pin/<jobId>`, and a bundle of it. Null when the project has no
   * upstream to start from.
   */
  private async pinBase(jobId: string, projectId: string | null): Promise<{ commit: string; ref: string; bundle: Buffer } | null> {
    const source = await this.deps.privateBase?.(projectId);
    if (!source) return null;
    const { runGit, runGitBytes } = await import('../git/gitExec.js');
    const root = path.join(this.deps.dataDir, 'isolation', 'base');
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const rst = fs.lstatSync(root);
    if (!rst.isDirectory() || rst.isSymbolicLink() || rst.uid !== (process.getuid?.() ?? 0) || (rst.mode & 0o077) !== 0) {
      throw new IsolationLaunchError(`${root} is not a root-only directory; refusing to keep a project's base there.`);
    }
    const repo = path.join(root, `${createHash('sha256').update(source.url).digest('hex').slice(0, 24)}.git`);
    if (!fs.existsSync(path.join(repo, 'HEAD'))) await runGit(root, ['init', '-q', '--bare', repo]);
    if (this.gitPrincipalFor(repo)) throw new IsolationLaunchError(`${repo} is a tree jobs can write; refusing to pin a base there.`);
    const pin = `refs/runhq/pin/${sanitizeBranch(jobId)}`;
    // Root git in its own root-only repo (gitLaunch: no job's tree, so root): the credential travels in the
    // environment (git config by GIT_CONFIG_COUNT), never in an argv.
    await runGitWithEnv(repo, ['fetch', '--no-tags', '--no-write-fetch-head', source.url, `+${source.ref}:refs/runhq/upstream`], source.env ?? {});
    const commit = (await runGit(repo, ['rev-parse', '--verify', 'refs/runhq/upstream^{commit}'])).trim();
    if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new IsolationLaunchError(`The upstream of ${source.url} has no commit at ${source.ref}.`);
    await runGit(repo, ['update-ref', pin, commit]);
    const bundle = await runGitBytes(repo, ['bundle', 'create', '-', pin]);
    return { commit, ref: pin, bundle };
  }

  /**
   * Land a private job's branch in the shared repo WITHOUT the job writing there (it holds no shared group). The job
   * STREAMS its branch as a bundle to stdout (`bundle create -`, run as the job), and root writes that byte stream
   * into a staging file it creates O_EXCL — so root NEVER opens a path inside the job's tree (a job could make
   * `<tree>/.runhq-publish.bundle` a symlink/hardlink to a root-only secret; root must not follow it). The service
   * then fetches the staging file into the target.
   */
  async publishPrivateBranch(opts: { jobId: string; branch: string; target: string }): Promise<void> {
    const { runGit, runGitBytes } = await import('../git/gitExec.js');
    const tree = this.privateTrees.get(opts.jobId)?.tree;
    if (!tree) throw new IsolationLaunchError(`No private tree for job ${opts.jobId}.`);
    const branch = sanitizeBranch(opts.branch);
    // The branch is the job's before anything of it is in the shared repo (fails closed: no record, no publish).
    if (this.deps.recordPrivateBranch) this.deps.recordPrivateBranch(opts.jobId, branch);
    else throw new IsolationLaunchError('Publishing a private branch needs the job-privacy record wired.');
    const bundle = await runGitBytes(tree, ['bundle', 'create', '-', branch]); // AS THE JOB; root never opens a tree path
    // Staged where no job can reach: `.staging` is root's (0711: traversal only, never
    // listable or writable), and each publish gets a FRESH directory of its own, made by root and handed to the
    // service (0750, ensureOwnedDir: never an adopted one), into which root writes the bundle O_EXCL|O_NOFOLLOW and
    // hands it to the service on the fd. Only the service (and root) can reach it; git, as the service, reads it
    // there (git cannot fetch a bundle from a pipe). The whole directory goes once the fetch is done.
    const staging = path.join(this.deps.dataDir, 'private-trees', '.staging');
    mkdirWithMode(staging, 0o711);
    const sst = fs.lstatSync(staging);
    if (!sst.isDirectory() || sst.isSymbolicLink() || sst.uid !== 0) throw new IsolationLaunchError(`${staging} is not root's own directory; refusing to stage a publish there.`);
    if (sst.gid !== 0) fs.chownSync(staging, 0, 0);
    if ((sst.mode & 0o7777) !== 0o711) fs.chmodSync(staging, 0o711);
    const service = this.deps.accounts.forPrincipal(SERVICE_PRINCIPAL);
    const dir = path.join(staging, `${opts.jobId}.${randomBytes(8).toString('hex')}`);
    ensureOwnedDir(dir, service.uid, service.gid);
    const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try {
      fs.fchmodSync(fd, 0o750);
    } finally {
      fs.closeSync(fd);
    }
    const out = path.join(dir, 'publish.bundle');
    writeFileForAccount(out, bundle, service.uid, service.gid, 0o640);
    try {
      await runGit(opts.target, ['fetch', '--no-tags', out, `${branch}:refs/heads/${branch}`]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Remove a private job's tree (its end of life). `fs.rm` unlinks symlinks, never following them to root's files. */
  async removePrivateTree(jobId: string): Promise<void> {
    const tree = this.privateTrees.get(jobId)?.tree;
    if (tree) fs.rmSync(tree, { recursive: true, force: true });
    this.privateTrees.delete(jobId);
    await this.sockets.close(jobPrincipal(jobId)).catch(() => undefined);
  }

  // ---- the running-workload census ----------------------------------------------------------------------------

  /**
   * Job/member workloads of this server still running as root — started while the switch was off, so unaffected by
   * flipping it on. Found by walking `/proc` (root sees every uid even under hidepid): a process whose environment
   * carries `RUNHQ_JOB_ID` yet whose uid is 0 is a job workload that never went through the wrapper.
   */
  unisolatedWorkloads(): { pid: number; jobId: string }[] {
    const out: { pid: number; jobId: string }[] = [];
    // The candidates: the pids the server tracks as its own job/member workloads when it tells us (so the census
    // never mistakes another server's processes on the machine for ours), else every pid (production, where this is
    // the only server). Each is confirmed root with a job id by reading its own `/proc` entry.
    const candidates = this.deps.unisolatedPids
      ? this.deps.unisolatedPids().map(String)
      : (() => {
          try {
            return fs.readdirSync('/proc').filter((d) => /^\d+$/.test(d));
          } catch {
            return [] as string[];
          }
        })();
    for (const pid of candidates) {
      if (Number(pid) === process.pid) continue;
      try {
        const uid = Number(/^Uid:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))?.[1]);
        if (uid !== 0) continue;
        const environ = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
        const m = /(?:^|\0)RUNHQ_JOB_ID=([^\0]+)/.exec(environ);
        if (m) out.push({ pid: Number(pid), jobId: m[1] });
      } catch {
        // gone, or not ours to read
      }
    }
    return out;
  }

  /**
   * Turning the switch on is not enough: workloads already running as root keep running. This relaunches them
   * isolated where the server can (the restore path respawns a job's terminals), or stops them so they cannot keep
   * driving anything as root. Private browser jobs stay unavailable until this leaves no root workload (browserJobsAvailable).
   */
  async enforceIsolation(): Promise<void> {
    if (!this.active()) return;
    for (const { pid } of this.unisolatedWorkloads()) {
      if (this.deps.relaunchPid) {
        try {
          this.deps.relaunchPid(pid);
          continue;
        } catch (err) {
          this.log(`[isolation] could not relaunch workload ${pid}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // already gone
      }
    }
  }

  async close(): Promise<void> {
    if (this.selfCheckTimer) clearInterval(this.selfCheckTimer);
    this.selfCheckTimer = null;
    await this.sockets.closeAll();
    registerIsolation(null);
  }
}

/** A git branch/ref fragment reduced to safe characters (a private tree's branch comes from a slug, but belt-and-braces). */
function sanitizeBranch(branch: string): string {
  const safe = branch.replace(/[^A-Za-z0-9._/-]/g, '-').replace(/^-+/, '').replace(/\.\.+/g, '.');
  return safe || 'work';
}

const HOME_SEED: Record<string, string> = {
  '.profile': '# RunHQ job account\numask 007\n[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n',
  '.bashrc': 'umask 007\nexport PATH="$HOME/.npm-global/bin:$HOME/.local/bin:$PATH"\n',
};

/**
 * The repository's common git dir for a tree (`.git` of the main checkout, for a worktree), or null outside git.
 * Read straight off the filesystem — never by running git, which in a job-writable tree would execute repo config
 * (`core.fsmonitor`, an alias, …) as root. `.git` is either a directory (the common dir itself) or a file
 * `gitdir: <path>` pointing at `<main>/.git/worktrees/<name>`, whose `commondir` names the shared `.git`.
 */
export function gitCommonDirOf(top: string): string | null {
  const dotgit = path.join(top, '.git');
  const st = lstatOrNull(dotgit);
  if (!st) return null;
  if (st.isDirectory()) return dotgit;
  if (!st.isFile()) return null;
  let text: string;
  try {
    text = fs.readFileSync(dotgit, 'utf8');
  } catch {
    return null;
  }
  const m = /^gitdir:\s*(.+)\s*$/m.exec(text);
  if (!m) return null;
  const gitdir = path.resolve(top, m[1].trim());
  let commondir: string;
  try {
    commondir = fs.readFileSync(path.join(gitdir, 'commondir'), 'utf8').trim();
  } catch {
    return gitdir; // no commondir file: the gitdir is itself the common dir
  }
  return commondir ? path.resolve(gitdir, commondir) : gitdir;
}

/**
 * The kernel guards the self-check proved, re-read now: the names of those no longer in
 * place. `/proc` must hide other users' processes from each other (hidepid=invisible or ptraceable — what the probe's
 * "the server's pid is not even visible" requires), and cross-owner hard/symbolic links must be refused.
 */
export function liveGuardFailures(read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): string[] {
  const failed: string[] = [];
  for (const knob of ['protected_hardlinks', 'protected_symlinks']) {
    let value = '';
    try {
      value = read(`/proc/sys/fs/${knob}`).trim();
    } catch {
      value = '';
    }
    if (value !== '1') failed.push(knob);
  }
  let hidepid: string | null = null;
  try {
    const line = read('/proc/self/mountinfo').split('\n').find((l) => l.split(' ')[4] === '/proc' && l.includes(' - proc '));
    hidepid = /hidepid=([^,\s]+)/.exec(line ?? '')?.[1] ?? null;
  } catch {
    hidepid = null;
  }
  if (!hidepid || !['2', 'invisible', '4', 'ptraceable'].includes(hidepid)) failed.push('hidepid');
  return failed;
}

/** The activation nonce on disk (root-only), or null. */
function readNonce(file: string): string | null {
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.uid !== (process.getuid?.() ?? 0) || (st.mode & 0o077) !== 0) return null;
    const v = fs.readFileSync(file, 'utf8').trim();
    return /^[0-9a-f]{32}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

/** A fresh activation nonce, written root-only (`<dataDir>/isolation/activation-nonce`, 0600 in a 0700 dir). */
function mintNonce(file: string): string {
  const nonce = randomBytes(16).toString('hex');
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    writeFileForAccount(file, nonce, process.getuid?.() ?? 0, process.getgid?.() ?? 0, 0o600);
  } catch {
    // a read-only data dir (tests): the nonce is per-process then
  }
  return nonce;
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/** The git top level containing `dir` (the nearest ancestor with a `.git`), else `dir` itself. */
export function projectRootOf(dir: string): string {
  let cur = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(cur, '.git'))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return path.resolve(dir);
    cur = parent;
  }
}


/** Root git with extra environment (a fetch credential as `GIT_CONFIG_*`), hardened like every root git. */
async function runGitWithEnv(cwd: string, args: string[], env: Record<string, string>): Promise<void> {
  const { gitInvocation, GitError } = await import('../git/gitExec.js');
  const { execFile } = await import('node:child_process');
  const inv = await gitInvocation(cwd, args, env);
  await new Promise<void>((resolve, reject) => {
    execFile(inv.command, inv.args, { cwd, env: inv.env, maxBuffer: 16 * 1024 * 1024, timeout: 10 * 60_000 }, (err, _out, stderr) => {
      if (err) reject(new GitError(`git ${args[0]} failed`, String(stderr || err.message)));
      else resolve();
    });
  });
}

/**
 * A listener as `guarded` on 127.0.0.1, read by `other` (must get nothing) and by `guarded` itself (must get its
 * answer). Null when the guard holds; otherwise what went wrong. Spawned directly with the uids (the guard is
 * per uid), never through a shell.
 */
async function probeLoopbackLive(guarded: OsAccount, other: OsAccount): Promise<string | null> {
  const answer = `runhq-loopback-${process.pid}-${Date.now()}`;
  const listen = `const s=require('net').createServer(c=>c.end(${JSON.stringify(answer)})).listen(0,'127.0.0.1',()=>console.log(s.address().port))`;
  const server = spawn(process.execPath, ['-e', listen], { uid: guarded.uid, gid: guarded.gid, stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('the probe listener did not start')), 5_000);
      server.stdout!.once('data', (d) => {
        clearTimeout(timer);
        resolve(Number(String(d).trim()));
      });
      server.once('error', reject);
    });
    const readAs = (a: OsAccount) => new Promise<string>((resolve) => {
      const code = `const s=require('net').connect(${port},'127.0.0.1');let d='';s.on('data',x=>d+=x);s.on('end',()=>{process.stdout.write(d);process.exit(0)});s.on('error',()=>process.exit(0));setTimeout(()=>process.exit(0),1500)`;
      const k = spawn(process.execPath, ['-e', code], { uid: a.uid, gid: a.gid, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      k.stdout!.on('data', (d) => (out += d));
      k.once('exit', () => resolve(out));
      k.once('error', () => resolve(''));
    });
    if ((await readAs(other)).includes(answer)) return 'another uid read a guarded port';
    if (!(await readAs(guarded)).includes(answer)) return 'the guarded uid could not reach its own port';
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  } finally {
    server.kill('SIGKILL');
  }
}
