/**
 * Deploy audits — the step between a deploy's tests and its deploy command.
 *
 * A run goes   tests ──> audits ──> deploy.   Each audit is one agent run of
 * the workspace's coder (Claude Code or Codex) over the checkout that is about
 * to ship: read-only, guided by an instruction (generated from the audit's kind
 * and editable) and optionally by a published skill (a git repo holding a
 * `SKILL.md`, e.g. https://github.com/cloudflare/security-audit-skill). It
 * answers with structured findings; whether those findings block the deploy is
 * decided HERE, deterministically, from their severities against the audit's
 * `blockAt` — never by trusting a model's own "pass/fail".
 *
 * The audits are configured once per project (Settings › Deploy › Audits) and
 * scoped to environments; the Deploy tab's launcher lets each run pick which of
 * them to run.
 */
import { DEPLOY_FIX_VERIFY_NOTE } from './deployFixBrief.js';
import type { AutomationActor } from './autoFixTests.js';

/** What an audit looks for. Picks the generated instruction; `custom` starts blank. */
export type DeployAuditKind = 'security' | 'compliance' | 'refactoring' | 'performance' | 'custom';

export const DEPLOY_AUDIT_KINDS: readonly DeployAuditKind[] = ['security', 'compliance', 'performance', 'refactoring', 'custom'];

/** A finding's severity, most severe first. */
export type DeployAuditSeverity = 'critical' | 'high' | 'medium' | 'low' | 'info';

export const DEPLOY_AUDIT_SEVERITIES: readonly DeployAuditSeverity[] = ['critical', 'high', 'medium', 'low', 'info'];

/** What an audit reads: the commits this deploy ships since the last successful one, or the whole project. */
export type DeployAuditScope = 'changes' | 'project';

/** One configured audit. */
export interface DeployAudit {
  /** Stable id — tags the audit across config edits and in run history. */
  id: string;
  /** Display name, e.g. "Security". */
  name: string;
  kind: DeployAuditKind;
  /** What the auditor is asked to do. Generated from {@link kind} by {@link deployAuditPreset}; editable. */
  instructions: string;
  /**
   * A published skill the auditor follows: a git repo URL (https) holding one
   * or more `SKILL.md`. The workspace fetches it before each run. Absent = the
   * instructions alone.
   */
  skillUrl?: string;
  /** Which skill of {@link skillUrl} to follow when the repo holds several (its `name:`). Absent = the only/first one. */
  skillName?: string;
  scope: DeployAuditScope;
  /**
   * Findings at or above this severity block the deploy (the deploy command
   * never runs). Null = report only: the findings are shown, the deploy goes on.
   */
  blockAt: DeployAuditSeverity | null;
  /** Environments this audit runs for, by id. Absent/empty = every environment. */
  environmentIds?: string[];
  /** Ticked by default in the Deploy launcher, and run by automatic deploys. False = offered, unticked. */
  enabled: boolean;
  /**
   * Cooldown, in hours: once the audit passes, deploys leave it unticked until
   * this long after that pass (see {@link deployAuditCooldown}). It can still
   * be ticked by hand. Absent = it runs on every deploy.
   *
   * For a whole-project audit it is also how often the whole project is
   * reviewed, whatever the verdict: in between, a deploy reviews what changed
   * since the audit's latest review and re-checks the blocking findings that
   * review left open (see {@link deployProjectAuditReview}).
   */
  cooldownHours?: number;
  /**
   * Fix what it blocks: when its findings stop a deploy, the workspace starts a
   * job to fix them (see deployAuditFix.ts). Only a blocking audit acts on it.
   */
  fixFindings?: boolean;
  /**
   * Who switched {@link fixFindings} on — the fix tasks are filed as them. Set
   * by the workspace when the config is saved, never taken from the client.
   */
  fixArmedBy?: AutomationActor | null;
}

/** The generated starting point for an audit of `kind`. */
export interface DeployAuditPreset {
  name: string;
  instructions: string;
  skillUrl?: string;
  blockAt: DeployAuditSeverity | null;
}

const PRESETS: Record<DeployAuditKind, DeployAuditPreset> = {
  security: {
    name: 'Security',
    skillUrl: 'https://github.com/cloudflare/security-audit-skill',
    blockAt: 'high',
    instructions:
      'Audit this code for security vulnerabilities that violate a real trust boundary: authentication and authorization bypasses, ' +
      'injection (SQL, command, template, prompt), cross-site scripting, SSRF, path traversal, insecure deserialization, secrets committed ' +
      'to source, unsafe cryptography, missing tenant isolation, and vulnerable dependency use. Report only findings with a concrete ' +
      'affected principal or resource and a source trace; give each the smallest effective fix.',
  },
  compliance: {
    name: 'Compliance',
    blockAt: 'high',
    instructions:
      'Audit this code for compliance and privacy problems: personal data collected, logged, or sent to third parties without need or ' +
      'consent; data kept without a retention or deletion path; missing audit logging on sensitive actions; licences of added ' +
      'dependencies incompatible with this project; and accessibility regressions in user-facing UI. Cite the code and the obligation it breaks.',
  },
  performance: {
    name: 'Performance',
    blockAt: null,
    instructions:
      'Audit this code for performance problems that users or the infrastructure will feel: N+1 queries and unindexed lookups, work ' +
      'repeated inside loops or on every render, unbounded memory growth or result sets, blocking calls on hot or request paths, missing ' +
      'pagination, and needless network round trips. Estimate the impact of each and give the fix.',
  },
  refactoring: {
    name: 'Refactoring',
    blockAt: null,
    instructions:
      'Audit this code for maintainability problems worth fixing: duplicated logic that should share one implementation, functions doing ' +
      'too many things, leaky or wrong abstractions, dead code, misleading names, and missing tests around tricky logic. Only report what ' +
      'a strong reviewer would ask to change, with the concrete refactor.',
  },
  custom: {
    name: '',
    blockAt: null,
    instructions: '',
  },
};

export function deployAuditPreset(kind: DeployAuditKind): DeployAuditPreset {
  return PRESETS[kind] ?? PRESETS.custom;
}

/** Rank of a severity: 0 = critical … 4 = info. */
export function deployAuditSeverityRank(severity: DeployAuditSeverity): number {
  const rank = DEPLOY_AUDIT_SEVERITIES.indexOf(severity);
  return rank < 0 ? DEPLOY_AUDIT_SEVERITIES.length : rank;
}

/** The audits configured for an environment, in configured order. */
export function deployAuditsForEnvironment(
  audits: readonly DeployAudit[] | null | undefined,
  environmentId: string,
): DeployAudit[] {
  return (audits ?? []).filter((a) => !a.environmentIds?.length || a.environmentIds.includes(environmentId));
}

/** Longest cooldown kept: a year. */
export const MAX_DEPLOY_AUDIT_COOLDOWN_HOURS = 24 * 365;

/** A cooldown as stored: whole hours, 1 to a year. Anything else = none. */
export function normalizeDeployAuditCooldownHours(input: unknown): number | undefined {
  if (typeof input !== 'number' || !Number.isFinite(input)) return undefined;
  const hours = Math.round(input);
  return hours >= 1 ? Math.min(hours, MAX_DEPLOY_AUDIT_COOLDOWN_HOURS) : undefined;
}

/** What the audit rules read of a deploy record — structural, so this file needs no import of the record type. */
export interface DeployAuditHistoryRecord {
  commitSha?: string | null;
  audits?: readonly (Pick<DeployAuditRun, 'auditId' | 'outcome' | 'finishedAt'> & Partial<Pick<DeployAuditRun, 'scope' | 'coverage'>>)[];
}

/**
 * Does this `passed` run vouch for the code it read? One that states its
 * coverage does so only when complete. One from before coverage was recorded
 * vouches only as a review of changes: a whole-project audit then ran inline,
 * read-only and time-boxed — a skim that could say "passed" — and must neither cool the audit down nor serve as the base the next review
 * diffs from.
 */
function deployAuditPassVouches(run: Partial<Pick<DeployAuditRun, 'scope' | 'coverage'>>): boolean {
  return run.coverage ? run.coverage.complete === true : run.scope !== 'project';
}

/** An audit's most recent pass in a project's deploy history (any environment). */
export interface DeployAuditPass {
  finishedAt: number;
  /** The commit it reviewed and passed — what its next "changes" run reviews from. */
  commitSha: string | null;
}

/**
 * The last time `auditId` passed, across every environment: it reviewed the
 * code, so one pass covers that code wherever it ships. Only a pass counts — a
 * run that blocked or errored left the code unreviewed or failing, so the next
 * deploy audits again.
 */
export function lastDeployAuditPass(
  history: readonly DeployAuditHistoryRecord[] | null | undefined,
  auditId: string,
): DeployAuditPass | null {
  let last: DeployAuditPass | null = null;
  for (const record of history ?? []) {
    const run = record.audits?.find((a) => a.auditId === auditId);
    if (run?.outcome !== 'passed' || typeof run.finishedAt !== 'number' || !deployAuditPassVouches(run)) continue;
    if (!last || run.finishedAt > last.finishedAt) last = { finishedAt: run.finishedAt, commitSha: record.commitSha ?? null };
  }
  return last;
}

/** What a whole-project audit's run reviews: the project again, or what changed since it last reviewed it. */
export type DeployProjectAuditReview =
  | { kind: 'full' }
  | {
      kind: 'changes';
      /** The commit the latest review (whole-project, or a later review of changes) covered: what this run diffs from. */
      fromSha: string;
      /** When the last whole-project review finished, and when the next is due. */
      fullReviewAt: number;
      fullReviewDueAt: number;
      /** The blocking findings the latest review reported: this run checks each one against the code again. */
      recheck: DeployAuditFinding[];
    };

/** What {@link deployProjectAuditReview} reads of a deploy record. */
export interface DeployProjectAuditHistoryRecord {
  commitSha?: string | null;
  audits?: readonly (Pick<DeployAuditRun, 'auditId' | 'outcome' | 'finishedAt'> &
    Partial<Pick<DeployAuditRun, 'scope' | 'coverage' | 'jobId' | 'jobChanges' | 'findings'>>)[];
}

/** The verdicts a review leaves behind. `error`/`cancelled`/`skipped` reviewed nothing. */
const REVIEW_VERDICTS: ReadonlySet<DeployAuditOutcome> = new Set(['passed', 'blocked', 'incomplete']);

/**
 * How a whole-project audit reviews on this deploy.
 *
 * A whole-project review is hours of work for a large codebase (cloudflare's
 * security-audit-skill on a 2,200-file monorepo: 500–1,600 sub-agent runs,
 * 3.5–8 h). It reviewed that code; reviewing all of it again on the next
 * deploy — every merge with Deploy after merging on, every round of Deploy
 * until it works — re-reads the same files to find the same things. Measured:
 * 7 whole-project runs in 24 h on two workspaces, two of them
 * on a commit already reviewed, ~80% of their pool spend.
 *
 * So, with a cooldown set: the whole project is reviewed once per cooldown,
 * whatever the verdict. Until it is due again, a deploy reviews what changed
 * since the latest review of this audit (the whole-project one, or a later
 * review of changes that covered all of its changes), and checks the blocking
 * findings that review left open against the code again — so a finding nobody
 * fixed still blocks, and a fixed one stops blocking. No cooldown: every deploy
 * reviews the whole project, as configured.
 *
 * Any environment's run counts: one review covers that code wherever it ships.
 */
export function deployProjectAuditReview(
  audit: Pick<DeployAudit, 'id' | 'cooldownHours' | 'blockAt'>,
  history: readonly DeployProjectAuditHistoryRecord[] | null | undefined,
  commitSha: string | null,
  now: number,
): DeployProjectAuditReview {
  const hours = normalizeDeployAuditCooldownHours(audit.cooldownHours);
  if (!hours || !commitSha) return { kind: 'full' };

  type Review = { finishedAt: number; commitSha: string; full: boolean; findings: readonly DeployAuditFinding[] };
  const reviews: Review[] = [];
  for (const record of history ?? []) {
    const run = record.audits?.find((a) => a.auditId === audit.id);
    if (!run || run.scope !== 'project' || !isJobDeployAudit({ jobId: run.jobId ?? null })) continue;
    if (!REVIEW_VERDICTS.has(run.outcome) || typeof run.finishedAt !== 'number' || !record.commitSha) continue;
    const full = !run.jobChanges;
    // A review of changes that did not cover them all leaves them unreviewed: the next run diffs from further back.
    if (!full && run.coverage?.complete !== true) continue;
    reviews.push({ finishedAt: run.finishedAt, commitSha: record.commitSha, full, findings: run.findings ?? [] });
  }

  const lastFull = reviews.filter((r) => r.full).sort((a, b) => b.finishedAt - a.finishedAt)[0];
  if (!lastFull) return { kind: 'full' };
  const fullReviewDueAt = lastFull.finishedAt + hours * 3_600_000;
  if (now >= fullReviewDueAt) return { kind: 'full' };
  const latest = reviews.filter((r) => r.finishedAt >= lastFull.finishedAt).sort((a, b) => b.finishedAt - a.finishedAt)[0]!;
  return {
    kind: 'changes',
    fromSha: latest.commitSha,
    fullReviewAt: lastFull.finishedAt,
    fullReviewDueAt,
    recheck: blockingDeployAuditFindings(audit.blockAt, latest.findings),
  };
}

/** An audit cooling down: when it last passed, and when it is due again. */
export interface DeployAuditCooldown {
  passedAt: number;
  dueAt: number;
}

/** Is `audit` cooling down at `now`? Null when it has no cooldown, never passed, or is due. */
export function deployAuditCooldown(
  audit: Pick<DeployAudit, 'id' | 'cooldownHours'>,
  history: readonly DeployAuditHistoryRecord[] | null | undefined,
  now: number,
): DeployAuditCooldown | null {
  const hours = normalizeDeployAuditCooldownHours(audit.cooldownHours);
  if (!hours) return null;
  const pass = lastDeployAuditPass(history, audit.id);
  if (!pass) return null;
  const dueAt = pass.finishedAt + hours * 3_600_000;
  return now < dueAt ? { passedAt: pass.finishedAt, dueAt } : null;
}

/**
 * The audits a run with no explicit pick runs: the environment's, ticked by
 * default, less any cooling down (given the history to tell).
 */
export function defaultDeployAuditIds(
  audits: readonly DeployAudit[] | null | undefined,
  environmentId: string,
  cooldown?: { history: readonly DeployAuditHistoryRecord[]; now: number },
): string[] {
  return deployAuditsForEnvironment(audits, environmentId)
    .filter((a) => a.enabled && !(cooldown && deployAuditCooldown(a, cooldown.history, cooldown.now)))
    .map((a) => a.id);
}

/** One finding an audit reported. */
export interface DeployAuditFinding {
  severity: DeployAuditSeverity;
  title: string;
  /** Repo-relative path, when the finding is in one place. */
  file?: string;
  line?: number;
  /** What is wrong and why it matters. */
  detail: string;
  /** The smallest effective fix. */
  fix?: string;
}

/** Where one audit of a run stands. */
export type DeployAuditOutcome =
  /** Not started yet — an earlier audit is running. */
  | 'queued'
  | 'running'
  /** Finished, nothing at or above its `blockAt`. */
  | 'passed'
  /** Finished with findings at or above its `blockAt` — the deploy is blocked. */
  | 'blocked'
  /**
   * Finished with nothing at or above its `blockAt`, but the auditor did not
   * review everything it was asked to (see {@link DeployAuditCoverage}) — so
   * there is no verdict on the rest. Blocks unless report only, as `error`
   * does: an unreviewed part is not a passed one. Never a pass (no cooldown).
   */
  | 'incomplete'
  /** The audit could not run or did not answer (coder missing, timeout, unreadable result). Blocks unless report only. */
  | 'error'
  /** Stopped (Stop / Ctrl+C), or the server went down mid-run. */
  | 'cancelled'
  /**
   * Never ran: an earlier audit blocked or the run stopped first — or a
   * person unticked it while the run had not reached it yet ({@link DeployAuditRun.skippedBy}).
   */
  | 'skipped';

/**
 * How much of its scope the auditor says it reviewed. An audit's verdict is
 * only as wide as what was read: "no findings" over a third of the project is
 * not a pass of the project.
 */
export interface DeployAuditCoverage {
  /** Every part of the scope (the changes, or the whole project) was reviewed. */
  complete: boolean;
  /** What was not reviewed and why — set when {@link complete} is false. */
  notReviewed: string | null;
}

/** One audit's part of a deploy run — a snapshot of the audit as it ran, and its result. */
export interface DeployAuditRun {
  auditId: string;
  name: string;
  kind: DeployAuditKind;
  blockAt: DeployAuditSeverity | null;
  scope: DeployAuditScope;
  skillUrl?: string | null;
  outcome: DeployAuditOutcome;
  startedAt?: number | null;
  finishedAt?: number | null;
  /** Live terminal of the coder doing this audit, while it runs. */
  terminalId?: string | null;
  /** The auditor's own one-paragraph summary. */
  summary?: string | null;
  findings?: DeployAuditFinding[];
  /** Why an `error` audit did not answer. */
  error?: string | null;
  /**
   * The coder an `error` audit needed a working sign-in for: none was signed
   * in, or the CLI refused the run for want of one (an expired login). Null
   * for every other failure. What the run's view offers to fix it with.
   */
  signInNeeded?: 'claude' | 'codex' | null;
  /** Trailing slice of the auditor's terminal output (redacted), kept after it ends. */
  logTail?: string | null;
  /** What the auditor says it reviewed. Absent on runs recorded before it was asked. */
  coverage?: DeployAuditCoverage | null;
  /**
   * The job doing this audit, when it is a whole-project review: those run as
   * a job of their own (a full coder, sub-agents, as long as it takes) on a
   * snapshot of what ships, and answer with `runhq audit report`. A gating
   * audit's deploy waits for the report; a report-only one's goes on, and the
   * result lands on this run when the job reports. Null/absent: the audit ran
   * inline, in the deploy's own terminal.
   */
  jobId?: string | null;
  /**
   * The commits a job-backed audit reviews, when it reviews a deploy's changes
   * rather than the whole project: changes too many for one quick inline pass,
   * or ones an inline pass came back from without covering (it is read-only,
   * offline and bounded). Null/absent on a job: the whole project.
   */
  jobChanges?: { fromSha: string; toSha: string } | null;
  /** When the job's report arrived — after {@link DeployRecord.finishedAt} when the deploy did not wait for it. */
  reportedAt?: number | null;
  /**
   * Who unticked this audit on the running deploy, before the run reached it
   * (see {@link deployAuditSkipToggleable}). Set only with outcome `skipped`;
   * absent on one a run never reached because it ended first.
   */
  skippedBy?: { userId: string | null; userName: string | null } | null;
}

/**
 * Can a person still untick this audit of a running deploy — or tick back one
 * they unticked? Only while the run has not reached it: the run is in its
 * test or audit phase and the audit is still queued, or it was unticked and
 * no audit after it has started (the phase walks audits in order, so one
 * later than it running or done means the phase is past it).
 */
export function deployAuditSkipToggleable(
  rec: { outcome: string; phase?: string | null; audits?: readonly Pick<DeployAuditRun, 'auditId' | 'outcome' | 'skippedBy'>[] | null },
  auditId: string,
): boolean {
  if (rec.outcome !== 'running' || (rec.phase !== 'testing' && rec.phase !== 'auditing')) return false;
  const audits = rec.audits ?? [];
  const i = audits.findIndex((a) => a.auditId === auditId);
  if (i < 0) return false;
  const notReached = (a: Pick<DeployAuditRun, 'outcome' | 'skippedBy'>) => a.outcome === 'queued' || (a.outcome === 'skipped' && !!a.skippedBy);
  return notReached(audits[i]!) && audits.slice(i + 1).every(notReached);
}

/** Is this audit done by a job (see {@link DeployAuditRun.jobId})? */
export function isJobDeployAudit(audit: Pick<DeployAuditRun, 'jobId'>): boolean {
  return typeof audit.jobId === 'string' && audit.jobId.length > 0;
}

/**
 * Does the deploy wait for this job-backed audit? A gating one, yes — its
 * findings decide whether the deploy command runs. A report-only one cannot
 * stop the deploy, so the deploy does not wait for it.
 */
export function deployWaitsForAuditJob(audit: Pick<DeployAuditRun, 'jobId' | 'blockAt'>): boolean {
  return isJobDeployAudit(audit) && audit.blockAt !== null;
}

/** The findings that block: at or above the audit's `blockAt`. Empty for a report-only audit. */
export function blockingDeployAuditFindings(
  blockAt: DeployAuditSeverity | null,
  findings: readonly DeployAuditFinding[],
): DeployAuditFinding[] {
  if (!blockAt) return [];
  const limit = deployAuditSeverityRank(blockAt);
  return findings.filter((f) => deployAuditSeverityRank(f.severity) <= limit);
}

/**
 * Does this audit's outcome stop the deploy command from running? Blocking
 * findings do. So does an audit that could not answer — unless it is report
 * only: an audit that never gates cannot gate by failing to run either.
 */
export function deployAuditOutcomeBlocks(audit: Pick<DeployAuditRun, 'outcome' | 'blockAt'>): boolean {
  return audit.outcome === 'blocked' || ((audit.outcome === 'error' || audit.outcome === 'incomplete') && audit.blockAt !== null);
}

/**
 * An answer's outcome. Findings at or above `blockAt` block, whatever else is
 * true. Otherwise the answer is a pass only when the auditor reviewed its
 * whole scope; one that did not is `incomplete` — what it read is clean, the
 * rest has no verdict.
 */
export function deployAuditAnswerOutcome(
  blockAt: DeployAuditSeverity | null,
  answer: { findings: readonly DeployAuditFinding[]; coverage: DeployAuditCoverage },
): 'passed' | 'blocked' | 'incomplete' {
  if (blockingDeployAuditFindings(blockAt, answer.findings).length) return 'blocked';
  return answer.coverage.complete ? 'passed' : 'incomplete';
}

/**
 * Audits a finished run never reached read as skipped; one cut off mid-run as
 * cancelled. A job's audit still running is left running: it is the job's, not
 * the run's — the job goes on when the deploy ends (a report-only audit the
 * deploy did not wait for, a restart) and its report lands on this run. A
 * deploy that is stopped stops the job first and records that itself.
 */
export function closeOutDeployAudits(audits: readonly DeployAuditRun[] | null | undefined, finishedAt: number): DeployAuditRun[] | undefined {
  if (!audits?.length) return undefined;
  return audits.map((a) =>
    a.outcome === 'queued'
      ? { ...a, outcome: 'skipped', terminalId: null }
      : a.outcome === 'running' && !isJobDeployAudit(a)
        ? { ...a, outcome: 'cancelled', finishedAt, terminalId: null }
        : a,
  );
}

/**
 * JSON Schema the auditor's answer is shaped to (`claude --json-schema`,
 * `codex --output-schema`). Strict-mode compatible: every property required,
 * optional values nullable.
 */
export const DEPLOY_AUDIT_RESULT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings', 'coverage'],
  properties: {
    summary: { type: 'string', description: 'One short paragraph: what was reviewed and the overall verdict.' },
    coverage: {
      type: 'object',
      additionalProperties: false,
      required: ['complete', 'notReviewed'],
      properties: {
        complete: { type: 'boolean', description: 'True only when every part of the scope was reviewed.' },
        notReviewed: { type: ['string', 'null'], description: 'What was not reviewed and why; null when complete.' },
      },
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'title', 'file', 'line', 'detail', 'fix'],
        properties: {
          severity: { type: 'string', enum: [...DEPLOY_AUDIT_SEVERITIES] },
          title: { type: 'string' },
          file: { type: ['string', 'null'], description: 'Repo-relative path, or null.' },
          line: { type: ['integer', 'null'], description: 'Line number in file, or null.' },
          detail: { type: 'string', description: 'What is wrong, the evidence, and why it matters.' },
          fix: { type: ['string', 'null'], description: 'The smallest effective fix, or null.' },
        },
      },
    },
  },
} as const;

const MAX_FINDINGS = 100;
const MAX_TEXT = 4_000;
const clip = (s: string): string => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}…` : s);

/** An auditor's answer as stored. */
export interface DeployAuditAnswer {
  summary: string;
  findings: DeployAuditFinding[];
  coverage: DeployAuditCoverage;
}

/** What an answer that does not say what it covered is read as: not a review of everything. */
export const UNSTATED_DEPLOY_AUDIT_COVERAGE: DeployAuditCoverage = {
  complete: false,
  notReviewed: 'The auditor did not say how much of the scope it reviewed.',
};

/**
 * What the auditor says it covered, as stored. Only an explicit `complete:
 * true` is complete; anything else — missing, malformed — is not, because a
 * review that does not say it read everything cannot be taken to have.
 */
export function sanitizeDeployAuditCoverage(raw: unknown): DeployAuditCoverage {
  if (!raw || typeof raw !== 'object') return UNSTATED_DEPLOY_AUDIT_COVERAGE;
  const c = raw as { complete?: unknown; notReviewed?: unknown };
  const notReviewed = typeof c.notReviewed === 'string' && c.notReviewed.trim() ? clip(c.notReviewed.trim()) : null;
  if (c.complete === true) return { complete: true, notReviewed: null };
  return { complete: false, notReviewed: notReviewed ?? UNSTATED_DEPLOY_AUDIT_COVERAGE.notReviewed };
}

/**
 * The auditor's answer as stored: unknown severities dropped (not guessed),
 * text bounded, at most {@link MAX_FINDINGS} findings, most severe first, and
 * its coverage ({@link sanitizeDeployAuditCoverage}).
 * Null when the answer has no summary and no findings array — not an answer.
 */
export function sanitizeDeployAuditResult(raw: unknown): DeployAuditAnswer | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as { summary?: unknown; findings?: unknown; coverage?: unknown };
  if (typeof obj.summary !== 'string' && !Array.isArray(obj.findings)) return null;
  const findings: DeployAuditFinding[] = [];
  for (const item of Array.isArray(obj.findings) ? obj.findings : []) {
    if (!item || typeof item !== 'object') continue;
    const f = item as Record<string, unknown>;
    const severity = f.severity as DeployAuditSeverity;
    if (!DEPLOY_AUDIT_SEVERITIES.includes(severity)) continue;
    const title = typeof f.title === 'string' ? f.title.trim() : '';
    const detail = typeof f.detail === 'string' ? f.detail.trim() : '';
    if (!title && !detail) continue;
    findings.push({
      severity,
      title: clip(title || detail.split('\n')[0]!),
      ...(typeof f.file === 'string' && f.file.trim() ? { file: f.file.trim() } : {}),
      ...(typeof f.line === 'number' && Number.isInteger(f.line) && f.line > 0 ? { line: f.line } : {}),
      detail: clip(detail),
      ...(typeof f.fix === 'string' && f.fix.trim() ? { fix: clip(f.fix.trim()) } : {}),
    });
  }
  findings.sort((a, b) => deployAuditSeverityRank(a.severity) - deployAuditSeverityRank(b.severity));
  return {
    summary: typeof obj.summary === 'string' ? clip(obj.summary.trim()) : '',
    findings: findings.slice(0, MAX_FINDINGS),
    coverage: sanitizeDeployAuditCoverage(obj.coverage),
  };
}

/** Accept only an https git URL for a skill (stored as entered, trimmed, without a trailing slash or `.git`). */
export function normalizeDeployAuditSkillUrl(input: string | null | undefined): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '').replace(/\.git$/, '');
}

/** The fix task's brief for an audit's findings — what "Start job to fix findings" files. */
export function buildDeployAuditFixDescription(
  rec: { environmentName: string },
  audit: Pick<DeployAuditRun, 'name' | 'summary' | 'findings' | 'blockAt'> & Partial<Pick<DeployAuditRun, 'outcome' | 'coverage' | 'error'>>,
): string {
  const blocking = blockingDeployAuditFindings(audit.blockAt, audit.findings ?? []);
  // No verdict to act on: the audit could not answer, or did not review all of
  // its scope. What stopped the deploy is the audit, not the code — say so.
  if (!blocking.length && (audit.outcome === 'error' || audit.outcome === 'incomplete')) {
    const why = audit.outcome === 'error'
      ? `could not run (${audit.error ?? 'no reason recorded'})`
      : `did not review all of the code${audit.coverage?.notReviewed ? ` — not reviewed: ${audit.coverage.notReviewed}` : ''}`;
    return (
      `The ${audit.name} audit ${why}, so it gave no verdict and the deploy to ${rec.environmentName} did not go ahead. ` +
      'Nothing it read was found at or above the level that blocks. ' +
      'Change the code only for a real problem you find; a deploy runs the audit again.\n\n' +
      (audit.summary ? `${audit.summary}\n\n` : '') +
      DEPLOY_FIX_VERIFY_NOTE
    );
  }
  const list = (blocking.length ? blocking : audit.findings ?? [])
    .map((f) => {
      const where = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : '';
      return `- [${f.severity}] ${f.title}${where}\n  ${f.detail.replace(/\n/g, '\n  ')}${f.fix ? `\n  Fix: ${f.fix.replace(/\n/g, '\n  ')}` : ''}`;
    })
    .join('\n');
  return (
    `The ${audit.name} audit ${blocking.length ? `blocked the deploy to ${rec.environmentName}` : `reported findings on the deploy to ${rec.environmentName}`}. ` +
    'Verify each finding against the code, fix the real ones, and explain any you reject.\n\n' +
    (audit.summary ? `${audit.summary}\n\n` : '') +
    (list ? `Findings:\n${list}\n\n` : '') +
    'Run the tests and builds your changes touch and confirm they pass. ' +
    DEPLOY_FIX_VERIFY_NOTE
  );
}

export function deployAuditFixTitle(rec: { environmentName: string }, audit: Pick<DeployAuditRun, 'name'>): string {
  return `Fix ${audit.name} audit findings on deploy to ${rec.environmentName}`;
}

const AUDIT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Audits as stored: text trimmed, unknown kinds read as `custom`, a skill URL
 * kept only when {@link normalizeDeployAuditSkillUrl} accepts it, environment
 * scopes pruned to environments that exist, and audits with neither a name nor
 * anything to run dropped. An audit scoped only to environments that no
 * longer exist goes with them — an empty scope means "every environment", and
 * an audit meant for production alone must not start gating staging. An id that is missing or malformed is
 * re-minted with `mintId`; a duplicate id keeps only its first audit.
 */
export function normalizeDeployAudits(
  input: unknown,
  environmentIds: readonly string[],
  mintId: () => string,
): DeployAudit[] {
  if (!Array.isArray(input)) return [];
  const seen = new Set<string>();
  const out: DeployAudit[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') continue;
    const a = raw as Partial<DeployAudit>;
    const kind: DeployAuditKind = DEPLOY_AUDIT_KINDS.includes(a.kind as DeployAuditKind) ? (a.kind as DeployAuditKind) : 'custom';
    const name = (typeof a.name === 'string' ? a.name.trim() : '') || deployAuditPreset(kind).name;
    const instructions = typeof a.instructions === 'string' ? a.instructions.trim() : '';
    const skillUrl = normalizeDeployAuditSkillUrl(a.skillUrl);
    // Nothing to run: no instructions, and no skill the workspace would keep.
    if (!name || (!instructions && !skillUrl)) continue;
    const id = typeof a.id === 'string' && AUDIT_ID.test(a.id.trim()) ? a.id.trim() : mintId();
    if (seen.has(id)) continue;
    seen.add(id);
    const skillName = typeof a.skillName === 'string' ? a.skillName.trim() : '';
    const scoped = Array.isArray(a.environmentIds) ? a.environmentIds.filter((e): e is string => typeof e === 'string') : [];
    const envs = [...new Set(scoped.filter((e) => environmentIds.includes(e)))];
    if (scoped.length && !envs.length) continue;
    const cooldownHours = normalizeDeployAuditCooldownHours(a.cooldownHours);
    const armed = a.fixArmedBy as Partial<AutomationActor> | null | undefined;
    const fixArmedBy = a.fixFindings === true && armed && typeof armed.userId === 'string' && armed.userId
      ? { userId: armed.userId, userName: typeof armed.userName === 'string' && armed.userName ? armed.userName : armed.userId }
      : null;
    out.push({
      id,
      name,
      kind,
      instructions,
      ...(skillUrl ? { skillUrl } : {}),
      ...(skillUrl && skillName ? { skillName } : {}),
      scope: a.scope === 'project' ? 'project' : 'changes',
      blockAt: DEPLOY_AUDIT_SEVERITIES.includes(a.blockAt as DeployAuditSeverity) ? (a.blockAt as DeployAuditSeverity) : null,
      ...(envs.length ? { environmentIds: envs } : {}),
      enabled: a.enabled !== false,
      ...(cooldownHours ? { cooldownHours } : {}),
      ...(a.fixFindings === true ? { fixFindings: true } : {}),
      ...(fixArmedBy ? { fixArmedBy } : {}),
    });
  }
  return out;
}
