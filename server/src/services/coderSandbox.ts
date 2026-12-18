import * as fs from 'node:fs';
import * as path from 'node:path';
import { SandboxUnavailableError, type ProjectSandboxState, type SandboxSpawnService } from './SandboxSpawnService.js';
import { coderHomeDirFor, prepareCoderHome } from './coderHome.js';
import { snapshotProcSubtrees, type ProcSnapshot } from './procTree.js';

/**
 * Confinement for the coder CLIs the chat surface spawns itself — the
 * stream-json `claude` behind the Formatted view and its `codex app-server`
 * — so a job that runs confined has a chat at all.
 *
 * A confined job's terminal is a bwrap sandbox with a per-agent coder HOME
 * (TerminalSessionManager → SandboxSpawnService). The chat processes used to
 * be spawned straight from the server, outside all of that, so the chat was
 * refused for every confined job — and a job CREATED for the chat (the
 * assigner prefers it) could not start its coder at all: an Errors-tab ticket
 * is untrusted, untrusted runs confined, and its launch threw "Claude Code
 * chat is unavailable for this job".
 *
 * Here the chat process gets the terminal's confinement exactly:
 *
 *  - the same decision (`strict`, or sandbox enabled and the project not
 *    trusted), from the same `getSandboxParams`;
 *  - the same bwrap invocation (`SandboxSpawnService.wrapCommand`), so every
 *    bind, mask and fail-closed refusal is the terminal's;
 *  - the same per-agent HOME (`coderHomeDirFor(dataDir, agentId)`), and the
 *    same name for the working directory inside the sandbox — so the chat and
 *    the terminal file ONE transcript, and a conversation moves between them
 *    with a plain `--resume` in either direction.
 *
 * The one thing a host-side reader needs to know about such a conversation is
 * where it lives: under {@link CoderConfinement.homeDir}, in the directory the
 * CLI derives from {@link CoderConfinement.asSeen} of the working directory —
 * the sandbox's name for it, not the host's resolved path.
 */

export interface CoderSpawn {
  command: string;
  args: string[];
  /** On input: the directory the CLI should run in (any host name for it). On output: a host directory to spawn bwrap from. */
  cwd: string;
}

export interface CoderConfinement {
  /** The per-agent coder HOME on the host — what the confined CLI sees as `~/.claude`, `~/.codex`. */
  readonly homeDir: string;
  /**
   * Whether the sandbox confines the CLI away from this server's own data
   * (`SandboxSpawnService.confinesAgents`). False under a container boundary:
   * the run is wrapped, but may not unlock bypass modes.
   */
  readonly confinesAgent: boolean;
  /**
   * A host directory the sandbox binds at the same path, read-write: where
   * files the CLI must read are staged (a Codex turn's images — `/tmp` inside
   * the sandbox is private).
   */
  readonly scratchDir: string;
  /**
   * The sandbox's name for a host directory — the cwd the CLI runs in and
   * records. Throws when the directory is outside what the sandbox binds.
   */
  asSeen(hostDir: string): string;
  /**
   * Wrap a coder CLI invocation in the sandbox. Prepares the coder HOME first.
   * @throws SandboxUnavailableError when the run must be confined and cannot be.
   */
  wrap(spawn: CoderSpawn): CoderSpawn;
  /** Take on the child a {@link wrap}ped spawn produced, so its signals reach the CLI — see {@link forwardSignalsIntoSandbox}. */
  adopt<T extends SignalableChild>(child: T): T;
}

export interface CoderSandboxDeps {
  sandboxSpawnService: Pick<SandboxSpawnService, 'wrapCommand' | 'confinesAgents'>;
  /** The terminals' resolver — see server.ts. Null: the project/job is not sandboxed at all. */
  getSandboxParams: (
    projectId: string | null | undefined,
    jobId: string | null | undefined,
  ) => { state: ProjectSandboxState; worktreePath?: string } | null;
  dataDir: string;
  /** HOME of the account the coders are signed in under. */
  ownerHome?: string;
}

export class CoderSandboxCwdError extends Error {
  constructor(readonly hostDir: string) {
    super(`${hostDir} is outside this job's sandbox`);
    this.name = 'CoderSandboxCwdError';
  }
}

function realpathOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

export class CoderSandbox {
  constructor(private readonly deps: CoderSandboxDeps) {}

  /**
   * How `agentId`'s coder processes for this project/job run: confined, or
   * null when they run as the account itself. The same predicate the
   * terminals apply, so a chat is confined exactly when its terminal is.
   */
  confinementFor(agentId: string, projectId: string | null | undefined, jobId: string | null | undefined): CoderConfinement | null {
    if (!projectId && !jobId) return null;
    const params = this.deps.getSandboxParams(projectId, jobId);
    if (!params) return null;
    const { state, worktreePath } = params;
    if (!state.strict && !(state.enabled && !state.trusted)) return null;

    const { sandboxSpawnService, dataDir } = this.deps;
    const ownerHome = this.deps.ownerHome ?? (process.env.HOME || '/root');
    const homeDir = coderHomeDirFor(dataDir, agentId);
    // The agent's session dir — bound at its own path by wrapCommand.
    const scratchDir = path.resolve(dataDir, 'sessions', agentId);

    // What the sandbox binds, by the names it binds them under: a strict run
    // with a worktree sees ONLY the worktree (see buildBwrapInvocation).
    const roots = (state.strict && worktreePath ? [worktreePath] : [worktreePath, state.projectFolder])
      .filter((r): r is string => !!r);

    const asSeen = (hostDir: string): string => {
      const real = realpathOr(hostDir);
      for (const root of roots) {
        const realRoot = realpathOr(root);
        if (real === realRoot) return root;
        if (real.startsWith(realRoot + path.sep)) return path.join(root, path.relative(realRoot, real));
      }
      throw new CoderSandboxCwdError(hostDir);
    };

    return {
      homeDir,
      confinesAgent: sandboxSpawnService.confinesAgents(),
      scratchDir,
      asSeen,
      wrap: (spawn) => {
        // Nothing to confine the process to (a strict run whose project has no
        // folder): the same fail-closed refusal the terminal gets.
        if (roots.length === 0) throw new SandboxUnavailableError(state.projectId, state.strict ? 'untrusted' : 'sandbox-enabled');
        const sandboxCwd = asSeen(spawn.cwd);
        // bwrap refuses to start on a missing bind source, and an unprepared
        // home is one the CLI is logged out of and forgets in: both must hold
        // before the spawn, or the chat dies with no conversation to show.
        fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
        prepareCoderHome(homeDir, ownerHome, sandboxCwd);
        const wrapped = sandboxSpawnService.wrapCommand({
          state,
          command: spawn.command,
          commandArgs: spawn.args,
          cwd: sandboxCwd,
          worktreePath,
          sessionDir: scratchDir,
          coderHomeDir: homeDir,
        });
        // bwrap is exec'd on the host before it enters the sandbox, so its
        // cwd must be a real host directory; it chdirs inside on its own.
        return { command: wrapped.command, args: wrapped.args, cwd: worktreePath ?? state.projectFolder };
      },
      adopt: (child) => forwardSignalsIntoSandbox(child),
    };
  }
}

/** The part of a spawned child a signal is delivered through. */
export interface SignalableChild {
  pid?: number;
  kill(signal?: NodeJS.Signals | number): boolean;
}

/**
 * Route a confined child's signals to the CLI inside the sandbox.
 *
 * The child a confined spawn returns is `bwrap`, and bwrap forwards nothing:
 * SIGTERM kills it outright, its PID namespace collapses, and the CLI inside
 * is SIGKILLed mid-write (verified on bubblewrap 0.8). A chat process is
 * closed with SIGTERM precisely so `claude` can finish its transcript before a
 * terminal `--resume`s it — so the polite signals go to the CLI itself, the
 * first process below bwrap's own init (host pids are valid across the PID
 * namespace). SIGKILL, and any signal sent once the CLI is not found (not
 * started yet, already gone), still go to bwrap, which takes the whole sandbox
 * down with it.
 */
export function forwardSignalsIntoSandbox<T extends SignalableChild>(
  child: T,
  deps: { snapshot?: (rootPid: number) => ProcSnapshot; kill?: (pid: number, signal: NodeJS.Signals | number) => void } = {},
): T {
  const snapshot = deps.snapshot ?? ((rootPid: number) => snapshotProcSubtrees([rootPid]));
  const kill = deps.kill ?? ((pid: number, signal: NodeJS.Signals | number) => process.kill(pid, signal));
  const raw = child.kill.bind(child);
  child.kill = (signal: NodeJS.Signals | number = 'SIGTERM') => {
    if (signal !== 'SIGKILL' && signal !== 9 && typeof child.pid === 'number') {
      const inner = snapshot(child.pid).descendantsOf(child.pid).find((p) => p.comm !== 'bwrap');
      if (inner) {
        try {
          kill(inner.pid, signal);
          return true;
        } catch {
          /* gone between the snapshot and the signal — bwrap below */
        }
      }
    }
    return raw(signal);
  };
  return child;
}
