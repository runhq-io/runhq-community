/**
 * Runs ONE inline deploy audit: the workspace's coder CLI, in a visible
 * terminal session, reading the checkout that is about to ship and reviewing
 * the commits it ships, answering with findings shaped to
 * {@link DEPLOY_AUDIT_RESULT_SCHEMA}.
 *
 * ── Inline vs. a job ─────────────────────────────────────────────────────────
 *
 * {@link DeployAuditRunner.plan} decides what a run reviews and how. A
 * deploy's changes (a diff) are reviewed here, inline: minutes of reading,
 * bounded, read-only, offline. The whole project — a `project` audit, or a
 * `changes` audit with nothing to diff against — is NOT: a read-only pass with
 * no sub-agents and a deploy's patience skims a project and calls it clean
 * (observed: a 77-second "whole project" security audit of a large
 * legacy app that said itself most of it was unread, recorded as Passed).
 * Neither are changes whose diff does not fit the prompt: that is past one
 * quick pass by construction (observed: 376 changed files, 3m47s,
 * "Incomplete" — and an incomplete audit never moves its review base, so every
 * later deploy re-reviewed the same, growing diff and stopped the same way).
 * Those run as a job of their own (DeployAuditJobs).
 *
 * ── Why the auditor reads the working tree ──────────────────────────────────
 *
 * The PR audit deliberately does NOT (see CliAuditEngine's header): a pull
 * request is a commit on GitHub and the folder on disk is routinely on another
 * branch. A deploy is the opposite case — the deploy command runs against this
 * very folder, as it is, so the folder IS what ships. Reading it is the correct
 * review, and lets an audit follow a skill that needs to trace code across
 * files rather than squint at a diff.
 *
 * Read-only either way: claude gets only Read/Grep/Glob/LS (none of the
 * account's MCP servers, settings or hooks); codex runs in its read-only
 * sandbox. The test phase before it already runs the project's own code in
 * this folder, so an auditor that can only read is strictly less reach.
 *
 * The verdict is not the model's: findings come back with severities and the
 * auditor says how much it covered; the audit's `blockAt` and that coverage
 * decide (deployAuditAnswerOutcome) — deterministic, and the same rule every
 * surface shows.
 */
import {
  DEPLOY_AUDIT_RESULT_SCHEMA,
  sanitizeDeployAuditResult,
  type DeployAudit,
  type DeployAuditAnswer,
  type DeployProjectAuditReview,
} from '@runhq/server-protocol';
import { HeadlessCoderSignInError, type CoderKind } from '../headlessCoder.js';
import { runCoderInTerminal, type TerminalCoderHost, type TerminalCoderRun } from '../terminalCoderRun.js';
import { runGit } from '../git/gitExec.js';
import { buildDeployAuditPrompt, type DeployAuditChanges, type DeployAuditReviewBase } from './deployAuditPrompt.js';
import type { DeployAuditJobReview } from './deployAuditJobBrief.js';
import { DeployAuditSkillError, type DeployAuditSkillStore, type ResolvedDeployAuditSkill } from './DeployAuditSkillStore.js';

/** Default bound on one audit. A skill-guided review reads a lot; a stuck one must not hold the deploy forever. */
export const DEFAULT_DEPLOY_AUDIT_TIMEOUT_MS = 30 * 60_000;
/** The most diff the prompt carries; past it the auditor reads the changed files itself. */
const MAX_DIFF_CHARS = 120_000;
const MAX_FILES_LISTED = 500;

/** The refusal when no coder CLI is signed in: what the run's view offers to sign in. */
export function noCoderError(preferred: CoderKind): DeployAuditRunError {
  return new DeployAuditRunError(
    'No coder is signed in on this workspace (Claude Code or Codex), so the audit could not run',
    { signInNeeded: preferred },
  );
}

/** Raised when an audit could not run or did not answer — the run records it as `error`. */
export class DeployAuditRunError extends Error {
  override name = 'DeployAuditRunError';
  /** The coder it needed a working sign-in for, when that is why it could not run. */
  readonly signInNeeded: CoderKind | null;

  constructor(message: string, opts: { signInNeeded?: CoderKind | null } = {}) {
    super(message);
    this.signInNeeded = opts.signInNeeded ?? null;
  }
}

/** What a run is asked to review, before it is planned. */
export interface DeployAuditPlanRequest {
  audit: Pick<DeployAudit, 'scope'>;
  folder: string;
  /** HEAD of the branch being deployed. */
  commitSha: string | null;
  /** What a `changes` audit reviews from; null when there is nothing earlier to compare with. */
  reviewFrom: DeployAuditReviewBase | null;
  /** A `project` audit's review on this deploy (deployProjectAuditReview); absent = the whole project. */
  projectReview?: DeployProjectAuditReview;
}

/**
 * How a run reviews: the commits the deploy ships, inline — or a job, for the
 * whole project (with why, when a `changes` audit had to widen to it) or for
 * changes too many for one inline pass.
 */
export type DeployAuditPlan =
  | { review: 'inline'; changes: DeployAuditChanges }
  | { review: 'job'; job: DeployAuditJobReview };

/** Why an inline pass came back without covering the changes — what the job that takes them over is told. */
export function inlineIncompleteWhy(notReviewed: string | null): string {
  return 'A quick read-only, offline pass over them did not cover everything' + (notReviewed ? ` (it did not review: ${notReviewed})` : '') + '; you have the time, sub-agents and tools it lacked.';
}

export interface DeployAuditRunRequest {
  audit: DeployAudit;
  folder: string;
  environmentName: string;
  branch: string;
  /** HEAD of the branch being deployed. */
  commitSha: string | null;
  /** The commits under review ({@link DeployAuditRunner.plan}). */
  changes: DeployAuditChanges;
  /** Terminal channel the session is filed under — the deploy's. */
  agentId: string;
  /** Called as soon as the auditor's terminal exists, before it finishes. */
  onSession: (terminalId: string) => void;
}

export interface DeployAuditRunnerDeps {
  terminal: TerminalCoderHost;
  skills: Pick<DeployAuditSkillStore, 'resolve'>;
  /** Which coder CLI audits, or null when none is signed in. */
  resolveCoder: () => CoderKind | null;
  /** The coder to sign in when none is: the one the workspace's jobs run on. */
  preferredCoder: () => CoderKind;
  timeoutMs?: number;
  /** Seams for tests. */
  runInTerminal?: (run: TerminalCoderRun, host: TerminalCoderHost) => Promise<Record<string, unknown>>;
  git?: (cwd: string, args: string[]) => Promise<string>;
}

export class DeployAuditRunner {
  private readonly runInTerminal: NonNullable<DeployAuditRunnerDeps['runInTerminal']>;
  private readonly git: NonNullable<DeployAuditRunnerDeps['git']>;

  constructor(private readonly deps: DeployAuditRunnerDeps) {
    this.runInTerminal = deps.runInTerminal ?? runCoderInTerminal;
    this.git = deps.git ?? ((cwd, args) => runGit(cwd, args, { timeoutMs: 60_000 }));
  }

  /**
   * What a run of `req.audit` reviews. A `project` audit: the whole project. A
   * `changes` audit: the commits since its base — or the whole project when it
   * has none to diff against (never passed, no earlier deploy) or the diff
   * cannot be read, because then there is nothing narrower that would be honest.
   */
  async plan(req: DeployAuditPlanRequest): Promise<DeployAuditPlan> {
    const project = (widenedReason: string | null): DeployAuditPlan => ({ review: 'job', job: { kind: 'project', widenedReason } });
    if (req.audit.scope === 'project') return this.planProject(req, project);
    const from = req.reviewFrom;
    if (!from || !req.commitSha) {
      return project('it has not passed before and there is no earlier successful deploy of this environment to compare with');
    }
    if (from.sha === req.commitSha) {
      return { review: 'inline', changes: { fromSha: from.sha, toSha: req.commitSha, since: from.since, files: [], fileCount: 0, diff: '', truncated: false } };
    }
    const changes = await this.changes(req.folder, from, req.commitSha).catch(() => null);
    if (!changes) return project(`the commits since ${from.sha.slice(0, 12)} could not be read`);
    if (!changes.truncated) return { review: 'inline', changes };
    return {
      review: 'job',
      job: {
        kind: 'changes', fromSha: changes.fromSha, toSha: changes.toSha, since: changes.since, fileCount: changes.fileCount,
        why: 'They are more than one quick read-only pass can review, so they are reviewed by a job.',
      },
    };
  }

  /**
   * A `project` audit between two whole-project reviews: a job on what changed
   * since its latest review, re-checking the findings that review left open
   * (deployProjectAuditReview). Always a job, however small the change: the
   * re-check needs the job's tools, and the skill's review of a change. The
   * whole project when the commits since cannot be read.
   */
  private async planProject(
    req: DeployAuditPlanRequest,
    project: (widenedReason: string | null) => DeployAuditPlan,
  ): Promise<DeployAuditPlan> {
    const review = req.projectReview;
    if (!review || review.kind === 'full' || !req.commitSha) return project(null);
    const from: DeployAuditReviewBase = { sha: review.fromSha, since: 'review' };
    const fileCount = review.fromSha === req.commitSha
      ? 0
      : (await this.changes(req.folder, from, req.commitSha).catch(() => null))?.fileCount ?? null;
    if (fileCount === null) return project(null);
    const due = new Date(review.fullReviewDueAt).toISOString().slice(0, 16).replace('T', ' ');
    return {
      review: 'job',
      job: {
        kind: 'changes', fromSha: review.fromSha, toSha: req.commitSha, since: 'review', fileCount,
        why: `This audit reviewed the whole project at ${new Date(review.fullReviewAt).toISOString().slice(0, 16).replace('T', ' ')} UTC ` +
          `and reviews all of it again from ${due} UTC; until then each deploy reviews what changed.`,
        recheck: { findings: review.recheck, fullReviewAt: review.fullReviewAt, fullReviewDueAt: review.fullReviewDueAt },
      },
    };
  }

  async run(req: DeployAuditRunRequest): Promise<DeployAuditAnswer> {
    const kind = this.deps.resolveCoder();
    if (!kind) throw noCoderError(this.deps.preferredCoder());

    let skill: ResolvedDeployAuditSkill | null = null;
    if (req.audit.skillUrl) {
      try {
        skill = await this.deps.skills.resolve(req.audit.skillUrl, req.audit.skillName);
      } catch (err) {
        throw new DeployAuditRunError(err instanceof DeployAuditSkillError ? err.message : `Could not load the skill: ${String(err)}`);
      }
    }

    const prompt = buildDeployAuditPrompt({
      audit: req.audit,
      folder: req.folder,
      environmentName: req.environmentName,
      branch: req.branch,
      commitSha: req.commitSha,
      changes: req.changes,
      skill,
    });

    let raw: Record<string, unknown>;
    try {
      raw = await this.runInTerminal({
        kind,
        prompt,
        schema: DEPLOY_AUDIT_RESULT_SCHEMA,
        cwd: req.folder,
        tools: 'readonly',
        ...(skill ? { addDirs: [skill.dir] } : {}),
        agentId: req.agentId,
        label: `Audit: ${req.audit.name} · ${req.environmentName}`,
        source: 'deploy-audit',
        callSource: 'deploy_audit',
        timeoutMs: this.deps.timeoutMs ?? DEFAULT_DEPLOY_AUDIT_TIMEOUT_MS,
        onSession: req.onSession,
      }, this.deps.terminal);
    } catch (err) {
      throw new DeployAuditRunError(
        err instanceof Error ? err.message : String(err),
        { signInNeeded: err instanceof HeadlessCoderSignInError ? err.coder : null },
      );
    }
    const answer = sanitizeDeployAuditResult(raw);
    if (!answer) throw new DeployAuditRunError('The auditor answered without a summary or findings');
    return answer;
  }

  /**
   * What `toSha` changes since `from`: the changed files and the diff, bounded.
   * Three-dot (since their merge base): `from` may be a commit another
   * environment shipped, ahead of or diverged from this one — what it already
   * reviewed is not reported again, and nothing reads as reverted.
   */
  private async changes(folder: string, from: DeployAuditReviewBase, toSha: string): Promise<DeployAuditChanges> {
    const fromSha = from.sha;
    const range = `${fromSha}...${toSha}`;
    const numstat = await this.git(folder, ['diff', '--numstat', '--no-renames', range]);
    const rows = numstat.split('\n').filter(Boolean);
    const files = rows
      .slice(0, MAX_FILES_LISTED)
      .map((line) => {
        const [added, deleted, ...rest] = line.split('\t');
        const binary = added === '-';
        return { path: rest.join('\t'), added: binary ? null : Number(added), deleted: binary ? null : Number(deleted) };
      });
    const diff = await this.git(folder, ['diff', '--no-color', '--no-ext-diff', range]);
    const truncated = diff.length > MAX_DIFF_CHARS || rows.length > files.length;
    return { fromSha, toSha, since: from.since, files, fileCount: rows.length, diff: truncated ? diff.slice(0, MAX_DIFF_CHARS) : diff, truncated };
  }
}
