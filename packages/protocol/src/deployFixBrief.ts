/**
 * What a job fixing a failed deploy is told the finish line is.
 *
 * A deploy stops at its first failure, so the error in front of the job is only
 * the first one: every step after it has never run on this commit. Fixing that
 * one error and declaring victory is how a person ends up pressing Deploy again
 * only to meet the next error. These briefs ask for the whole deploy to work,
 * and for evidence of it.
 *
 * Generic on purpose: the same text goes to any project, so it names no tool.
 * The Deploy tab's buttons and every automation file the same words.
 */
import type { DeployRecord } from './index.js';

/** Closes every brief: verification is the task, and claims must rest on it. */
const VERIFY_AND_REPORT =
  'Running these checks is part of this task, even where project notes say not to run builds or tests by default.\n\n' +
  'Finish by listing what you ran and what each run showed. Do not call anything fixed or working unless you ran it. ' +
  'Name anything you could not run and why. If a step needs a person (a credential, a server-side setting), say exactly what it is.';

/** The closing an audit-fix brief shares with the others. */
export const DEPLOY_FIX_VERIFY_NOTE = VERIFY_AND_REPORT;

/** Why the rest of the deploy is on this job too. */
const REST_OF_DEPLOY =
  'has not run on this commit, so the next error may be waiting there. Read it and the scripts it calls through to the end, ' +
  'run every later step you safely can without shipping anything (builds, type checks, dry runs), and fix what they turn up in this job.';

/** The finish line of a run whose test phase failed. */
export function testFixStandard(rec: Pick<DeployRecord, 'testCommand' | 'command'>): string {
  return (
    'This job is finished when the whole deploy would run start to finish, not when these tests are green:\n' +
    '1. Run the failing tests and watch them fail, then fix the cause in the code or the tests. Do not skip, delete or weaken tests to make them pass.\n' +
    `2. Run the full test command${rec.testCommand ? ` (\`${rec.testCommand}\`)` : ''} and confirm it passes. A failing test can hide others.\n` +
    `3. The deploy command${rec.command ? ` (\`${rec.command}\`)` : ''} ${REST_OF_DEPLOY}\n\n` +
    VERIFY_AND_REPORT
  );
}

/** The finish line of a run whose deploy command failed. */
export const DEPLOY_COMMAND_FIX_STANDARD =
  'This job is finished when the whole deploy would run start to finish, not when this one error is gone:\n' +
  '1. Find the real error. The output below is only the end of the log and may be a hosting provider\'s summary, so get the full log from whatever failed (its CLI or API).\n' +
  '2. Reproduce it by running the failing step the way the deploy runs it: a clean install and the same build, not a partial one. Then fix the cause. Do not skip a step, remove a check or add a retry to hide it.\n' +
  '3. Run that step again and confirm it passes.\n' +
  `4. The rest of the deploy command ${REST_OF_DEPLOY}\n\n` +
  VERIFY_AND_REPORT;

/**
 * The write-up shared by "Start job to fix deploy" and its "Copy details": what
 * ran, where, against which commit, how it ended, and the captured output. The
 * deploy's own output is handed over verbatim rather than summarized, because
 * the cause is often a single line an agent must read in context (a missing
 * file, a wrong branch checked out, a spent credential).
 */
export function buildDeployFailureDescription(rec: DeployRecord): string {
  return (
    `The deploy command failed while deploying \`${rec.branch}\` to ${rec.environmentName}` +
    (typeof rec.exitCode === 'number' ? ` (exit ${rec.exitCode})` : '') +
    '.\n\n' +
    `Command: \`${rec.command}\`\n` +
    (rec.commitSha ? `Commit: ${rec.commitSha}\n` : '') +
    `\n${DEPLOY_COMMAND_FIX_STANDARD}\n\n` +
    (rec.logTail ? `Deploy output (tail):\n\n\`\`\`\n${rec.logTail}\n\`\`\`` : 'No deploy output was captured.')
  );
}
