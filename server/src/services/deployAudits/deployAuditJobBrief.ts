/**
 * What a deploy audit's JOB is told — a review RunHQ runs as a job of its own
 * (DeployAuditJobs) rather than inline: the whole project, or a deploy's
 * changes when one quick inline pass cannot cover them. Pure: everything it says
 * comes from the arguments, so a test pins exactly what the coder is told.
 *
 * The job is a full coder (sub-agents, commands) on a snapshot of what ships,
 * so a skill written for a complete audit (cloudflare/security-audit-skill's six
 * phases with hunters and verifiers) runs as written, not as the read-only
 * "guidance" fallback an inline pass forces it into. It answers through
 * `runhq audit report`, which RunHQ checks against DEPLOY_AUDIT_RESULT_SCHEMA.
 */
import type { DeployAudit, DeployAuditFinding } from '@runhq/server-protocol';
import { deployAuditAnswerContract, reviewBaseSince, type DeployAuditReviewBase } from './deployAuditPrompt.js';

/**
 * What an audit job reviews. `project`: the whole project. `changes`: the
 * commits a deploy ships — when they are more than one quick read-only inline
 * pass can review, or an inline pass came back without covering them all, or
 * (a whole-project audit between two whole-project reviews) what changed since
 * its latest review, with the blocking findings that review left open.
 */
export type DeployAuditJobReview =
  | {
      kind: 'project';
      /** Why a `changes` audit widened to the whole project; null for a `project` audit. */
      widenedReason: string | null;
    }
  | {
      kind: 'changes';
      fromSha: string;
      toSha: string;
      since: DeployAuditReviewBase['since'];
      /** How many files the commits change. */
      fileCount: number;
      /** Why these changes are reviewed by a job rather than inline — said to the coder. */
      why: string;
      /**
       * A whole-project audit's open blocking findings, from its latest review:
       * each is checked against the code again and reported again while it holds.
       */
      recheck?: { findings: DeployAuditFinding[]; fullReviewAt: number; fullReviewDueAt: number } | null;
    };

/** Where the job's skill copy and report live, inside its snapshot (git-ignored by a `.gitignore` of `*`). */
export const DEPLOY_AUDIT_JOB_DIR = '.runhq-audit';

export interface DeployAuditJobBriefInput {
  audit: Pick<DeployAudit, 'name' | 'instructions' | 'blockAt'>;
  projectName: string;
  environmentName: string;
  branch: string;
  /** HEAD of the branch being deployed. */
  commitSha: string | null;
  /** The snapshot worktree the job runs in. */
  worktreePath: string;
  /** The snapshot holds uncommitted or untracked files of the deploy's checkout. */
  dirty: boolean;
  review: DeployAuditJobReview;
  /** The skill, copied into the snapshot; null when the audit follows none. */
  skill: { name: string; skillFile: string; dir: string; description: string | null; staleReason: string | null } | null;
  /** Writable, git-ignored, outside what is reviewed: the skill's output directory. */
  outputDir: string;
  /** Where the answer JSON is written before `runhq audit report`. */
  answerFile: string;
  /** The deploy waits for this report (a gating audit) — or goes on without it (report only). */
  deployWaits: boolean;
}

export function buildDeployAuditJobBrief(input: DeployAuditJobBriefInput): string {
  const { audit, skill } = input;
  const sections: string[] = [];

  sections.push(
    `You are running the "${audit.name}" deploy audit of ${input.projectName}, for a deploy to ${input.environmentName}` +
      ` (branch ${input.branch || 'unknown'}${input.commitSha ? `, commit ${input.commitSha.slice(0, 12)}` : ''}).\n` +
      scopeLine(input) +
      `Your working directory, ${input.worktreePath}, is a snapshot of exactly what this deploy ships` +
      (input.dirty ? ' — its commit plus the uncommitted and untracked files of the checkout it deploys from' : '') +
      ', on a local branch of its own. ' +
      (input.deployWaits
        ? 'The deploy is waiting for your report: findings at or above its block level stop it.'
        : 'This audit is report only: the deploy does not wait for it, and your report is recorded with it when you send it.'),
  );

  sections.push(`## What to audit\n\n${audit.instructions.trim() || `A ${audit.name} review of the code.`}`);

  if (skill) {
    sections.push(
      `## Skill\n\nFollow the "${skill.name}" skill${skill.description ? ` (${skill.description})` : ''}. It is copied to ${skill.dir}; read ` +
        `${skill.skillFile} first, then its companion files as it directs.\n` +
        (input.review.kind === 'project'
          ? 'This is an explicit request for a complete codebase audit: run the skill\'s full workflow, every phase, delegating to sub-agents as ' +
            'it directs, with its default profile. '
          // A review of changes is not a codebase audit: a skill's full workflow re-reviews the whole project.
          : 'This is the review of one change (the commits above), not a complete codebase audit: follow what the skill says for reviewing ' +
            'a change, delegating to sub-agents as that directs, with its default profile. ') +
        'Nobody is watching to answer questions — where the skill would ask, take the choice its ' +
        'defaults make and say so in your summary.\n' +
        `Its output directory is ${input.outputDir} (already created, git-ignored, and not part of what you review). Its execution-safety ` +
        'rules stand: run the project\'s code only where every sandbox control it lists is in place, otherwise record the check as ' +
        'needing validation.' +
        (skill.staleReason ? `\nNote: the workspace ${skill.staleReason}; the copy you have is older.` : ''),
    );
  }

  const recheck = input.review.kind === 'changes' ? input.review.recheck : null;
  if (recheck?.findings.length) {
    sections.push(
      `## Open findings to check again\n\nThis audit's latest review left these ${recheck.findings.length} finding` +
        `${recheck.findings.length === 1 ? '' : 's'} at or above its block level open. Check each one against the code in this snapshot. ` +
        'Report it again (same title, file and severity, unless the evidence now says otherwise) while the problem is still there; ' +
        'leave it out once the code no longer has it, and name the ones you left out, and why, in your summary.\n\n' +
        recheck.findings.map(recheckLine).join('\n'),
    );
  }

  sections.push(
    '## Rules\n\n' +
      '- Do not change, commit or push the project\'s code. Nothing in this snapshot ships; your findings and their fixes are reported, ' +
      'and a fix is a separate job.\n' +
      '- Do not deploy, and do not probe live or shared services — review the source.\n' +
      `- Write only inside ${input.outputDir}.`,
  );

  sections.push(
    '## Report\n\n' +
      `When the review is done, write your answer as JSON to ${input.answerFile} — ` +
      `${deployAuditAnswerContract(
        input.review.kind === 'project'
          ? 'the whole project'
          : `every changed file and what the changes make reachable${recheck?.findings.length ? ', and every open finding listed above' : ''}`,
      )}\n` +
      'Report confirmed problems as findings. Hypotheses you could not settle from the source are not findings: name them in the summary.\n\n' +
      `Then send it: \`runhq audit report ${input.answerFile}\`. That command is how RunHQ receives the audit — it checks the JSON and ` +
      'says what to correct when it refuses it; correct it and send it again. Once it succeeds the job is done: `runhq ready-for-review` ' +
      'is refused for this job until the report is in, and is not needed after it. `runhq audit help` prints the exact shape.',
  );

  return sections.join('\n\n');
}

/** The brief's "what to review" sentence. */
function scopeLine(input: DeployAuditJobBriefInput): string {
  const { review } = input;
  if (review.kind === 'project') {
    return `Review the WHOLE project${review.widenedReason ? ` (this audit normally reviews only a deploy's changes, but ${review.widenedReason})` : ''}. `;
  }
  const from = review.fromSha.slice(0, 12);
  if (review.fromSha === review.toSha) {
    return (
      `This deploy ships commit ${from}, the same commit as when ${reviewBaseSince(review.since, input.environmentName)}: no commits to review` +
      `${input.dirty ? '; `git status` lists the uncommitted and untracked files that ship with it — review those' : ''}. ${review.why} `
    );
  }
  return (
    `Review the changes this deploy ships: the commits ${from}...${review.toSha.slice(0, 12)} since ` +
    reviewBaseSince(review.since, input.environmentName) +
    `, ${review.fileCount} changed file${review.fileCount === 1 ? '' : 's'} (\`git diff --stat ${from}...HEAD\` lists them` +
    (input.dirty ? '; `git status` lists the untracked files that ship too' : '') +
    `). ${review.why} ` +
    'Read the surrounding code as you need to, and report problems in the changes or made reachable by them; leave pre-existing problems elsewhere out. '
  );
}

/** One open finding, as the job re-checks it. */
function recheckLine(f: DeployAuditFinding): string {
  const where = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '';
  return `- [${f.severity}] ${f.title}${where}\n  ${f.detail.replace(/\n/g, '\n  ')}`;
}
