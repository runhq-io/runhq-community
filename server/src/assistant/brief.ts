/**
 * The standing PROJECT brief — what the chat agent knows about the project in
 * context BEFORE it calls a single tool.
 *
 * Until this existed the agent opened every turn blind: the SITUATION block
 * told it the server, the requester and the page on screen, and every fact
 * about the work itself ("how many tasks are open", "did the last deploy
 * pass", "is anyone visiting the site") cost a tool round the user waited
 * for — or, worse, was guessed at. The brief puts the handful of numbers an
 * operator would have on a wall in front of it on every turn.
 *
 * Two kinds of fact, and they are treated differently on purpose:
 *
 *  - LOCAL (tasks, jobs, deploys, the repo link) are SQLite and git reads in
 *    this process. They are cheap, they are always included, and they are
 *    counted by the protocol's `countProjectFigures` — the same function the
 *    Dashboard tiles, the Overview and the project metrics count with, so
 *    the brief can never quote a number the screen does not show.
 *  - EDITION sections (the cloud's visits, users and revenue) come after them:
 *    whatever the edition knows about the project that this process does not
 *    (`ProjectBriefSection`). Each owns its own budget, cache and honesty
 *    about what it could not read; a section that throws is left out.
 *
 * Open pull requests are deliberately NOT here: the only way to count them
 * is the GitHub broker, a second network call per turn, and the git module's
 * readiness already reports it when asked.
 */

import { countProjectFigures, type DeployRecord, type Job, type Todo } from '@runhq/server-protocol';
import type { DeployService } from '../services/DeployService.js';
import { jobText } from './outsiderText.js';
import type { AssistantCaller, AssistantWorkspaceReads } from './AssistantToolRegistry.js';

/** How many jobs needing help are named before the rest are a count. */
export const MAX_NAMED_NEEDS_HELP = 3;

export interface ProjectBriefDeps {
  reads: Pick<AssistantWorkspaceReads, 'getProject' | 'listTasks' | 'listJobs'>;
  /** Absent on a deployment without deploys: the deploy line then says so. */
  deployService?: Pick<DeployService, 'listHistory'>;
  now?: () => number;
  /** What the edition adds after the local facts, in order (cloud: visits, users and revenue). */
  sections?: readonly ProjectBriefSection[];
}

/**
 * Lines an edition adds to the brief for a turn about `projectId`. It owns its own budget: the brief waits for every
 * section, so a section that reads over the network must answer within a fraction of a turn (and say when it could
 * not read, rather than print a zero).
 */
export type ProjectBriefSection = (request: ProjectBriefRequest, projectId: string) => Promise<string[]>;

export interface ProjectBriefRequest {
  /** The project the turn is about — the room's project, else the page on screen. */
  projectId: string | null | undefined;
  caller: AssistantCaller;
  /** The requester's session token; null when the socket carried none. */
  authToken: string | null;
  /** Nobody is at the keyboard: a ticket-driven job is named by its id only (R87). */
  unattended?: boolean;
}

/**
 * The PROJECT section's lines, or null when this turn has no project in
 * context (the Home hub, server settings, a room with no project) — there is
 * then nothing true to say and the prompt keeps its old shape.
 */
export async function buildProjectBrief(deps: ProjectBriefDeps, request: ProjectBriefRequest): Promise<string | null> {
  const { projectId } = request;
  if (!projectId) return null;
  const project = deps.reads.getProject(projectId);
  if (!project) return null;

  const now = deps.now ?? (() => Date.now());
  const tasks = await deps.reads.listTasks({ projectId, userId: request.caller.userId });
  const jobs = deps.reads.listJobs(request.caller, projectId);
  const history = deps.deployService?.listHistory(projectId) ?? [];
  const sections = await Promise.all((deps.sections ?? []).map((section) => section(request, projectId).catch(() => [])));

  return [
    `- Project: ${project.name} (id ${projectId})`,
    taskLine(tasks),
    jobLine(jobs, request.unattended === true),
    deployLine(deps.deployService ? history : null, tasks, now()),
    repoLine(project),
    ...sections.flat(),
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Local facts — SQLite and the project row, counted the way the screen counts
// ---------------------------------------------------------------------------

function taskLine(tasks: readonly Todo[]): string {
  const f = countProjectFigures(tasks, []);
  return `- Tasks: ${f.todoOpen} open, ${f.inReview} awaiting review, ${f.todoTotal} live in all`;
}

function jobLine(jobs: readonly Job[], unattended: boolean): string {
  const f = countProjectFigures([], jobs);
  if (f.jobsActive === 0) return '- Jobs: none active';
  if (f.jobsNeedHelp === 0) return `- Jobs: ${f.jobsActive} active, none blocked on a person`;
  // The names matter: "2 jobs need help" is a number, "fix login needs help"
  // is something the user can be asked about in the same breath.
  const blocked = jobs.filter((job) => job.status === 'needs_help');
  const named = blocked.slice(0, MAX_NAMED_NEEDS_HELP).map((job) => {
    // A job a widget ticket drives is named by the visitor's words (R87).
    const name = jobText(job, unattended).name;
    return name ? `${quoted(name)} (id ${job.id})` : `a job working a visitor's ticket (id ${job.id})`;
  });
  const rest = blocked.length - named.length;
  return `- Jobs: ${f.jobsActive} active, ${f.jobsNeedHelp} blocked on a person: ${named.join(', ')}${rest > 0 ? `, +${rest} more` : ''}`;
}

/** `history`: this turn's one read of the deploy history, newest first; null when this server has none. */
function deployLine(history: readonly DeployRecord[] | null, tasks: readonly Todo[], now: number): string {
  // A merged task is finished work that has not shipped — the one number
  // that says whether a deploy is owed, whatever the last one did.
  const merged = tasks.filter((t) => t.status === 'merged' && !t.isArchived && !t.isDeleted).length;
  const awaiting = merged === 0 ? 'nothing merged is waiting to ship' : `${plural(merged, 'merged task')} waiting to ship`;
  if (!history) return `- Deploy: history is not available on this server; ${awaiting}`;

  const last = history[0];
  if (!last) return `- Deploy: none has ever run for this project; ${awaiting}`;
  if (last.outcome === 'running') return `- Deploy: ${last.environmentName} running since ${ago(now - last.startedAt)}; ${awaiting}`;
  // An interrupted record was finalized by the reaper, not by watching the
  // process exit: its outcome is a guess and its timestamp is the reap.
  const when = last.finishedAt ?? last.startedAt;
  const how = last.interrupted ? `${last.outcome} (interrupted — nobody saw it finish)` : last.outcome;
  return `- Deploy: last was ${last.environmentName}, ${how}, ${ago(now - when)} ago; ${awaiting}`;
}

function repoLine(project: { github?: { repoOwner: string; repoName: string } | null; baseBranch?: string | null }): string {
  const link = project.github;
  if (!link) return '- Repo: GitHub is not linked, so jobs cannot open pull requests';
  const base = project.baseBranch ? `base branch ${project.baseBranch}` : 'no base branch resolved';
  return `- Repo: GitHub ${link.repoOwner}/${link.repoName}, ${base}`;
}

// ---------------------------------------------------------------------------
// Rendering helpers
// ---------------------------------------------------------------------------

const quoted = (name: string | null | undefined): string => `"${name && name.length > 0 ? name : 'unnamed'}"`;

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** A rough, readable age — the brief is a wall chart, not a stopwatch. */
function ago(ms: number): string {
  const minutes = Math.round(Math.max(0, ms) / 60_000);
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return plural(minutes, 'minute');
  const hours = Math.round(minutes / 60);
  if (hours < 48) return plural(hours, 'hour');
  return plural(Math.round(hours / 24), 'day');
}
