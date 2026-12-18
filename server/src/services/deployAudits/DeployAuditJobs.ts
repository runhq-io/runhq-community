/**
 * Deploy audits run as jobs: whole-project reviews, and a deploy's changes
 * when one quick inline pass cannot cover them.
 *
 * An inline audit (DeployAuditRunner) is a read-only coder pass with no
 * sub-agents, bounded by what a deploy will wait for. That is right for a
 * deploy's changes and wrong for a whole project: such a pass skims and calls
 * it clean. A whole-project review is real work, so it is a job — visible in
 * Jobs, a full coder that delegates to sub-agents as a complete-audit skill
 * directs, as long as it takes — and RunHQ takes its answer from
 * `runhq audit report` (routes/jobAudit.ts → DeployService.receiveAuditJobReport).
 *
 * Here: everything between "this audit runs as a job" and a started job —
 * resolving the coder and the skill, the snapshot the job reviews (what the
 * deploy ships: the checkout's working tree, WorktreeManager.createSnapshot),
 * the skill copied into it with a git-ignored output directory beside it (an
 * isolated job reads its own tree, never the workspace's data dir), the brief,
 * and the job. And the two ways a job is let go: stopped (the deploy was
 * stopped) and finished (its report is in).
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { DeployAudit } from '@runhq/server-protocol';
import type { CoderKind } from '../headlessCoder.js';
import { DeployAuditRunError, noCoderError } from './DeployAuditRunner.js';
import { DeployAuditSkillError, type DeployAuditSkillStore } from './DeployAuditSkillStore.js';
import { DEPLOY_AUDIT_JOB_DIR, buildDeployAuditJobBrief, type DeployAuditJobReview } from './deployAuditJobBrief.js';

export interface DeployAuditJobStartRequest {
  audit: DeployAudit;
  projectId: string;
  projectName: string;
  /** The deploy's checkout — what the snapshot is taken of. */
  folder: string;
  environmentName: string;
  branch: string;
  commitSha: string | null;
  /** What the job reviews: the whole project, or the deploy's changes. */
  review: DeployAuditJobReview;
  /** Whether the deploy waits for the report (a gating audit). */
  deployWaits: boolean;
}

export interface StartedDeployAuditJob {
  jobId: string;
  worktreePath: string;
}

export interface DeployAuditJobsDeps {
  skills: Pick<DeployAuditSkillStore, 'resolve'>;
  /** Which coder runs the job, or null when none is signed in. */
  resolveCoder: () => CoderKind | null;
  /** The coder to sign in when none is. */
  preferredCoder: () => CoderKind;
  /** The snapshot of what ships (WorktreeManager.createSnapshot) and its removal. */
  worktrees: {
    createSnapshot(key: string, repoPath: string): Promise<{ branch: string; worktreePath: string; dirty: boolean }>;
    deleteAt(worktreePath: string, branch: string | null, repoPath: string): Promise<void>;
  };
  /** Start the job (startCoderJob, as a system job of the Deploy tool) in the snapshot. */
  startJob(args: {
    projectId: string;
    coder: CoderKind;
    /** The job's name (Job.name); its brief is the prompt, which a task-less job also records as its objective. */
    name: string;
    prompt: string;
    worktree: { branch: string; worktreePath: string };
  }): Promise<{ jobId: string }>;
  /** End the job's session (JobLifecycleService.close). */
  closeJob(jobId: string): Promise<void>;
  /** Mark the job's round done, with a one-line summary (what `runhq ready-for-review` does to a job). */
  completeJob(jobId: string, summary: string): void;
}

/**
 * Copy a resolved skill to `dir` — inside the job's own tree, which an isolated
 * job can read (the workspace's skill cache under the data dir it cannot).
 * Symlinks and `.git` are left out: a skill is text, and a link could point anywhere.
 */
function copySkill(
  skill: { name: string; description: string | null; staleReason: string | null; dir: string; skillFile: string },
  dir: string,
): NonNullable<Parameters<typeof buildDeployAuditJobBrief>[0]['skill']> {
  fs.cpSync(skill.dir, dir, { recursive: true, filter: (src) => !fs.lstatSync(src).isSymbolicLink() && path.basename(src) !== '.git' });
  return {
    name: skill.name,
    description: skill.description,
    staleReason: skill.staleReason,
    dir,
    skillFile: path.join(dir, path.relative(skill.dir, skill.skillFile)),
  };
}

/** The job's name — what the Jobs list shows for it. */
export function deployAuditJobName(audit: Pick<DeployAudit, 'name'>, environmentName: string): string {
  return `${audit.name} audit · ${environmentName}`;
}

export class DeployAuditJobs {
  constructor(private readonly deps: DeployAuditJobsDeps) {}

  /**
   * Set the audit up and start its job. Throws DeployAuditRunError when it
   * cannot (no coder signed in, the skill or the snapshot failed): the run
   * records that as the audit's `error`, exactly as an inline audit's.
   */
  async start(req: DeployAuditJobStartRequest): Promise<StartedDeployAuditJob> {
    const coder = this.deps.resolveCoder();
    if (!coder) throw noCoderError(this.deps.preferredCoder());

    // The skill first: a skill that cannot be fetched fails the audit before
    // anything is created.
    let skill: Awaited<ReturnType<DeployAuditJobsDeps['skills']['resolve']>> | null = null;
    if (req.audit.skillUrl) {
      try {
        skill = await this.deps.skills.resolve(req.audit.skillUrl, req.audit.skillName);
      } catch (err) {
        throw new DeployAuditRunError(err instanceof DeployAuditSkillError ? err.message : `Could not load the skill: ${String(err)}`);
      }
    }

    const key = `audit-${randomBytes(4).toString('hex')}`;
    let snapshot: { branch: string; worktreePath: string; dirty: boolean };
    try {
      snapshot = await this.deps.worktrees.createSnapshot(key, req.folder);
    } catch (err) {
      throw new DeployAuditRunError(`Could not take a snapshot of ${req.folder} to audit: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      const base = path.join(snapshot.worktreePath, DEPLOY_AUDIT_JOB_DIR);
      const outputDir = path.join(base, 'output');
      fs.mkdirSync(outputDir, { recursive: true });
      // Ignores the directory and everything in it, itself included — so the
      // job's report and skill copy are never part of the tree it reviews, and
      // no `git add -A` of the snapshot can pick them up.
      fs.writeFileSync(path.join(base, '.gitignore'), '*\n');
      const skillCopy = skill ? copySkill(skill, path.join(base, 'skill')) : null;
      const prompt = buildDeployAuditJobBrief({
        audit: req.audit,
        projectName: req.projectName,
        environmentName: req.environmentName,
        branch: req.branch,
        commitSha: req.commitSha,
        worktreePath: snapshot.worktreePath,
        dirty: snapshot.dirty,
        review: req.review,
        skill: skillCopy,
        outputDir,
        answerFile: path.join(outputDir, 'answer.json'),
        deployWaits: req.deployWaits,
      });
      const { jobId } = await this.deps.startJob({
        projectId: req.projectId,
        coder,
        name: deployAuditJobName(req.audit, req.environmentName),
        prompt,
        worktree: { branch: snapshot.branch, worktreePath: snapshot.worktreePath },
      });
      return { jobId, worktreePath: snapshot.worktreePath };
    } catch (err) {
      // No job to own the snapshot: remove it rather than leave a tree behind.
      await this.deps.worktrees.deleteAt(snapshot.worktreePath, snapshot.branch, req.folder).catch(() => undefined);
      if (err instanceof DeployAuditRunError) throw err;
      throw new DeployAuditRunError(`Could not start the audit job: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** The deploy was stopped: end the job's session. Never throws. */
  async stop(jobId: string): Promise<void> {
    try {
      await this.deps.closeJob(jobId);
    } catch (err) {
      console.warn(`[DeployAuditJobs] could not end audit job ${jobId}:`, err);
    }
  }

  /** The job's report is in: its round is done. Never throws. */
  finish(jobId: string, summary: string): void {
    try {
      this.deps.completeJob(jobId, summary);
    } catch (err) {
      console.warn(`[DeployAuditJobs] could not mark audit job ${jobId} done:`, err);
    }
  }
}
