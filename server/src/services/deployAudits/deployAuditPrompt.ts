/**
 * The prompt an inline deploy audit runs on — a review of the commits a
 * deploy ships. Pure: everything it says comes from the arguments, so a test
 * pins exactly what the auditor is told.
 *
 * Whole-project reviews are not inline: they run as a job of their own (see
 * deployAuditJobBrief.ts), because a read-only pass bounded to a deploy's
 * patience cannot review a whole project — it skims it. Neither do changes
 * too many for this prompt to carry (DeployAuditRunner.plan), nor ones an
 * inline pass came back from without covering (DeployService hands those on).
 */
import type { DeployAudit } from '@runhq/server-protocol';
import type { ResolvedDeployAuditSkill } from './DeployAuditSkillStore.js';

/**
 * Where a review of changes starts: for a `changes` audit, the commit it last
 * passed on (`audit` — deploys it skipped while cooling down or unticked are
 * reviewed now), else the environment's last successful deploy (`deploy`); for
 * a whole-project audit between two whole-project reviews, the commit its
 * latest review covered (`review`, see deployProjectAuditReview).
 */
export interface DeployAuditReviewBase {
  sha: string;
  since: 'audit' | 'deploy' | 'review';
}

/** "since …": what a review of changes starts from, in words. */
export function reviewBaseSince(since: DeployAuditReviewBase['since'], environmentName: string): string {
  switch (since) {
    case 'audit': return 'this audit last passed';
    case 'review': return 'this audit last reviewed the code';
    case 'deploy': return `the last successful deploy to ${environmentName}`;
  }
}

/** What the deploy ships, for a `changes`-scoped audit. */
export interface DeployAuditChanges {
  fromSha: string;
  toSha: string;
  since: DeployAuditReviewBase['since'];
  /** `git diff --numstat` rows — the first of them, when there are very many (see {@link fileCount}). */
  files: Array<{ path: string; added: number | null; deleted: number | null }>;
  /** How many files the commits change, all of them. */
  fileCount: number;
  /** The unified diff, cut at {@link truncated}. */
  diff: string;
  truncated: boolean;
}

export interface DeployAuditPromptInput {
  audit: Pick<DeployAudit, 'name' | 'instructions'>;
  folder: string;
  environmentName: string;
  branch: string;
  commitSha: string | null;
  changes: DeployAuditChanges;
  skill: ResolvedDeployAuditSkill | null;
}

export const DEPLOY_AUDIT_SEVERITY_GUIDE = [
  '- critical — exploitable or broken now, with severe impact (data loss, account takeover, outage). Must not ship.',
  '- high — a real problem with significant impact that should block this deploy.',
  '- medium — a real problem worth fixing soon, not severe enough to block.',
  '- low — minor issue or hardening.',
  '- info — an observation, no action needed.',
].join('\n');

/**
 * The answer's shape in words — shared by the inline prompt and the job brief,
 * so both auditors are held to the same contract (DEPLOY_AUDIT_RESULT_SCHEMA).
 */
export function deployAuditAnswerContract(scopeWord: string): string {
  return (
    'a `summary` (one short paragraph: what you reviewed and the verdict); ' +
    '`findings` — one per distinct problem you verified in the source, with the repo-relative `file` and `line` when it is in one place, ' +
    'what is wrong and the evidence in `detail`, and the smallest effective `fix` (no problems → an empty array); and `coverage` — ' +
    `\`complete: true\` only when you reviewed ${scopeWord}, else \`complete: false\` with \`notReviewed\` naming what you did not review and why. ` +
    'Be exact about coverage: RunHQ reads "no findings" as a pass only when coverage is complete, so a partial review must say it is partial. ' +
    'Severity:\n' + DEPLOY_AUDIT_SEVERITY_GUIDE
  );
}

export function buildDeployAuditPrompt(input: DeployAuditPromptInput): string {
  const { audit, changes, skill } = input;
  const sections: string[] = [];

  sections.push(
    `You are running the "${audit.name}" audit on code that is about to be deployed to ${input.environmentName}` +
      ` (branch ${input.branch || 'unknown'}${input.commitSha ? `, commit ${input.commitSha.slice(0, 12)}` : ''}).\n` +
      `The repository is at ${input.folder} — your working directory. You can read files; you cannot change files, run commands, or reach the network. ` +
      'Your answer decides whether this deploy goes ahead, so report only what you have verified in the source.',
  );

  sections.push(`## What to audit\n\n${audit.instructions.trim() || `A ${audit.name} review of the code.`}`);

  const fileList = changes.files
    .map((f) => `- ${f.path}${f.added === null ? ' (binary)' : ` (+${f.added} -${f.deleted ?? 0})`}`)
    .join('\n');
  sections.push(
    `## Scope\n\nThis deploy ships the commits ${changes.fromSha.slice(0, 12)}...${changes.toSha.slice(0, 12)} since ` +
      `${reviewBaseSince(changes.since, input.environmentName)}. ` +
      'Audit these changes — read the surrounding code as you need to, and report problems in the changes or made reachable by them; ' +
      'leave pre-existing problems elsewhere out.\n\n' +
      `Changed files (${changes.fileCount}${changes.fileCount > changes.files.length ? `, the first ${changes.files.length} listed` : ''}):\n${fileList || '(none)'}\n\n` +
      '```diff\n' + changes.diff + (changes.truncated ? '\n… (diff cut here — read the changed files for the rest)' : '') + '\n```',
  );

  if (skill) {
    sections.push(
      `## Skill\n\nFollow the "${skill.name}" skill. Its instructions are in ${skill.skillFile} — read that file first, then the companion files ` +
        `in ${skill.dir} it points to, as they become relevant.` +
        (skill.description ? ` (${skill.description})` : '') +
        '\nThis is a focused review of a deploy\'s changes, not a full audit: use the skill as guidance for it only — do not create output ' +
        'directories or report files, and skip any step that needs running code, installing packages, or network access. ' +
        'The JSON answer below is the whole report.' +
        (skill.staleReason ? `\nNote: the workspace ${skill.staleReason}; the copy you have is older.` : ''),
    );
  }

  sections.push(`## Answer\n\nAnswer with JSON matching the schema: ${deployAuditAnswerContract('every changed file and what the changes make reachable')}`);

  return sections.join('\n\n');
}
