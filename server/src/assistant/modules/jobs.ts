/**
 * The jobs module — coding-agent sessions (Claude Code or Codex), each with a
 * terminal and a chat.
 *
 * `list_jobs` reads the workspace's job rows through `reads.listJobs`, the
 * read the job routes serve (archived jobs stay hidden there). `get_job` and
 * `read_job_chat` go to the job service for one row and its latest
 * conversation.
 *
 * None of these reads tells the model whether a coder process is alive, and
 * that is deliberate: `send_job_message` resumes a coder that has stopped, so
 * liveness is not a decision the model has to make. It used to be handed a
 * `liveInstanceId` resolved from the job's AGENT — which names any live Claude
 * session on that agent, INCLUDING the assistant's own chat session, since a
 * chat runs on one of the server's agents too. A follow-up "sent" to that id
 * went to the assistant's own conversation and the coder never saw it.
 *
 * A job's chat can contain anything the coder was told, so `read_job_chat`
 * is gated on the job's project being visible to the caller, the same test
 * the readiness fan-out applies before it asks a module anything. Listing
 * and reading a row carry no such gate, exactly like the built-in they
 * replace.
 *
 * The job service is optional in `ModuleDeps`: without it the list still
 * works from the workspace reads, and the per-job reads say so instead of
 * guessing from list rows.
 */

import { READ_TOOL, countProjectFigures, isJobActive, type Job } from '@runhq/server-protocol';
import type { ServerToolResult } from '../AssistantToolRegistry.js';
import type { ModuleDeps } from './index.js';
import { MAX_LIST, clampLimit, cursorOf, pageNewestFirst, str } from './listing.js';
import type { AssistantModule, ServerTool } from './types.js';
import { asUntrustedData, jobText, mayReadJobChat } from '../outsiderText.js';

/** `read_job_chat` returns at most this many of the latest messages. */
const MAX_CHAT_MESSAGES = 50;
/** One chat message is cut here — a coder's turn can carry whole files. */
const MESSAGE_CHARS = 2000;

const NO_JOB_SERVICE: ServerToolResult = {
  ok: false,
  result: { error: 'Job details are not available on this server' },
  summary: 'Job details unavailable',
};

/** The row fields every job read returns; `get_job` adds the rest. A ticket-driven job's name is the ticket's words (R87). */
function jobRow(j: Job, unattended: boolean) {
  const text = jobText(j, unattended);
  return {
    id: j.id,
    name: text.name,
    ...(text.withheld ? { withheld: text.withheld } : {}),
    status: j.status,
    projectId: j.projectId,
    branch: j.gitBranch ?? null,
    taskId: j.todoId ?? null,
    statusSummary: j.statusSummary ?? null,
    createdAt: j.createdAt,
  };
}

/** How the summary names a job: its name when it has one, its id otherwise (QuickTask jobs are unnamed). */
function jobLabel(j: Job, unattended = false): string {
  const name = jobText(j, unattended).name;
  return name ? `"${name}"` : j.id;
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

export function buildJobsModule(deps: Pick<ModuleDeps, 'jobService' | 'jobPrivacy'>): AssistantModule {
  const { jobService, jobPrivacy } = deps;
  /** A job as the person the assistant answers may see it: a teammate's private job redacted (JobPrivacy.forViewer). */
  const asSeenBy = (j: Job, userId: string): Job => (jobPrivacy ? jobPrivacy.forViewer(j, userId) : j);

  const listJobs: ServerTool = {
    definition: {
      name: 'list_jobs',
      label: 'Reading jobs',
      annotations: READ_TOOL,
      description:
        'Coding-agent jobs, newest first: status, branch, the task each works on and its latest status summary. ' +
        'Filter by project; `active: true` keeps only jobs still running (including those needing help), `false` only finished ones. ' +
        '`limit` ≤ 100; page with `cursor` (the `createdAt` of the last row) until it comes back null.',
      input_schema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          active: { type: 'boolean' },
          limit: { type: 'number' },
          cursor: { type: 'number', description: 'The `cursor` of the previous page: rows created before it.' },
        },
      },
    },
    run: async (input, { caller, reads, unattended }) => {
      const active = typeof input.active === 'boolean' ? input.active : undefined;
      const page = pageNewestFirst(
        reads.listJobs(caller, str(input.projectId))
          .map((j) => asSeenBy(j, caller.userId))
          .filter((j) => active === undefined || isJobActive(j.status) === active),
        (j) => j.createdAt,
        { limit: clampLimit(input.limit, MAX_LIST), cursor: cursorOf(input.cursor) },
      );
      const rows = page.rows.map((j) => jobRow(j, unattended));
      return { ok: true, result: { jobs: rows, cursor: page.cursor }, summary: `Listed ${plural(rows.length, 'job')}` };
    },
  };

  const getJob: ServerTool = {
    definition: {
      name: 'get_job',
      label: 'Reading the job',
      annotations: READ_TOOL,
      description:
        'One job in full: objective, result or error, preview URL and last activity. ' +
        'Talk to it with send_job_message, which resumes its coder when none is running.',
      input_schema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
    },
    run: async (input, { caller, unattended }) => {
      const jobId = str(input.jobId);
      if (!jobId) return { ok: false, result: { error: 'jobId is required' }, summary: 'Missing job id' };
      if (!jobService) return NO_JOB_SERVICE;
      const stored = jobService.get(jobId);
      if (!stored) return { ok: false, result: { error: 'No such job' }, summary: 'Unknown job' };
      const job = asSeenBy(stored, caller.userId);
      const shown = jobText(job, unattended);
      const full = {
        ...jobRow(job, unattended),
        objective: shown.objective,
        result: job.result ?? null,
        error: job.error ?? null,
        previewUrl: job.previewUrl ?? null,
        // The coder's last heartbeat when it has reported one; the row's own update time before that.
        lastActivityAt: job.lastSeen ?? job.updatedAt,
        updatedAt: job.updatedAt,
        closedAt: job.closedAt ?? null,
      };
      // The coder's own answer on a visitor's ticket quotes it: for an
      // unattended turn it is data inside the block, never prose (R99, m-7).
      const row = asUntrustedData(full, ['result', 'error'], shown.withheld !== undefined);
      return { ok: true, result: { job: row }, summary: `Read job ${jobLabel(job, unattended)}` };
    },
  };

  const readJobChat: ServerTool = {
    definition: {
      name: 'read_job_chat',
      label: 'Reading the job chat',
      annotations: READ_TOOL,
      description:
        "The latest messages of a job's chat with its coder, oldest first, each cut at 2000 characters. `limit` ≤ 50. " +
        'Empty when the job has not been spoken to yet. Requires access to the job\'s project. Reply with send_job_message.',
      input_schema: { type: 'object', properties: { jobId: { type: 'string' }, limit: { type: 'number' } }, required: ['jobId'] },
    },
    run: async (input, { caller, reads, unattended }) => {
      const jobId = str(input.jobId);
      if (!jobId) return { ok: false, result: { error: 'jobId is required' }, summary: 'Missing job id' };
      if (!jobService) return NO_JOB_SERVICE;
      const job = jobService.get(jobId);
      if (!job) return { ok: false, result: { error: 'No such job' }, summary: 'Unknown job' };
      if (!reads.getProject(job.projectId)) return { ok: false, result: { error: 'You cannot view this job' }, summary: 'Job not visible' };
      // A teammate's private job: its chat is theirs alone (shared, the team may read it).
      if (jobPrivacy && !jobPrivacy.canSee(caller.userId, job.id)) {
        return { ok: false, result: { error: 'This job is a teammate’s private job; only they can read its chat' }, summary: 'Job chat not visible' };
      }
      // The job's chat is a channel like any other: its view_channel is the gate (spec 2026-09-24, "Chats are capabilities").
      if (job.channelId && !reads.hasChannelPermission(caller, job.channelId, 'view_channel')) {
        return { ok: false, result: { error: "You cannot view this job's chat" }, summary: 'Job chat not visible' };
      }
      // The coder's chat quotes the widget ticket that drives this job (R87).
      if (!mayReadJobChat(job, unattended)) {
        return { ok: false, result: { error: 'This job works a visitor\'s ticket; its chat needs a person at the keyboard', withheld: 'unattended' }, summary: 'Job chat withheld' };
      }
      const limit = clampLimit(input.limit, MAX_CHAT_MESSAGES);
      const conversation = jobService.getLatestConversation(job.id);
      const messages = (conversation ? jobService.getMessages(conversation.id) : [])
        .slice(-limit)
        .map((m) => ({ role: m.role, content: m.content.slice(0, MESSAGE_CHARS), createdAt: m.createdAt }));
      return { ok: true, result: { messages }, summary: `Read ${plural(messages.length, 'message')} from job ${jobLabel(job, unattended)}` };
    },
  };

  return {
    id: 'jobs',
    describe:
      'Jobs are coding-agent sessions (Claude Code or Codex) with a terminal and a chat. ' +
      'A job on a task runs on its own branch and its PR opens on push; the coder marks it ready with `runhq ready-for-review`. ' +
      'Reads: list_jobs, get_job, read_job_chat. Actions: create_job (a prompt or a task), send_job_message (continue an existing job — it resumes the coder), open_pull_request.',
    readiness: async ({ caller, reads, projectId }) => {
      // The job figures do not depend on the todo list, so it is not fetched (it is a BE round-trip).
      const figures = countProjectFigures([], reads.listJobs(caller, projectId));
      return {
        state: 'ready',
        summary: `Jobs: ${figures.jobsActive} active, ${figures.jobsNeedHelp} need${figures.jobsNeedHelp === 1 ? 's' : ''} help.`,
        missing: [],
        facts: { active: figures.jobsActive, needHelp: figures.jobsNeedHelp },
      };
    },
    tools: [listJobs, getJob, readJobChat],
  };
}
