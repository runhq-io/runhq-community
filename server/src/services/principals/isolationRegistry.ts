/**
 * The one place a launch asks "are jobs isolated right now, and as whom?" — kept apart from IsolationPolicy so
 * workloadPriority (which every spawner already goes through) can consult it without importing the policy's
 * dependencies back into itself.
 */
import * as path from 'node:path';
import type { Principal } from './Principal.js';

export interface IsolatedLaunchRequest {
  command: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  principal: Principal;
  /** Extra `cgroup.procs` files the root wrapper joins before dropping privileges (a memory scope). */
  joinCgroups?: readonly string[];
  /** The directory the workload runs in: its project tree is made group-shared before the launch. */
  cwd?: string;
  /** The launch's CPU group's `cgroup.procs` (workloadPriority's, for its priority class), joined first. */
  workloadJoinPath?: string | null;
  /** The launch's niceness (its workloadPriority class). Default: WORKLOAD_NICENESS. */
  niceness?: number;
  /** Server secrets passed by name to a `tool` principal (an allow-list; ignored for any other kind). */
  passSecrets?: readonly string[];
}

export interface IsolatedLaunchResult {
  command: string;
  args: string[];
  env: Record<string, string>;
}

export interface IsolationLauncher {
  /** The switch is on: every launch must go through {@link launch}. */
  active(): boolean;
  /** Build the isolated launch, or throw: never a root launch while active. */
  launch(req: IsolatedLaunchRequest): IsolatedLaunchResult;
  /** The HOME a principal's processes get (named before the launch where a sandbox must bind into it). */
  homeFor(principal: Principal): string;
  /** The uid/gid a principal runs as, so the server can hand a file it wrote to that account (injectEnv). */
  accountFor(principal: Principal): { uid: number; gid: number };
  /**
   * The server's own `git` in `cwd`, as the account that owns the tree when it is one jobs can write (a shared project
   * tree: the service account; a private browser job's tree: that job) — never root there. Null when `cwd` is no
   * job's to write: the caller runs its hardened root git as before. `args` are the caller's git arguments (the
   * hardening `-c` set is added here); `env` its hardened environment.
   */
  git(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): (IsolatedLaunchResult & { principal: Principal }) | null;
  /**
   * The server's own git is about to run as ROOT in `cwd` (the switch is off). Records an unisolated launch when `cwd`
   * is a tree jobs or members can write (its repo config is theirs to plant, and root git would execute it).
   */
  noteRootGit?(cwd: string): void;
  /** A private browser job's own tree (persisted), or null: the only directory its processes may run in. */
  privateTreeOf?(jobId: string): string | null;
  /** Resolves once the principal's API socket listens (a network git asks its credential helper over it). */
  ready?(principal: Principal): Promise<void>;
}

let current: IsolationLauncher | null = null;
/** Where an unisolated launch is recorded (bootTaint.ts): configured at the server's start, before anything launches. */
let unisolatedRecorder: ((reason: string) => void) | null = null;

export function registerIsolation(launcher: IsolationLauncher | null): void {
  current = launcher;
}

/**
 * Name the recorder of unisolated launches. Set at the very start of the server, so a
 * launch that happens before the isolation policy exists — which runs as root whatever the switch says — is recorded
 * too. Null: nothing records (tests that never isolate).
 */
export function setUnisolatedRecorder(record: ((reason: string) => void) | null): void {
  unisolatedRecorder = record;
}

/**
 * Something job-, member- or third-party-controlled is about to run as root (the switch is off, or no policy exists
 * yet): record it BEFORE the launch, so the boot is known to be tainted however the workload behaves afterwards.
 */
export function noteUnisolatedLaunch(reason: string): void {
  unisolatedRecorder?.(reason);
}

export function currentIsolation(): IsolationLauncher | null {
  return current;
}

/**
 * The directory a job's process runs in. A private browser job runs only in its own
 * tree: any other directory a launch path would have used (the project's checkout, a persisted terminal's cwd, a
 * client-named one) is replaced by the tree, whatever the switch says (a private job is private from its creation).
 * Every other job keeps `cwd`. Each launch path (terminal tabs, chat coders, headless coders, the server's own
 * commands for a job) passes its job id through here.
 */
export function cwdForJob(jobId: string | null | undefined, cwd: string | undefined): string | undefined {
  const tree = jobId ? current?.privateTreeOf?.(jobId) ?? null : null;
  if (!tree) return cwd;
  if (cwd && (cwd === tree || path.resolve(cwd).startsWith(tree + path.sep))) return cwd;
  return tree;
}
