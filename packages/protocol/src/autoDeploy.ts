/**
 * Deploy after merging — a project's automatic deploy, and the deploy it has
 * scheduled.
 *
 * When work lands on the branch an environment deploys (a pull request merged,
 * or a push), the project schedules a deploy of that environment `delayMs`
 * later. Every further landing before it runs RESTARTS the wait, so merges that
 * arrive close together ship as ONE deploy: with a one-hour delay, a merge at
 * 2:00 and another at 2:30 deploy together at 3:30. A delay of zero deploys as
 * soon as the work lands.
 *
 * "Landed" means the workspace's own checkout has it — a deploy runs against
 * that checkout (see DeployService), so a merge the local base could not take
 * schedules nothing: deploying then would ship the code from before it.
 *
 * The rules live here, in the protocol, because three places read them: the
 * workspace that schedules and fires, the settings page that explains why an
 * automatic deploy will or will not happen, and the Deploy tab that shows the
 * one coming.
 */
import type { DeployEnvironment } from './index.js';
import { deployEnvironmentBranch } from './deployEnvironment.js';

/** What a project does when work lands on the branch it deploys. */
export interface AutoDeployConfig {
  enabled: boolean;
  /** The environment to deploy — a {@link DeployEnvironment.id}. Null = not chosen yet. */
  environmentId: string | null;
  /**
   * How long after the LAST landing to deploy, in ms. Each landing restarts
   * the wait. 0 = deploy as soon as the work lands.
   */
  delayMs: number;
}

/** One hour: long enough to bundle a burst of merges into one deploy. */
export const DEFAULT_AUTO_DEPLOY_DELAY_MS = 60 * 60 * 1000;

/** A week. Beyond it a "scheduled" deploy is a forgotten one. */
export const MAX_AUTO_DEPLOY_DELAY_MS = 7 * 24 * 60 * 60 * 1000;

/** Off, with the default wait — what a project that never set it up reads as. */
export const DEFAULT_AUTO_DEPLOY_CONFIG: AutoDeployConfig = {
  enabled: false,
  environmentId: null,
  delayMs: DEFAULT_AUTO_DEPLOY_DELAY_MS,
};

/** Is `delayMs` a wait this feature accepts — a whole number of ms within the cap? */
export function isValidAutoDeployDelay(delayMs: unknown): delayMs is number {
  return typeof delayMs === 'number' && Number.isInteger(delayMs) && delayMs >= 0 && delayMs <= MAX_AUTO_DEPLOY_DELAY_MS;
}

/**
 * The stored config, read defensively: a missing or malformed value reads as
 * the default (off), never as a half-config that deploys somewhere unexpected.
 */
export function readAutoDeployConfig(raw: unknown): AutoDeployConfig {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_AUTO_DEPLOY_CONFIG };
  const r = raw as Partial<Record<keyof AutoDeployConfig, unknown>>;
  return {
    enabled: r.enabled === true,
    environmentId: typeof r.environmentId === 'string' && r.environmentId.length > 0 ? r.environmentId : null,
    delayMs: isValidAutoDeployDelay(r.delayMs) ? r.delayMs : DEFAULT_AUTO_DEPLOY_DELAY_MS,
  };
}

/**
 * The deploy a project has scheduled because work landed — at most one per
 * project, for the configured environment.
 */
export interface ScheduledDeploy {
  environmentId: string;
  /** When it runs (epoch ms): the last landing plus the configured delay. */
  dueAt: number;
  /** The first landing this deploy bundles. */
  firstLandedAt: number;
  /** The latest landing — the one {@link dueAt} counts from. */
  lastLandedAt: number;
  /** How many landings it bundles. */
  landings: number;
  /**
   * The merged branches it bundles, oldest first (a push names none). For the
   * people reading the Deploy tab: what is about to ship.
   */
  branches: string[];
  /**
   * It came due while a deploy to the same environment was still running. It
   * runs when that one ends — the running deploy started before these landings,
   * so it does not carry them.
   */
  waitingForRun?: boolean;
  /**
   * It carries a merged TEST FIX (Fix failed tests): the job started for an
   * environment's failed tests merged, so that environment deploys again at
   * once — due immediately, no wait, and whether or not Deploy after merging
   * is on or points elsewhere. Merges already waiting for the same
   * environment ride along. See {@link testFixRedeployReadiness}.
   */
  testFix?: boolean;
}

/** One landing on the deployed branch. */
export interface DeployLanding {
  environmentId: string;
  at: number;
  /** The merged pull request's head branch, when the landing was a merge. */
  branch?: string | null;
}

/** Cap on remembered branch names — the count is kept regardless. */
const MAX_BUNDLED_BRANCHES = 50;

/**
 * Fold a landing into the scheduled deploy: start one, or bundle into the one
 * already waiting and restart its wait. A deploy waiting for a running one is
 * bundled the same way — the new work restarts the wait like any other.
 *
 * A scheduled deploy for a DIFFERENT environment (the setting changed since it
 * was scheduled) is replaced, not merged: it would otherwise run against an
 * environment nobody chose any more.
 */
export function bundleLanding(prev: ScheduledDeploy | null | undefined, landing: DeployLanding, delayMs: number): ScheduledDeploy {
  const dueAt = landing.at + delayMs;
  const branch = landing.branch?.trim() || null;
  if (!prev || prev.environmentId !== landing.environmentId) {
    return {
      environmentId: landing.environmentId,
      dueAt,
      firstLandedAt: landing.at,
      lastLandedAt: landing.at,
      landings: 1,
      branches: branch ? [branch] : [],
    };
  }
  const branches = branch && !prev.branches.includes(branch)
    ? [...prev.branches, branch].slice(-MAX_BUNDLED_BRANCHES)
    : prev.branches;
  return {
    environmentId: prev.environmentId,
    dueAt,
    firstLandedAt: prev.firstLandedAt,
    lastLandedAt: landing.at,
    landings: prev.landings + 1,
    branches,
  };
}

/** The stored scheduled deploy, or null when there is none or it does not parse. */
export function readScheduledDeploy(raw: unknown): ScheduledDeploy | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Partial<Record<keyof ScheduledDeploy, unknown>>;
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  if (typeof r.environmentId !== 'string' || !r.environmentId || !num(r.dueAt)
    || !num(r.firstLandedAt) || !num(r.lastLandedAt) || !num(r.landings)) return null;
  return {
    environmentId: r.environmentId,
    dueAt: r.dueAt,
    firstLandedAt: r.firstLandedAt,
    lastLandedAt: r.lastLandedAt,
    landings: r.landings,
    branches: Array.isArray(r.branches) ? r.branches.filter((b): b is string => typeof b === 'string') : [],
    ...(r.waitingForRun === true ? { waitingForRun: true } : {}),
    ...(r.testFix === true ? { testFix: true } : {}),
  };
}

/**
 * Whether a merged test fix can redeploy the environment whose tests failed,
 * and if not, why. The environment must still exist, have a deploy command,
 * and deploy the branch the fix merged into — a deploy runs against the
 * project's checkout of that branch.
 */
export type TestFixRedeployReadiness =
  | { state: 'ready'; environment: DeployEnvironment }
  | { state: 'environment_missing' }
  | { state: 'no_command'; environment: DeployEnvironment }
  /** The environment deploys a branch the fix did not merge into. */
  | { state: 'branch_mismatch'; environment: DeployEnvironment; mergedInto: string };

export function testFixRedeployReadiness(
  project: { deployConfig?: { environments: DeployEnvironment[] } | null; baseBranch?: string | null },
  environmentId: string,
  /** The branch the fix merged into; null = judge only that the environment can deploy (a stored redeploy). */
  mergedInto: string | null,
): TestFixRedeployReadiness {
  const environment = project.deployConfig?.environments.find((e) => e.id === environmentId);
  if (!environment) return { state: 'environment_missing' };
  if (!environment.command.trim()) return { state: 'no_command', environment };
  if (mergedInto !== null && deployEnvironmentBranch(environment, project) !== mergedInto) return { state: 'branch_mismatch', environment, mergedInto };
  return { state: 'ready', environment };
}

/**
 * Whether an automatic deploy can happen, and if not, why. One answer for the
 * workspace (which schedules nothing unless `ready`) and the settings page
 * (which says the reason beside the switch).
 *
 *  - `off`                 — switched off.
 *  - `no_environment`      — on, but no environment chosen.
 *  - `environment_missing` — the chosen environment was removed.
 *  - `no_command`          — the environment has no deploy command to run.
 *  - `not_linked`          — no GitHub repository, so nothing ever merges here.
 *  - `branch_mismatch`     — the environment deploys a branch work does not
 *                            merge into; nothing landing would ever start it.
 */
export type AutoDeployReadiness =
  | { state: 'ready'; environment: DeployEnvironment }
  | { state: 'off' }
  | { state: 'no_environment' }
  | { state: 'environment_missing' }
  | { state: 'no_command'; environment: DeployEnvironment }
  | { state: 'not_linked' }
  | { state: 'branch_mismatch'; environment: DeployEnvironment; baseBranch: string };

export function autoDeployReadiness(project: {
  autoDeploy?: AutoDeployConfig | null;
  deployConfig?: { environments: DeployEnvironment[] } | null;
  github?: unknown;
  baseBranch?: string | null;
}): AutoDeployReadiness {
  const cfg = project.autoDeploy;
  if (!cfg?.enabled) return { state: 'off' };
  if (!cfg.environmentId) return { state: 'no_environment' };
  const environment = project.deployConfig?.environments.find((e) => e.id === cfg.environmentId);
  if (!environment) return { state: 'environment_missing' };
  if (!environment.command.trim()) return { state: 'no_command', environment };
  if (!project.github || !project.baseBranch) return { state: 'not_linked' };
  if (deployEnvironmentBranch(environment, project) !== project.baseBranch) {
    return { state: 'branch_mismatch', environment, baseBranch: project.baseBranch };
  }
  return { state: 'ready', environment };
}

/** What a deploy record carries when it was started by this feature rather than a person. */
export interface AutomaticDeployInfo {
  /** How many landings it bundled. */
  landings: number;
  /** The merged branches it bundled (see {@link ScheduledDeploy.branches}). */
  branches: string[];
  firstLandedAt: number;
  /** It redeploys after a test fix merged (see {@link ScheduledDeploy.testFix}). */
  testFix?: boolean;
}
