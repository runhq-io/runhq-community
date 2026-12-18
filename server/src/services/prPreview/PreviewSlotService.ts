/**
 * PreviewSlotService — one preview slot per project, one occupant at a time.
 *
 * An occupant is either the project's MAIN checkout or ONE of its worktrees
 * (`SlotOccupantRef`). Slots are keyed by project so main occupants never
 * contend; worktree occupancy is additionally capped at one across the whole
 * workspace (`PREVIEW_CONCURRENCY_CAP`), since each is a second copy of the
 * app's process stack.
 *
 * Shared services (databases, queues) are deliberately NOT modelled here — see
 * `services/previewServices.ts`. This class holds no reference to them, so no
 * slot transition can close them.
 *
 * Pipeline (all steps generation-guarded so stop/swap aborts cleanly):
 *   resolve occupant → for a worktree: verify it, copy gitignored env files
 *   from the main checkout, run the optional setup command → acquire the port
 *   block (pinned in slot mode, scanned in split mode) → spawn the configured
 *   start commands as PTY sessions (PORT exported) → probe until the port
 *   answers → ready.
 *
 * Teardown is HUMAN-ACTION ONLY: explicit stop, start-swap (takeover), PR
 * merged/closed (pr:linked hook in server.ts), or worktree deletion (hook in
 * the DELETE /jobs/:id/worktree route). There is no idle or lifetime timer —
 * see checkIdle (which only cleans up FAILED previews). Coordination pressure
 * is social instead: watchers count on every payload, taken/freed/waiting
 * notifications, and the preview page's own occupancy popup.
 */

import * as fs from 'node:fs';
import { currentIsolation } from '../principals/isolationRegistry.js';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Job, Channel, Project, PrPreviewStatePayload, PrPreviewStatus, PrPreviewStopReason, SlotOccupantRef } from '@runhq/server-protocol';
import type { ServerEventBus } from '../../events/ServerEventBus.js';
import { probePort } from '../../http/routes/preview-internal.js';
import { copyIgnoredFiles, findMissingEnvFiles, DEFAULT_COPY_GLOBS } from './envCopy.js';
import { commandsFromProjectTabs } from '../projectTabs.js';
import {
  defaultRecordSetupDone,
  defaultRunSetup,
  defaultSetupAlreadyDone,
  resolveSetupAndGlobs,
  resolveStartCommands,
  shellQuote,
} from './previewPipeline.js';
import * as RealPreviewSandbox from './PreviewSandbox.js';
import type { SandboxSpec } from './PreviewSandbox.js';

/** Default probe attempts: 60 checks × 2 s apart = 120 s total wait; ready detected within ~2 s. */
const DEFAULT_PROBE_ATTEMPTS = 60;
const DEFAULT_PROBE_INTERVAL_MS = 2_000;
/**
 * How long a FAILED preview's terminal sessions stay around for log
 * inspection before checkIdle cleans them up. LIVE previews have no idle
 * or lifetime limit at all — see checkIdle for why.
 */
export const PR_PREVIEW_IDLE_MS = 30 * 60_000;
/**
 * Maximum number of simultaneous WORKTREE occupants across the whole workspace.
 *
 * Slots are per-project (`slots`, keyed by projectId), so main-checkout
 * occupants never contend and are not counted here. A worktree preview is a
 * second copy of the app's process stack, though, so an incoming one displaces
 * the outgoing worktree preview — which then falls back to its own project's
 * main occupant via the normal restore path.
 */
export const PREVIEW_CONCURRENCY_CAP = 1;
/**
 * How long a pinned-port reservation waits for the OUTGOING occupant's dev
 * server to actually release the port.
 *
 * `terminalManager.close()` only signals the PTY (SIGHUP, then SIGTERM, then
 * SIGKILL after a ~2s grace in TerminalProcessReaper), so the port is still
 * bound for a moment after a takeover or a restore hands it over. Comfortably
 * longer than that escalation so a normal handover never reports a conflict,
 * while a genuinely foreign process still fails loudly after the window.
 */
export const PINNED_PORT_HANDOFF_MS = 10_000;

export type StartResult =
  | { ok: true; state: PrPreviewStatePayload }
  | { ok: false; code: 'job_not_found' | 'no_worktree' | 'no_start_command' | 'project_not_found'; error: string };

/**
 * Identity of the preview currently occupying a port.
 *
 * The proxy needs the *branch*, not just the job, so a previewed page can name
 * the worktree it is serving (see `previewForPort`). A `main` occupant has no
 * job and no branch at all, which is why this is a discriminated union rather
 * than a record with nullable fields.
 */
export type ActivePreviewRef = SlotOccupantRef;

/** What the preview pipeline reads of a project. */
export type PreviewProject = Pick<Project,
  | 'id' | 'prPreviewStartCommand' | 'prPreviewStartCommands' | 'prPreviewSetupCommand'
  | 'tabs' | 'startingFolder' | 'previewMode' | 'previewBasePort' | 'previewMainDisabled'
  | 'previewCopyPaths'
>;

export interface PreviewSlotServiceDeps {
  serverId: string;
  jobService: {
    getByGitBranch(serverId: string, branch: string): Job | null;
    setPreview(id: string, url: string | null, port?: number | null): Job | null;
  };
  projectService: {
    get(id: string): PreviewProject | null;
    /** Used only to persist previewMainDisabled. */
    update(id: string, patch: { previewMainDisabled?: boolean }): unknown;
    /** Used by restoreAllMains at boot. */
    list(serverId: string): Array<{ id: string; previewMode?: string | null; previewMainDisabled?: boolean }>;
  };
  channelService: { list(serverId: string, opts?: { projectId?: string }): Channel[] };
  previewManager: {
    allocatePort(key: string): Promise<number>;
    /** Reserve a contiguous block of `size` ports; returns the base ($PORT). */
    allocatePortBlock(key: string, size: number): Promise<number>;
    /** Reserve one SPECIFIC block (slot mode's pinned port), or throw. */
    reservePortBlock(key: string, base: number, size: number, opts?: { waitForFreeMs?: number; isStale?: () => boolean }): Promise<number>;
    releasePort(key: string): void;
  };
  terminalManager: {
    createSession(agentId: string, opts?: {
      cwd?: string; source?: string; label?: string; jobId?: string; projectId?: string; commandId?: string;
    }): string;
    write(sessionId: string, data: string): void;
    close(sessionId: string): void;
  };
  eventBus: Pick<ServerEventBus, 'emit'>;
  /** How many times to probe the port before declaring failure. Default: 60. */
  maxProbeAttempts?: number;
  /** Milliseconds to wait between probe attempts. Default: 2000. */
  probeIntervalMs?: number;
  /** Injectable effects (tests override; production uses the defaults below). */
  worktreeExists?: (path: string) => boolean;
  copyEnvFiles?: (mainRepoPath: string, worktreePath: string, globs: string[], opts?: { asOwner?: boolean }) => Promise<string[]>;
  runSetup?: (command: string, cwd: string, onData?: (tail: string) => void, opts?: { jobId?: string; markDone?: boolean }) => Promise<{ ok: boolean; output: string }>;
  /** True when this worktree already had its setup command run (once-per-worktree skip). */
  setupAlreadyDone?: (worktreePath: string) => boolean;
  /** Persist the per-worktree "setup done" marker (and hide it from git). */
  recordSetupDone?: (worktreePath: string) => Promise<void>;
  probe?: (port: number) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * Injectable sandbox adapter — defaults to the real PreviewSandbox module functions.
   * Tests override this to capture provision/teardown/wrapCommand calls without
   * requiring `ip`, `iptables`, or `bwrap` to be present.
   */
  previewSandbox?: {
    netnsName(jobId: string): string;
    wrapCommand(spec: SandboxSpec, command: string): { exec: string; args: string[] };
    provision(spec: SandboxSpec, allow: string[]): Promise<{ proxy: { close(): Promise<void> } }>;
    teardown(spec: SandboxSpec): Promise<void>;
  };
  /**
   * Injectable scratch-dir factory: creates the per-job preview data dir and returns its path.
   * Defaults to `~/preview-data/<jobId>` created with `fs.promises.mkdir`.
   * Tests override this to avoid real filesystem I/O.
   */
  mkDataDir?: (jobId: string) => Promise<string>;
  /**
   * Lists env-ish files the main checkout has and the worktree lacks — used
   * only to explain a failure, never to copy. Tests inject it.
   */
  findMissingEnv?: (mainRepoPath: string, worktreePath: string) => Promise<string[]>;
  /**
   * Kill-switch for the netns+bwrap egress/FS sandbox. Default OFF
   * (`process.env.RUNHQ_PREVIEW_SANDBOX_ENABLED === 'true'`). When off, the dev
   * server is spawned the legacy unsandboxed way — so this stays dormant on
   * images that haven't passed the sandbox smoke gate (and never breaks previews
   * on machines without `ip`/`iptables`/working `bwrap`). Tests inject it directly.
   */
  sandboxEnabled?: boolean;
  /**
   * Grace given to the outgoing occupant to release the pinned port.
   * Defaults to {@link PINNED_PORT_HANDOFF_MS}; tests shorten it.
   */
  pinnedHandoffMs?: number;
  /**
   * Where slot transitions that concern PEOPLE go (PreviewNotificationService
   * in production). All fire-and-forget: the slot never waits on, or fails
   * because of, a notification. Optional so tests and stripped-down
   * constructions run silent.
   */
  previewNotifier?: {
    /** `userId` started a preview — their own pending "when free" watch is moot. */
    previewStarted(userId: string): void;
    /** A running preview's starter was displaced by someone else's start. */
    previewTaken(ev: {
      userId: string; projectId: string; jobId: string | null; branch: string;
      byBranch: string; byJobId: string | null; byUserName: string | null; byUserId: string | null;
    }): void;
    /**
     * Current number of pending "notify me when free" watches, included on
     * every state payload so occupants can see teammates waiting on them.
     */
    watchCount(): number;
    /** WHO is waiting (oldest first) — rides the payload next to the count. */
    watchList(): Array<{ userId: string; name: string | null; since: number }>;
    /** No worktree preview is running anywhere on the workspace any more. */
    slotFreed(ev: {
      projectId: string;
      endedBranch: string | null;
      /** Job that just ended, for a human title in the copy. */
      endedJobId: string | null;
      /** Why the occupant ended — words the notification honestly. */
      reason: PrPreviewStopReason | null;
      /** User whose action ended it (skipped as a recipient), if any. */
      actorUserId: string | null;
      /** Starter of the ended preview (also skipped — it was their own). */
      endedStartedByUserId: string | null;
    }): void;
  };
}

/** Authenticated user behind a start/stop request, for attribution. */
export interface PreviewActor {
  userId: string;
  name: string | null;
}

interface ActivePreview {
  generation: number;
  /**
   * Fingerprint of the config this occupant was STARTED with. An edit to the
   * project's commands or pinned port changes it, and the idempotent
   * early-returns below then restart instead of handing back a stale occupant
   * still running the previous commands.
   */
  configKey: string;
  portKey: string;
  projectId: string;
  /** Which checkout holds the slot. `main` has no jobId/branch. */
  occupantKind: 'main' | 'worktree';
  jobId: string | null;
  branch: string | null;
  status: PrPreviewStatus;
  port: number | null;
  error: string | null;
  logTail: string | null;
  terminalSessionIds: string[];
  lastActivityAt: number;
  /** Epoch ms when this preview was created (used for TTL eviction). */
  startedAt: number;
  /** Sandbox spec for teardown — set once provision completes. */
  sandboxSpec: SandboxSpec | null;
  /** Set by stopInternal() just before the terminal 'stopped' emit. */
  stoppedReason: PrPreviewStopReason | null;
  /** Branch that displaced this one; only set alongside stoppedReason 'replaced'. */
  replacedByBranch: string | null;
  /** Project owning {@link replacedByBranch} — branch names alias across projects. */
  replacedByProjectId: string | null;
  /**
   * Who started this occupant. Null when no human did (main occupants, the
   * boot restore, automation) or when the start predates attribution. The
   * slot is team-shared, so the branch alone doesn't tell a teammate WHOSE
   * preview they are about to displace.
   */
  startedByUserId: string | null;
  startedByName: string | null;
}

/**
 * How a worktree occupancy ended, remembered so the preview PAGE can explain
 * itself to the next visitor ("the preview of X was stopped by NAME 5m ago").
 * One record per project — only the latest ending matters to a visitor.
 */
export interface LastEndedOccupancy {
  projectId: string;
  /** The port the occupancy served on — how a later page visit finds it. */
  port: number | null;
  jobId: string | null;
  branch: string | null;
  reason: PrPreviewStopReason;
  endedAt: number;
  startedByUserId: string | null;
  startedByName: string | null;
}

export class PreviewSlotService {
  /**
   * One slot per project. Keyed by projectId rather than a single workspace-wide
   * slot because the main checkout is (in slot mode) an occupant too: with one
   * shared slot, project A's main and project B's main would evict each other
   * forever, each eviction triggering the other's restore.
   */
  private slots = new Map<string, ActivePreview>();
  /** Latest ended WORKTREE occupancy per project — page-visit context only. */
  private lastEnded = new Map<string, LastEndedOccupancy>();
  /** Monotonic across all slots — generations only need to be unique, not per-project. */
  private generation = 0;

  private readonly worktreeExists: (p: string) => boolean;
  private readonly copyEnvFiles: (m: string, w: string, g: string[], opts?: { asOwner?: boolean }) => Promise<string[]>;
  private readonly runSetup: (c: string, cwd: string, onData?: (tail: string) => void, opts?: { jobId?: string; markDone?: boolean }) => Promise<{ ok: boolean; output: string }>;
  private readonly setupAlreadyDone: (worktreePath: string) => boolean;
  private readonly recordSetupDone: (worktreePath: string) => Promise<void>;
  private readonly probe: (port: number) => Promise<boolean>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly maxProbeAttempts: number;
  private readonly probeIntervalMs: number;
  private readonly sandbox: NonNullable<PreviewSlotServiceDeps['previewSandbox']>;
  private readonly mkDataDir: (jobId: string) => Promise<string>;
  private readonly findMissingEnv: (mainRepoPath: string, worktreePath: string) => Promise<string[]>;

  constructor(private readonly deps: PreviewSlotServiceDeps) {
    this.worktreeExists = deps.worktreeExists ?? ((p) => fs.existsSync(p));
    this.copyEnvFiles = deps.copyEnvFiles ?? copyIgnoredFiles;
    this.runSetup = deps.runSetup ?? defaultRunSetup;
    this.setupAlreadyDone = deps.setupAlreadyDone ?? defaultSetupAlreadyDone;
    this.recordSetupDone = deps.recordSetupDone ?? defaultRecordSetupDone;
    this.probe = deps.probe ?? ((port) => probePort(port, 1000));
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.now = deps.now ?? (() => Date.now());
    this.maxProbeAttempts = deps.maxProbeAttempts ?? DEFAULT_PROBE_ATTEMPTS;
    this.probeIntervalMs = deps.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
    this.sandbox = deps.previewSandbox ?? RealPreviewSandbox;
    this.findMissingEnv = deps.findMissingEnv ?? findMissingEnvFiles;
    this.mkDataDir = deps.mkDataDir ?? (async (jobId) => {
      const dir = path.join(os.homedir(), 'preview-data', jobId);
      await fs.promises.mkdir(dir, { recursive: true });
      return dir;
    });
  }

  getState(projectId: string): PrPreviewStatePayload | null {
    const slot = this.slots.get(projectId);
    return slot ? this.toPayload(slot) : null;
  }

  /** Every occupied slot. Used by the boot restorer and any workspace-wide view. */
  getAllStates(): PrPreviewStatePayload[] {
    return [...this.slots.values()].map((s) => this.toPayload(s));
  }

  /**
   * Whether `start(projectId, branch)` can launch a preview, without launching
   * one: the same preconditions, in the same order, with the same codes. The BE
   * asks this (POST /internal/preview/availability) before it offers a ticket's
   * preview at all, so the offer and the start can never disagree.
   */
  startability(projectId: string, branch: string):
    | { ok: true; job: Job; project: PreviewProject; mainRepoPath: string | null; slotMode: boolean; startCommands: ReturnType<typeof resolveStartCommands> }
    | { ok: false; code: 'job_not_found' | 'no_worktree' | 'no_start_command' | 'project_not_found'; error: string } {
    const job = this.deps.jobService.getByGitBranch(this.deps.serverId, branch);
    if (!job) return { ok: false, code: 'job_not_found', error: `No job found for branch ${branch}` };
    // getByGitBranch is server-scoped; refuse a cross-project mismatch so one
    // project's env files/start commands can never apply to another's worktree.
    if (job.projectId && job.projectId !== projectId) {
      return { ok: false, code: 'job_not_found', error: `Branch ${branch} belongs to a different project` };
    }
    // A landed branch's worktree is removed when its session ends
    // (JobWorktreeCleanup) — there is nothing left to run; the change is on the
    // base branch and in whatever that deploys to.
    if (!job.gitWorktreePath || !this.worktreeExists(job.gitWorktreePath)) {
      return { ok: false, code: 'no_worktree', error: 'The job worktree no longer exists' };
    }
    const project = this.deps.projectService.get(projectId);
    if (!project) return { ok: false, code: 'project_not_found', error: 'Project not found' };
    // The SOURCE for copying git-ignored files into the worktree: the checkout
    // path, `startingFolder`. GitHub-linked projects legitimately have none, and
    // a missing path must not hard-fail the preview.
    const mainRepoPath = project.startingFolder ?? null;
    // PR preview requires at least one dedicated command. We deliberately do NOT
    // fall back to the project's normal preview/tab commands: those target the
    // main checkout on fixed ports and don't fit a PR worktree on the probed
    // $PORT, so running them just hangs for the full probe window before
    // failing. Absent any dedicated command we fail FAST with no_start_command.
    // In slot mode the tab list is the single source of truth for BOTH
    // occupants; split mode reads the dedicated prPreviewStartCommands.
    const slotMode = project.previewMode === 'slot';
    const startCommands = slotMode ? commandsFromProjectTabs(project) : resolveStartCommands(project);
    if (startCommands.length === 0) {
      return {
        ok: false,
        code: 'no_start_command',
        error: slotMode
          ? 'No preview commands configured for this project'
          : 'No PR preview start command configured for this project',
      };
    }
    return { ok: true, job, project, mainRepoPath, slotMode, startCommands };
  }

  async start(
    projectId: string,
    branch: string,
    opts?: { sandbox?: boolean; startedBy?: PreviewActor },
  ): Promise<StartResult> {
    // Idempotent: already previewing this branch and not failed → return as-is.
    // Still keyed on branch as well as project: a project's slot may hold a
    // different branch (or, in slot mode, the main checkout), and only an exact
    // match is the same preview.
    const held = this.slots.get(projectId);
    const startable = this.startability(projectId, branch);
    if (!startable.ok) return startable;
    const { job, project, mainRepoPath, slotMode, startCommands } = startable;
    // Slot mode pins every occupant to the same block so the preview URL is
    // stable across a takeover.
    const basePort = slotMode ? project.previewBasePort ?? null : null;
    const configKey = this.configKeyFor(startCommands, basePort);

    // Idempotent ONLY while the config it is running still matches. Editing the
    // project's commands used to return the old occupant unchanged, so the edit
    // silently never took effect.
    if (held && held.branch === branch && held.status !== 'failed' && held.configKey === configKey) {
      // Even a no-op start satisfies the caller's pending "when free" watch —
      // the thing they want to preview is (already) running. The cleared
      // watch changes watchersCount, so re-broadcast or every OTHER client
      // keeps counting the starter as waiting.
      if (opts?.startedBy) {
        this.deps.previewNotifier?.previewStarted(opts.startedBy.userId);
        this.emitWatchersChanged();
      }
      return { ok: true, state: this.toPayload(held) };
    }

    const { setupCommand, copyGlobs } = resolveSetupAndGlobs(
      project,
      this.deps.channelService.list(this.deps.serverId, { projectId }),
      // Opt-in: absent means copy nothing. These are files git refuses to
      // track — credentials, in practice — and the worktree is where agents
      // run, so nobody gets them by default.
      project.previewCopyPaths ?? DEFAULT_COPY_GLOBS,
    );

    // Swap = LRU eviction at cap 1. Announce the displacement (reason +
    // incoming branch) BEFORE installing the new slot, so the client receives
    // stopped(old, replaced-by-new) and only then preparing(new).
    //
    // A SAME-branch call reaching here is a retry of a FAILED preview — the
    // idempotent early-return above already covers every non-failed status. It
    // is a restart, not a takeover, so it must not claim the branch replaced
    // itself: that would render as "replaced by <itself>" in the UI.
    // Workspace-wide cap: at most one WORKTREE occupant across all projects
    // (PREVIEW_CONCURRENCY_CAP). Slots are per-project so main occupants never
    // contend, but a worktree preview is a second copy of the app's process
    // stack — an incoming one displaces the outgoing, which falls back to its
    // own project's main. Snapshotted because stopInternal mutates the map.
    // freedCheck:false on every displacement below — the incoming worktree
    // occupant is installed synchronously right after, so the capacity is
    // changing hands, not freeing; a "slot is free" ping here would be a lie.
    const takenBy = {
      userId: opts?.startedBy?.userId ?? null,
      name: opts?.startedBy?.name ?? null,
      jobId: job.id,
    };
    for (const [otherProjectId, slot] of [...this.slots]) {
      if (otherProjectId === projectId) continue;
      if (!slot.jobId) continue; // main occupant — free, not capped
      this.stopInternal(otherProjectId, 'replaced', branch, projectId, { freedCheck: false, takenBy });
    }

    // restore:false on both — we install the new occupant ourselves immediately
    // below. Without it, displacing a worktree occupant synchronously starts a
    // main occupant that this very call then overwrites: a spurious main
    // 'preparing' event for clients, plus a doomed extra reservation pass over
    // the pinned block that widens the handoff race. If the new start later
    // dies, fail() runs the restore.
    const sameSlot = held && held.branch === branch;
    if (held && !sameSlot) {
      this.stopInternal(projectId, 'replaced', branch, projectId, { restore: false, freedCheck: false, takenBy });
    } else if (held) {
      this.stopInternal(projectId, 'restarted', undefined, undefined, { restore: false, freedCheck: false });
    }
    const gen = ++this.generation;
    const portKey = `pr-preview:${job.id}#${gen}`;
    const now = this.now();
    this.slots.set(projectId, {
      generation: gen, configKey, portKey, projectId, occupantKind: 'worktree', jobId: job.id, branch,
      status: 'preparing', port: null, error: null, logTail: null,
      terminalSessionIds: [], lastActivityAt: now, startedAt: now, sandboxSpec: null,
      stoppedReason: null, replacedByBranch: null, replacedByProjectId: null,
      startedByUserId: opts?.startedBy?.userId ?? null,
      startedByName: opts?.startedBy?.name ?? null,
    });
    // The starter's own pending watch is satisfied — cleared BEFORE the first
    // emit so the 'preparing' payload never counts them as waiting on themselves.
    if (opts?.startedBy) this.deps.previewNotifier?.previewStarted(opts.startedBy.userId);
    this.emitState(projectId);

    void this.runPipeline(
      projectId, gen, portKey, job, mainRepoPath, startCommands, setupCommand, copyGlobs,
      job.gitWorktreePath!, basePort, opts,
    ).catch((err) => {
      this.fail(projectId, gen, err instanceof Error ? err.message : String(err), null);
    });

    return { ok: true, state: this.toPayload(this.slots.get(projectId)!) };
  }

  /**
   * Put the MAIN checkout in the project's slot: the project's terminal tabs,
   * run in `startingFolder`, on the pinned port block.
   *
   * No env copy and no setup command — the main checkout is already set up;
   * those steps exist only to make a fresh worktree resemble it.
   */
  async startMain(projectId: string, actor?: PreviewActor): Promise<StartResult> {
    const held = this.slots.get(projectId);
    const project = this.deps.projectService.get(projectId);
    if (!project) return { ok: false, code: 'project_not_found', error: 'Project not found' };
    // The main checkout is only a SLOT occupant in slot mode. In split mode the
    // Preview tab owns those same commands, so starting them here would run a
    // second copy that is also exempt from idle/TTL reaping.
    if (project.previewMode !== 'slot') {
      return { ok: false, code: 'no_start_command', error: 'Project is not in single-slot preview mode' };
    }

    const startCommands = commandsFromProjectTabs(project);
    if (startCommands.length === 0) {
      return { ok: false, code: 'no_start_command', error: 'No preview commands configured for this project' };
    }

    const configKey = this.configKeyFor(startCommands, project.previewBasePort ?? null);
    // Idempotent only while the running occupant matches the CURRENT config.
    if (held?.occupantKind === 'main' && held.status !== 'failed' && held.configKey === configKey) {
      return { ok: true, state: this.toPayload(held) };
    }

    // Starting main explicitly is the inverse of stopMain — clear the flag that
    // suppresses restore, or the next worktree teardown would leave it empty.
    if (project.previewMainDisabled) {
      this.deps.projectService.update(projectId, { previewMainDisabled: false });
    }

    // restore:false — we install a new occupant ourselves immediately below.
    // May displace a WORKTREE occupant (freed fires: the slot returns to
    // rest), so the acting user rides along and is skipped as a recipient.
    if (held) {
      this.stopInternal(projectId, 'replaced', undefined, undefined, {
        restore: false,
        actorUserId: actor?.userId ?? null,
      });
    }

    const gen = ++this.generation;
    const portKey = `slot:${projectId}#${gen}`;
    const now = this.now();
    this.slots.set(projectId, {
      generation: gen, configKey, portKey, projectId, occupantKind: 'main', jobId: null, branch: null,
      status: 'preparing', port: null, error: null, logTail: null,
      terminalSessionIds: [], lastActivityAt: now, startedAt: now, sandboxSpec: null,
      stoppedReason: null, replacedByBranch: null, replacedByProjectId: null,
      // The main checkout is the project's resting state, not a person's
      // preview — it carries no attribution even when started by hand.
      startedByUserId: null, startedByName: null,
    });
    this.emitState(projectId);

    void this.runPipeline(
      projectId, gen, portKey, null, null, startCommands, null, [],
      project.startingFolder ?? process.cwd(), project.previewBasePort ?? null,
    ).catch((err) => {
      this.fail(projectId, gen, err instanceof Error ? err.message : String(err), null);
    });

    return { ok: true, state: this.toPayload(this.slots.get(projectId)!) };
  }

  /**
   * Boot hook: put every slot-mode project into its resting state.
   *
   * Split-mode projects are untouched — there, the main checkout is started by
   * the Preview tab's own path, not by a slot.
   */
  restoreAllMains(): void {
    for (const project of this.deps.projectService.list(this.deps.serverId)) {
      if (project.previewMode !== 'slot') continue;
      if (project.previewMainDisabled) continue;
      if (this.slots.has(project.id)) continue;
      void this.startMain(project.id).catch((err) => {
        console.warn(`[preview-slot] boot restore failed for ${project.id}: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
  }

  /** Explicit unconditional stop of one project's slot. */
  stop(projectId: string, reason: PrPreviewStopReason = 'manual', actor?: PreviewActor): void {
    this.stopInternal(projectId, reason, undefined, undefined, { actorUserId: actor?.userId ?? null });
  }

  /**
   * Explicit stop of the MAIN occupant.
   *
   * Persists `previewMainDisabled` so the slot stays empty afterwards. Stopping
   * a WORKTREE preview deliberately does not set this — finishing with your
   * branch should return the workspace to its resting state, whereas stopping
   * main is a statement that you want nothing running.
   */
  stopMain(projectId: string): void {
    this.deps.projectService.update(projectId, { previewMainDisabled: true });
    if (this.slots.get(projectId)?.occupantKind === 'main') {
      this.stopInternal(projectId, 'manual', undefined, undefined, { restore: false });
    }
  }

  /**
   * Stop the slot only if (projectId, branch) still holds it.
   *
   * The Stop button acts on the preview the user is LOOKING at, but the slot is
   * workspace-wide and shared with the whole team: between rendering that
   * button and the request arriving, someone else can have taken the slot. An
   * unconditional stop would then kill their preview — the silent teardown this
   * whole feature exists to prevent. Returns whether anything was stopped so
   * the caller can tell "done" from "someone else has it now".
   */
  stopIfCurrent(projectId: string, branch: string, reason: PrPreviewStopReason = 'manual', actor?: PreviewActor): boolean {
    if (this.slots.get(projectId)?.branch !== branch) return false;
    this.stopInternal(projectId, reason, undefined, undefined, { actorUserId: actor?.userId ?? null });
    return true;
  }

  /**
   * Stop the slot iff it is held by (projectId, branch).
   *
   * Project-scoped for the same reason `start()` is: branch names are not
   * unique across the projects sharing this workspace, so a branch-only match
   * would let project A's PR being merged tear down project B's preview of an
   * identically-named branch.
   */
  stopForBranch(projectId: string, branch: string, reason: PrPreviewStopReason, actor?: PreviewActor): void {
    if (this.slots.get(projectId)?.branch === branch) {
      this.stopInternal(projectId, reason, undefined, undefined, { actorUserId: actor?.userId ?? null });
    }
  }

  stopForJob(jobId: string, reason: PrPreviewStopReason, actor?: PreviewActor): void {
    for (const [projectId, slot] of this.slots) {
      if (slot.jobId === jobId) {
        this.stopInternal(projectId, reason, undefined, undefined, { actorUserId: actor?.userId ?? null });
        return;
      }
    }
  }

  /** Called by the preview proxy on every proxied request. */
  touchPort(port: number): void {
    for (const slot of this.slots.values()) {
      if (slot.port === port) { slot.lastActivityAt = this.now(); return; }
    }
  }

  /**
   * The preview currently occupying `port`, or null when none does. The preview
   * proxy uses the branch to name the previewed worktree in the badge it
   * injects into the served page — a previewed app otherwise says nothing about
   * which of the team's worktrees you are looking at. Single source of truth for
   * port→preview identity; `jobIdForPort` narrows it.
   */
  previewForPort(port: number): ActivePreviewRef | null {
    for (const slot of this.slots.values()) {
      if (slot.port !== port) continue;
      return slot.occupantKind === 'main'
        ? { kind: 'main', projectId: slot.projectId }
        : { kind: 'worktree', projectId: slot.projectId, jobId: slot.jobId!, branch: slot.branch! };
    }
    return null;
  }

  /**
   * Full occupant detail for the preview PAGE served on `port` — who is being
   * looked at, who started it, and how it is doing. Null when nothing holds
   * the port. Member-gated by the caller (the occupancy popup's state API).
   */
  occupantForPort(port: number): {
    kind: 'main' | 'worktree';
    projectId: string;
    jobId: string | null;
    branch: string | null;
    status: PrPreviewStatus;
    startedByUserId: string | null;
    startedByName: string | null;
    startedAt: number;
  } | null {
    for (const slot of this.slots.values()) {
      if (slot.port !== port) continue;
      return {
        kind: slot.occupantKind, projectId: slot.projectId,
        jobId: slot.jobId, branch: slot.branch, status: slot.status,
        startedByUserId: slot.startedByUserId, startedByName: slot.startedByName,
        startedAt: slot.startedAt,
      };
    }
    return null;
  }

  /**
   * The most recent worktree occupancy that ENDED on `port` (or, when a main
   * occupant now serves the port, in that project). How the preview page
   * tells a visitor "the preview you came for is gone, and here is why".
   */
  lastEndedForPort(port: number): LastEndedOccupancy | null {
    // Strictly the record that ended on THIS port (slot mode pins the port,
    // so a restored main and its predecessor share the number) — never some
    // other project's record. Callers that serve error pages must prefer the
    // port's CURRENT occupant's story when one exists (see previewGonePage
    // wiring): a crashed live preview is not explained by its predecessor.
    for (const record of this.lastEnded.values()) {
      if (record.port === port) return record;
    }
    return null;
  }

  /**
   * The jobId currently occupying `port`, or null when no active preview holds
   * it. Lets the preview proxy bind a staff token to the job that minted it:
   * preview ports recycle from a small range, so a port-only token would
   * otherwise alias onto whatever job later reuses the port. See
   * `verifyPreviewToken`.
   */
  jobIdForPort(port: number): string | null {
    const ref = this.previewForPort(port);
    // A `main` occupant has no job. Callers treat null as "mint/accept no staff
    // token" rather than "unbound token" — preview ports recycle, so an unbound
    // token would authorize whoever inherits the port next.
    return ref?.kind === 'worktree' ? ref.jobId : null;
  }

  /**
   * Called on an interval from server.ts. Cleans up FAILED previews only.
   *
   * A LIVE preview is never torn down on a timer any more — no idle
   * eviction, no lifetime ceiling. Testing a feature that waits (a
   * scheduler, a backfill) produces no proxy traffic for long stretches,
   * and a timer that kills the preview mid-wait is exactly the silent
   * surprise this system exists to prevent. A preview now ends only by
   * human action: Stop, a takeover, the PR closing, the worktree being
   * deleted, or a server restart. Coordination pressure is social instead:
   * the occupant sees how many teammates are waiting, and waiters can take
   * over at any time.
   *
   * A FAILED occupant is different — it serves nothing and nobody is using
   * it; it lingers only so its logs stay inspectable. After 30 quiet
   * minutes it is cleaned up (which, in split mode, is also what frees the
   * slot map of a dead entry).
   */
  checkIdle(nowMs: number = this.now()): void {
    // Snapshot: stopInternal mutates the map (and may re-populate it via the
    // restore path), so iterating it live would be undefined.
    for (const [projectId, slot] of [...this.slots]) {
      if (slot.occupantKind === 'main') continue;
      if (slot.status !== 'failed') continue;
      const idle = nowMs - slot.lastActivityAt;
      if (idle >= PR_PREVIEW_IDLE_MS) {
        console.log(`[preview-slot] failed preview idle ${Math.round(idle / 60000)}min — cleaning up ${this.describe(slot)}`);
        this.stopInternal(projectId, 'idle');
      }
    }
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private async runPipeline(
    projectId: string,
    gen: number,
    portKey: string,
    /** Null for a `main` occupant — it has no job and no worktree. */
    job: Job | null,
    mainRepoPath: string | null,
    startCommands: Array<{ id: string; name?: string; command: string }>,
    setupCommand: string | null,
    copyGlobs: string[],
    /** cwd for the spawned PTYs: the worktree, or the main checkout folder. */
    cwd: string,
    /** Pinned base port (slot mode), or null to scan for a free block. */
    basePort: number | null,
    opts?: { sandbox?: boolean },
  ): Promise<void> {
    // Every await below can be raced by a stop/swap on THIS project's slot, so
    // liveness is re-checked against the slot, not a captured reference.
    const live = (): boolean => this.slots.get(projectId)?.generation === gen;
    const slot = (): ActivePreview | undefined => {
      const s = this.slots.get(projectId);
      return s?.generation === gen ? s : undefined;
    };

    // Env copy and setup exist only to make a fresh WORKTREE resemble the main
    // checkout. For a main occupant there is nothing to seed and nothing to set
    // up — it is the thing being copied from.
    // A private browser job's tree is its own: root never writes into it by path, and
    // its code runs only as the job.
    const privateTree = job ? (currentIsolation()?.privateTreeOf?.(job.id) ?? null) === job.gitWorktreePath : false;
    if (job && mainRepoPath && copyGlobs.length > 0) {
      if (privateTree) await this.copyEnvFiles(mainRepoPath, job.gitWorktreePath!, copyGlobs, { asOwner: true });
      else await this.copyEnvFiles(mainRepoPath, job.gitWorktreePath!, copyGlobs);
      if (!live()) return;
    }

    if (job && setupCommand && !this.setupAlreadyDone(job.gitWorktreePath!)) {
      let lastEmit = 0;
      // The setup is the worktree's own code (install scripts, builds): it runs as the job.
      const setup = await this.runSetup(setupCommand, job.gitWorktreePath!, (tail) => {
        const s = slot();
        if (!s) return;
        s.logTail = tail;
        const t = this.now();
        if (t - lastEmit >= 250) { lastEmit = t; this.emitState(projectId); }
      }, { jobId: job.id, ...(privateTree ? { markDone: true } : {}) });
      if (!live()) return;
      if (!setup.ok) { this.fail(projectId, gen, 'Setup command failed', setup.output); return; }
      // Flush the final tail so the complete output is always visible even if
      // the last chunk was throttled.
      const flushed = slot();
      if (flushed) { flushed.logTail = setup.output; this.emitState(projectId); }
      if (!privateTree) await this.recordSetupDone(job.gitWorktreePath!); // a private tree's setup marked itself, as the job
      if (!live()) return;
    }

    // Reserve one port per start command as a contiguous block. The base is the
    // probed/frontend port exported as $PORT; the rest ($((PORT+1)), …) are held
    // for secondary processes (e.g. a backend) so they can't race another
    // allocation. Only the base is proxied externally — secondary services are
    // reached intra-worktree on localhost.
    // Slot mode pins the block so the preview URL survives a takeover; split
    // mode scans for any free window. A pinned conflict throws — see
    // PreviewManager.reservePortBlock for why it must not slide.
    const port = basePort !== null
      ? await this.deps.previewManager.reservePortBlock(portKey, basePort, startCommands.length, {
          // Handing the pinned port over from the previous occupant is the
          // NORMAL path, and its dev server takes a moment to die after the
          // PTY is signalled. Without this grace every takeover and restore
          // would fail with "port in use".
          waitForFreeMs: this.deps.pinnedHandoffMs ?? PINNED_PORT_HANDOFF_MS,
          // Abandon inside the queue if we were superseded while waiting, so a
          // dead generation cannot hold the block against the live one.
          isStale: () => !live(),
        })
      : await this.deps.previewManager.allocatePortBlock(portKey, startCommands.length);
    if (!live()) { this.deps.previewManager.releasePort(portKey); return; }
    slot()!.port = port;
    // Persist on the job so the proxy's port→project resolution (widget
    // injection) and any port-conflict checks see this preview. A main occupant
    // has no job row to persist onto.
    if (job) this.deps.jobService.setPreview(job.id, `http://localhost:${port}`, port);

    // Provision the sandbox: allocate scratch data dir, compute spec, bring up netns+veth+proxy.
    const worktreePath = cwd;

    // Sandbox is OFF by default — dormant until the smoke gate passes on a built image.
    // opts?.sandbox provides a per-call override (e.g. widget-exposed previews force sandbox ON
    // without flipping the global RUNHQ_PREVIEW_SANDBOX_ENABLED, which would also affect
    // internal workspace previews). Precedence: per-call > deps > env.
    // The sandbox isolates UNREVIEWED branch code. The main checkout is the
    // trusted baseline the workspace already runs, so a main occupant is never
    // sandboxed regardless of the flag.
    const sandboxEnabled = job !== null
      && (opts?.sandbox ?? this.deps.sandboxEnabled ?? (process.env.RUNHQ_PREVIEW_SANDBOX_ENABLED === 'true'));

    let sandboxSpec: SandboxSpec | null = null;
    if (sandboxEnabled) {
      const previewId = `preview-${job!.id}-${gen}`;
      const netns = this.sandbox.netnsName(job!.id);
      const { hostIp, proxyPort } = RealPreviewSandbox.subnetFor(job!.id);
      const proxyUrl = `http://${hostIp}:${proxyPort}`;
      const dataDir = await this.mkDataDir(job!.id);
      sandboxSpec = { jobId: job!.id, worktreePath, dataDir, port, netns, previewId, proxyUrl };
      if (!live()) {
        // Release the (generation-unique) port key, but do NOT clear the job's
        // preview row: a newer generation for the same job may already have
        // written its own URL there, and jobId is not generation-scoped.
        // stopInternal's releaseResources already cleared it for OUR generation.
        this.deps.previewManager.releasePort(portKey);
        return;
      }

      // TODO: project.previewEgressAllowlist (config, future task)
      await this.sandbox.provision(sandboxSpec, []);
      if (!live()) {
        await this.sandbox.teardown(sandboxSpec).catch(() => { /* best-effort */ });
        return;
      }
      slot()!.sandboxSpec = sandboxSpec;
    }

    slot()!.status = 'starting';
    this.emitState(projectId);

    const ownerChannel = job ? (job.channelId ?? `pr-preview:${job.id}`) : `preview-slot:${projectId}`;
    for (const cmd of startCommands) {
      // Re-check BEFORE spawning: a teardown between two commands must not keep
      // spawning dev servers into a slot that no longer exists.
      if (!live()) return;
      const sessionId = this.deps.terminalManager.createSession(ownerChannel, {
        cwd,
        source: 'pr-preview',
        // Label names the occupant kind: split-mode PR previews keep their
        // existing "PR preview: X" wording, main occupants say "Preview: X".
        label: job
          ? (cmd.name ? `PR preview: ${cmd.name}` : 'PR preview')
          : (cmd.name ? `Preview: ${cmd.name}` : 'Preview'),
        ...(job ? { jobId: job.id, projectId: job.projectId } : { projectId }),
        commandId: `pr-preview:${cmd.id}`,
      });
      if (sandboxSpec) {
        // Sandboxed: run the dev server inside the netns + bwrap wrap.
        const { exec, args } = this.sandbox.wrapCommand(sandboxSpec, cmd.command);
        const wrapped = [exec, ...args.map(shellQuote)].join(' ');
        this.deps.terminalManager.write(sessionId, wrapped.replace(/\r?\n/g, ' ') + '\r');
      } else {
        // Legacy unsandboxed path: export PORT then run the raw command.
        this.deps.terminalManager.write(sessionId, `export PORT=${port}\r`);
        this.deps.terminalManager.write(sessionId, cmd.command.replace(/\r?\n/g, '\r') + '\r');
      }
      // And re-check AFTER: `slot()!` used to throw here when the generation
      // died mid-spawn, leaving a live dev server that nothing tracked and so
      // nothing ever closed — a duplicate backend, which is exactly what the
      // slot exists to prevent. Close it ourselves instead.
      const current = slot();
      if (!current) {
        try { this.deps.terminalManager.close(sessionId); } catch { /* already gone */ }
        return;
      }
      current.terminalSessionIds.push(sessionId);
    }

    // Publish the live session ids now, not on 'ready'. The probe loop below is
    // the longest phase of a start (and the one that hangs when a dev server
    // misbehaves), so the UI needs the terminals *during* it — otherwise the
    // only thing a user can do while it says "Starting…" is wait blind.
    this.emitState(projectId);

    for (let i = 0; i < this.maxProbeAttempts; i++) {
      if (!live()) return;
      if (await this.probe(port)) {
        if (!live()) return;
        const ready = slot()!;
        ready.status = 'ready';
        ready.lastActivityAt = this.now();
        this.emitState(projectId);
        return;
      }
      await this.sleep(this.probeIntervalMs);
    }
    this.fail(projectId, gen, `Dev server did not start listening on port ${port} within ${(this.maxProbeAttempts * this.probeIntervalMs) / 1000}s`, null, { keepSessions: true });
  }

  /**
   * Explain a worktree failure that is probably a missing `.env`.
   *
   * Copying is opt-in, so the common first-run failure is an app dying for want
   * of a file the main checkout has and the fresh worktree does not. Emitted
   * asynchronously as a follow-up state so it never delays the failure itself.
   */
  private hintMissingEnv(projectId: string, gen: number): void {
    const slot = this.slots.get(projectId);
    if (slot?.generation !== gen || slot.occupantKind !== 'worktree') return;
    const project = this.deps.projectService.get(projectId);
    const main = project?.startingFolder ?? null;
    // Only when they have NOT opted in — if they have, a missing file is a
    // different problem and this guess would be noise.
    if (!main || (project?.previewCopyPaths ?? []).length > 0) return;
    const worktree = this.worktreePathFor(slot);
    if (!worktree) return;

    void this.findMissingEnv(main, worktree).then((missing) => {
      if (missing.length === 0) return;
      const cur = this.slots.get(projectId);
      if (cur?.generation !== gen || cur.status !== 'failed') return;
      const names = missing.join(', ');
      cur.error =
        `${cur.error}\n\nThis worktree has no ${names} — the project's checkout does. ` +
        `Preview worktrees start from a clean git checkout, so git-ignored files are absent. ` +
        `Add them under Settings → Preview → "Files to copy into previews".`;
      this.emitState(projectId);
    }).catch(() => { /* a diagnostic must never mask the failure it explains */ });
  }

  /** Worktree path of a worktree occupant, if the job still resolves. */
  private worktreePathFor(slot: ActivePreview): string | null {
    if (!slot.branch) return null;
    const job = this.deps.jobService.getByGitBranch(this.deps.serverId, slot.branch);
    return job?.gitWorktreePath ?? null;
  }

  private fail(projectId: string, gen: number, error: string, logTail: string | null, opts?: { keepSessions?: boolean }): void {
    const cur = this.slots.get(projectId);
    if (cur?.generation !== gen) return;
    console.warn(`[preview-slot] failed for ${this.describe(cur)}: ${error}`);

    // Keeping a failed occupant's sessions alive is a split-mode affordance
    // (its port is dynamic and never public). On a PINNED port it is unsafe on
    // two counts: exposure suspension is derived from the slot holding the
    // port, so nulling `port` below would re-expose the URL while the
    // unreviewed branch's dev server is still running and may yet bind it —
    // and those surviving processes would also block the restore's reservation
    // of the same port. Close them.
    const pinned = cur.port !== null && this.isPinnedOccupant(cur);
    const keepSessions = opts?.keepSessions === true && !pinned;

    if (keepSessions) {
      // Release port + clear job preview, but keep terminal sessions open so
      // logs remain accessible in the UI. The sessions will be closed by the
      // next start()/stop() call via releaseResources(), or by checkIdle().
      if (cur.port !== null) {
        this.deps.previewManager.releasePort(cur.portKey);
        if (cur.jobId) this.deps.jobService.setPreview(cur.jobId, null, null);
        cur.port = null;
      }
      // Tear down the sandbox (netns/veth/proxy + scratch dataDir) so that a
      // probe-timeout failure doesn't leave them alive until the idle reaper.
      // Clear sandboxSpec first to prevent stopInternal() from double-tearing down.
      if (cur.sandboxSpec) {
        const spec = cur.sandboxSpec;
        cur.sandboxSpec = null;
        this.sandbox.teardown(spec).catch((err) => {
          console.warn(`[pr-preview] sandbox teardown on fail for job ${spec.jobId}: ${err instanceof Error ? err.message : String(err)}`);
        });
        fs.promises.rm(spec.dataDir, { recursive: true, force: true }).catch(() => { /* best-effort */ });
      }
    } else {
      this.releaseResources(cur);
    }
    cur.status = 'failed';
    cur.error = error;
    cur.logTail = logTail;
    cur.lastActivityAt = this.now();
    this.emitState(projectId);

    this.hintMissingEnv(projectId, gen);

    // A failed WORKTREE start must not leave a project's shared preview dead.
    // The failure has already been emitted above — the client keeps `error` and
    // `logTail` from that payload — so the slot can return to its resting state.
    // Split mode and main occupants are unaffected (restoreMain no-ops).
    if (cur.occupantKind === 'worktree') this.restoreMain(projectId);
  }

  /**
   * Tear the active preview down and announce it. Every caller states WHY —
   * the reason rides the terminal payload so the UI can tell "you stopped it"
   * apart from "a teammate took the slot".
   */
  private stopInternal(
    projectId: string,
    reason: PrPreviewStopReason,
    replacedByBranch?: string,
    replacedByProjectId?: string,
    opts?: {
      /** restore:false when the caller installs its own occupant right after. */
      restore?: boolean;
      /**
       * freedCheck:false when the worktree capacity is changing HANDS, not
       * freeing — start() installs the successor synchronously after this
       * returns, so "no worktree occupant remains" would be momentarily true
       * and a "slot is free" ping would be a lie.
       */
      freedCheck?: boolean;
      /** Who took the slot (start() displacements) — for the taken ping. */
      takenBy?: { userId: string | null; name: string | null; jobId: string | null };
      /** Whose action this stop is — excluded from the freed recipients. */
      actorUserId?: string | null;
    },
  ): void {
    const prev = this.slots.get(projectId);
    if (!prev) return;
    // Remember how this worktree occupancy ended (captured BEFORE
    // releaseResources nulls the port). 'restarted' is the same occupancy
    // coming back, not an ending story worth telling a visitor.
    if (prev.occupantKind === 'worktree' && reason !== 'restarted') {
      this.lastEnded.set(projectId, {
        projectId,
        port: prev.port,
        jobId: prev.jobId,
        branch: prev.branch,
        reason,
        endedAt: this.now(),
        startedByUserId: prev.startedByUserId,
        startedByName: prev.startedByName,
      });
    }
    this.generation++; // abort any in-flight pipeline
    this.releaseResources(prev);
    prev.status = 'stopped';
    prev.stoppedReason = reason;
    prev.replacedByBranch = replacedByBranch ?? null;
    prev.replacedByProjectId = replacedByProjectId ?? null;
    this.slots.delete(projectId);
    this.deps.eventBus.emit('pr-preview:status', this.toPayload(prev));
    // Teardown sandbox async (best-effort — do not block the sync stop path).
    if (prev.sandboxSpec) {
      const spec = prev.sandboxSpec;
      const dataDir = spec.dataDir;
      this.sandbox.teardown(spec).catch((err) => {
        console.warn(`[pr-preview] sandbox teardown failed for job ${spec.jobId}: ${err instanceof Error ? err.message : String(err)}`);
      });
      fs.promises.rm(dataDir, { recursive: true, force: true }).catch(() => { /* best-effort */ });
    }
    // People-facing consequences of this teardown, both fire-and-forget.
    if (prev.occupantKind === 'worktree') {
      // "Your preview was taken" — only for a real takeover BY someone else's
      // start. The notifier drops self-displacement; a missing startedByUserId
      // (automation, pre-attribution occupant) means there is nobody to tell.
      if (reason === 'replaced' && opts?.takenBy && prev.startedByUserId && replacedByBranch) {
        this.deps.previewNotifier?.previewTaken({
          userId: prev.startedByUserId,
          projectId,
          jobId: prev.jobId,
          branch: prev.branch ?? '',
          byBranch: replacedByBranch,
          byJobId: opts.takenBy.jobId,
          byUserName: opts.takenBy.name,
          byUserId: opts.takenBy.userId,
        });
      }
      // "The slot is free" — the workspace-wide worktree capacity (cap 1) is
      // the contended resource, so this fires only when NO worktree occupant
      // remains anywhere, and never mid-handover (freedCheck:false).
      if (opts?.freedCheck !== false && !this.hasWorktreeOccupant()) {
        this.deps.previewNotifier?.slotFreed({
          projectId,
          endedBranch: prev.branch,
          endedJobId: prev.jobId,
          reason,
          actorUserId: opts?.actorUserId ?? null,
          endedStartedByUserId: prev.startedByUserId,
        });
      }
    }
    // A freed slot returns to its resting state. Skipped when the caller is
    // about to install its own occupant, and when the departing occupant WAS
    // main (restoring it would undo the stop).
    if (opts?.restore !== false && prev.occupantKind === 'worktree') {
      this.restoreMain(projectId);
    }
  }

  /**
   * True while any project's slot holds a WORKTREE occupant. This is the
   * workspace's single contended preview resource (PREVIEW_CONCURRENCY_CAP=1):
   * main occupants don't count — starting over one never displaces a person.
   * Used by the freed-notification check and the watch route's "already free".
   */
  hasWorktreeOccupant(): boolean {
    return this.currentWorktreeOccupant() !== null;
  }

  /**
   * The worktree occupant currently holding the workspace's preview capacity,
   * or null. Lets the watch route address the "someone is waiting on you"
   * ping to whoever is actually being waited on.
   */
  currentWorktreeOccupant(): {
    projectId: string; jobId: string | null; branch: string | null;
    startedByUserId: string | null; startedByName: string | null;
    startedAt: number;
  } | null {
    for (const slot of this.slots.values()) {
      if (slot.occupantKind !== 'worktree') continue;
      return {
        projectId: slot.projectId, jobId: slot.jobId, branch: slot.branch,
        startedByUserId: slot.startedByUserId, startedByName: slot.startedByName,
        startedAt: slot.startedAt,
      };
    }
    return null;
  }

  /**
   * Re-broadcast state after the watch registry changed: watchersCount rides
   * every payload, and the occupant's UI must reflect a queue forming (or
   * dissolving) without waiting for the next slot transition.
   */
  emitWatchersChanged(): void {
    for (const [projectId, slot] of this.slots) {
      if (slot.occupantKind === 'worktree') this.emitState(projectId);
    }
  }

  /**
   * Return the project's slot to its resting state: the main checkout.
   *
   * Fire-and-forget — a restore failure must not propagate into whatever tore
   * the previous occupant down. Only slot mode restores; in split mode the main
   * checkout is not a slot occupant at all.
   */
  private restoreMain(projectId: string): void {
    const project = this.deps.projectService.get(projectId);
    if (project?.previewMode !== 'slot') return;
    if (project.previewMainDisabled) return;

    const held = this.slots.get(projectId);
    if (held) {
      // A LIVE occupant took the slot legitimately — leave it alone. Only a
      // FAILED worktree occupant is displaced, and only because its own failure
      // is what triggered this restore.
      if (held.occupantKind !== 'worktree' || held.status !== 'failed') return;
      this.stopInternal(projectId, 'restarted', undefined, undefined, { restore: false });
    }

    void this.startMain(projectId).catch((err) => {
      console.warn(`[preview-slot] main restore failed for ${projectId}: ${err instanceof Error ? err.message : String(err)}`);
    });
  }

  /** True when this occupant runs on the project's pinned (slot-mode) block. */
  private isPinnedOccupant(p: ActivePreview): boolean {
    return this.deps.projectService.get(p.projectId)?.previewMode === 'slot';
  }

  /** Identity of the config an occupant is running, for staleness detection. */
  private configKeyFor(
    startCommands: Array<{ id: string; command: string }>,
    basePort: number | null,
  ): string {
    return JSON.stringify({
      cmds: startCommands.map((c) => `${c.id}\u0000${c.command}`),
      basePort,
    });
  }

  /** Human-readable occupant for log lines — a main occupant has no jobId. */
  private describe(p: ActivePreview): string {
    return p.occupantKind === 'main' ? `main checkout of ${p.projectId}` : `job ${p.jobId}`;
  }

  /** Close sessions + release port + clear the job's preview fields. Safe to call twice. */
  private releaseResources(p: ActivePreview): void {
    for (const id of p.terminalSessionIds) {
      try { this.deps.terminalManager.close(id); } catch { /* already gone */ }
    }
    p.terminalSessionIds = [];
    if (p.port !== null) {
      this.deps.previewManager.releasePort(p.portKey);
      if (p.jobId) this.deps.jobService.setPreview(p.jobId, null, null);
      p.port = null;
    }
  }

  private emitState(projectId: string): void {
    const slot = this.slots.get(projectId);
    if (!slot) return;
    this.deps.eventBus.emit('pr-preview:status', this.toPayload(slot));
  }

  private toPayload(p: ActivePreview): PrPreviewStatePayload {
    return {
      projectId: p.projectId, occupantKind: p.occupantKind,
      jobId: p.jobId, branch: p.branch, status: p.status,
      port: p.port, error: p.error, logTail: p.logTail,
      terminalSessionIds: [...p.terminalSessionIds],
      startedByUserId: p.startedByUserId, startedByName: p.startedByName,
      startedAt: p.startedAt, lastActivityAt: p.lastActivityAt,
      watchersCount: this.deps.previewNotifier?.watchCount() ?? null,
      watchers: this.deps.previewNotifier?.watchList() ?? null,
      // Only a torn-down preview carries a reason; omit the keys entirely
      // otherwise so a live payload stays byte-identical to before.
      ...(p.stoppedReason
        ? {
            stoppedReason: p.stoppedReason,
            replacedByBranch: p.replacedByBranch,
            replacedByProjectId: p.replacedByProjectId,
          }
        : {}),
    };
  }
}
