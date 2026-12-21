import { Hono } from 'hono';
import { randomUUID } from 'node:crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers, resolveSenderInfo } from './deps.js';
import { agentNameForCoder, templateForCoder } from '../../services/coder/startCoderJob.js';
import { resolveCommandTemplate, type TemplateContext } from '../../utils/commandTemplate.js';
import { TaskExecutionContextService } from '../../services/TaskExecutionContextService.js';
import { WorkspaceTaskReadService } from '../../services/WorkspaceTaskReadService.js';
import { createWorkflowChannel } from '../../workflow/channelBackfill.js';
import { routeJobKickoff } from '../../workflow/jobKickoff.js';
import type { Job, NewJobCoderChoice, NewJobCoderOptions } from '@runhq/server-protocol';
import { provisionWorktreeForJob, shouldProvisionWorktree } from '../../workflow/jobWorktree.js';
import { shouldWorkflowTakeOver } from '../../workflow/modifyWorkflow.js';
import { generateTitleFromDescription, seedTitleFromText } from '../../utils/generateTitleFromDescription.js';
import { generateJobName, JOB_NAME_TRANSCRIPT_BYTES, JOB_NAME_TURN_LIMIT } from '../../utils/generateJobName.js';
import { resolveJobReadyTokenSecret, verifyJobReadyToken } from '../../services/jobReadyToken.js';
import type { PrOpenResult } from '../../edition/contracts.js';
import { registerJobDeployRoutes } from './jobDeploy.js';
import { registerJobAuditRoutes } from './jobAudit.js';
import { registerJobPreviewRoutes } from './jobPreview.js';
import type { ClaudeCallContext } from '@runhq/server-runtime';
import { CHAT_TERMINAL_LABEL, DEFAULT_CODER_LAUNCH_MODE, isStatusRegression, isUntrustedTodoSource, workOriginOf, type Todo } from '@runhq/server-protocol';
import { screenStatusUpdate, type StatusUpdateOutcome } from '../../agent/StatusUpdateGate.js';
import type { ScreenMode } from '../../agent/statusUpdateScreen.js';
import { jobScrubInputs, type ScrubbableJob } from '../../agent/sensitiveValues.js';
import type { LiveSessions } from '../../services/liveChatBridge.js';
import { messageJob, isJobMessageRefusal } from './jobMessage.js';
import { GitError } from '../../services/git/gitExec.js';
import { NOTHING_PRIVATE, JobPrivacyError } from '../../services/privacy/JobPrivacy.js';
import { PRIVATE_JOB_PROGRESS, privateJobAmong } from '../../services/beOutboundPrivacy.js';
import { switchJobCoder } from '../../services/coder/switchJobCoder.js';
import { stopJobCoders } from '../../services/coder/stopJobCoders.js';
import { jobClaudeSessionId } from '../../services/claudeSessions/jobSession.js';
import type { ChannelService } from '../../services/ChannelService.js';
import { ProjectSecretsService } from '../../services/secrets/ProjectSecretsService.js';
import { EnvSecretsStore } from '../../services/secrets/EnvSecretsStore.js';
import { KICKOFF_RESUME_KIND, type KickoffStartPayload } from '../../services/resumeKickoffStart.js';
import type { QueuedStartDescriptor } from '../../services/JobAdmissionController.js';
import { resolveAgentLaunch, plainStartCommand } from '../../services/agentLaunch.js';

/**
 * Agent-facing error for an `unavailable` screening outcome (the screen could
 * not render a verdict — platform AI outage, out of credits, rate limit, etc).
 *
 * Deliberately distinct from the `blocked` "rewrite/rephrase" wording: the
 * message content is NOT the problem, so telling the agent to reword it makes it
 * loop forever against an outage and wedges the whole job (the job never reaches
 * `completed`, so the PR stays a draft — merge locked — and auto-audit never
 * runs). This tells the agent the truth: transient, do not rephrase, and it does
 * not block finishing the task.
 */
export const SCREENING_UNAVAILABLE_ERROR =
  'Screening is temporarily unavailable (platform AI outage) — this is NOT a ' +
  'problem with your message, so do NOT rephrase it or retry it in a loop. The ' +
  'message was not delivered. This does not block your task: if the work is ' +
  'done, finish it (e.g. run `runhq ready-for-review`); this update can be ' +
  'posted later once screening recovers.';

/**
 * Turn the BE's proxied PR-creation failure into a message a user can act on.
 *
 * GitHub's PR-creation errors reach us as octokit's raw `RequestError` string,
 * which the BE forwards verbatim, e.g.
 *
 *   Validation Failed: {"resource":"PullRequest","code":"custom",
 *   "message":"No commits between master and ticket-e0000029"} -
 *   https://docs.github.com/rest/pulls/pulls#create-a-pull-request
 *
 * Showing that JSON-plus-docs-URL envelope to a user is useless. Translate the
 * stable, documented validation contracts into a plain sentence, and otherwise
 * unwrap GitHub's own inner message rather than the noisy raw string.
 */
export function humanizeOpenPrError(raw: string | null | undefined): string {
  const fallback = 'Couldn’t open a pull request.';
  const text = (raw ?? '').trim();
  if (!text) return fallback;

  // A GitHub outage/proxy/auth edge can occasionally send the github.com HTML
  // page instead of an API JSON error. Never persist or display that raw body.
  if (/<!doctype\s+html\b|<html[\s>]|<!--\s*Hello future GitHubber!/i.test(text)) {
    return 'GitHub returned an unexpected HTML error page while opening the pull request. This is usually temporary. Retry opening the pull request in a minute.';
  }

  // GitHub 422 "No commits between <base> and <head>": the branch has nothing
  // ahead of its base — typically because its previous PR was already merged —
  // so there is genuinely nothing to open a pull request for. The captures stop
  // at JSON-envelope punctuation (`"`, `}`) so a trailing `"}` from octokit's
  // wrapper doesn't bleed into the branch name (e.g. `ticket-x"}`).
  const noCommits = text.match(/No commits between ([^\s"'}]+) and ([^\s"'}]+)/i);
  if (noCommits) {
    const [, base, head] = noCommits;
    return `No new commits to open a pull request — ${head} has nothing to merge into ${base} (its previous PR was likely already merged). Push new commits, then try again.`;
  }

  // GitHub answers a bare 404 "Not Found" — never a 403 — when the App
  // installation behind the call has gone (reinstalled, removed, suspended), and
  // when the repository itself is inaccessible. Left raw it surfaces as the
  // unactionable "Not Found", under a hint telling the user to push more commits
  // — advice that cannot help, since the branch is already pushed.
  // Anchored so an unrelated message that merely contains the word "found"
  // (e.g. "branch found upstream") doesn't get rewritten.
  if (/^(?:\w+Error:\s*)?Not Found\b/i.test(text)) {
    return 'GitHub couldn’t find this repository or its app installation. Reconnect GitHub for this project (Settings → GitHub), then try again.';
  }

  // Unwrap GitHub's inner `"message":"…"` from octokit's validation envelope so
  // the user sees the cause, not the JSON wrapper.
  const inner = text.match(/"message":\s*"([^"]+)"/);
  if (inner) return inner[1];

  // Last resort: drop octokit's trailing ` - https://docs.github.com/…` link.
  return text.replace(/\s*-\s*https?:\/\/\S+$/, '') || fallback;
}

/**
 * The user-facing warning to persist on a job whose ready-for-review signal did
 * NOT open a pull request, or null when it did (so a stale warning is cleared).
 *
 * `openPullRequestForReadyTask` legitimately returns `skipped: No pushed commits`
 * for ANY task without a pushed branch — including ordinary non-GitHub jobs — so
 * the reason is only meaningful for a job that genuinely should have produced a
 * PR: an isolated-branch job on a GitHub-linked project. For those, a skip is the
 * exact silent-failure the user hit (the push never landed because the link was
 * broken), and the reason already tells them to reconnect GitHub.
 */
export function prOpenWarningForReadyJob(
  prResult: PrOpenResult | null,
  ctx: { isBranchJob: boolean; isLinkedProject: boolean },
): string | null {
  if (!ctx.isBranchJob || !ctx.isLinkedProject) return null;
  if (!prResult) return null;
  if (prResult.status === 'skipped') return prResult.reason || null;
  if (prResult.status === 'error') return humanizeOpenPrError(prResult.message);
  return null; // opened / linked_existing / marked_ready — success, clear warning
}

// ---------------------------------------------------------------------------
// Live-chat post routes — the coder's two interactive surfaces, split so each
// has its own cadence (see AUTONOMOUS_FINISH_INSTRUCTIONS):
//
//   POST /jobs/:id/say       — the LIVE CHAT (job channel) the user develops in.
//                              Writes an agent chat message into the job channel
//                              (workspace members see it; mirrored to the widget
//                              live session). Frequent, short, questions.
//   POST /jobs/:id/milestone — the customer ACTIVITY FEED. Writes an
//                              `agent_update` row only (no live-session forward).
//                              Status-change gated, short summary.
//
// Both screen the agent's text via the injected `screen` callback when it can
// reach a customer: a milestone always can (the ticket's activity feed is shown
// in the widget), a `say` only when the ticket has a widget live session.
// Exposed as a standalone seam so it is unit-testable with stub deps and is the
// SINGLE implementation createJobRoutes mounts (no inline copy). Routes are
// relative (`/jobs/...`) — createJobRoutes mounts this router under `/api`.
// ---------------------------------------------------------------------------
interface LiveChatJobRec {
  id: string;
  channelId?: string | null;
  todoId?: string | null;
}

export interface LiveChatPostDeps {
  /** Null: no secret on this server, so no job token verifies (services/jobReadyToken.ts). */
  jobReadyTokenSecret: string | null;
  jobService: { get(id: string): LiveChatJobRec | null | undefined };
  /**
   * Run the screening gate (charset → scrub → LLM) for text this job sends
   * where a customer can read it. `mode` selects the policy: `conversational`
   * (say) is relaxed (questions/prompts allowed); `status` (milestone) is strict.
   */
  screen: (job: LiveChatJobRec, raw: string, mode: ScreenMode) => Promise<StatusUpdateOutcome>;
  /** Resolve the BE canonical task id for activity-feed writes, or null. */
  resolveCanonicalTaskId: (job: LiveChatJobRec) => Promise<string | null>;
  /** Persist a cleared milestone as an `agent_update` activity row on the ticket. */
  addActivity: (canonicalTaskId: string, text: string, job: LiveChatJobRec) => Promise<void>;
  /** Identity used when writing the agent's `say` message into the job channel. */
  agentIdentity: (job: LiveChatJobRec) => { agentId: string | null; agentName: string };
  channelService: Pick<ChannelService, 'addChatMessage' | 'addConversationMessage'>;
  eventBus?: { emit(type: 'chat:message' | 'agent:message', channelId: string, message: unknown): void };
  /** The edition's live sessions (cloud: the widget's); absent: a job's live chat is read by its team only. */
  liveSessions?: LiveSessions;
  /**
   * Extra authorizer beyond the per-job token (the full wrapper allows a
   * `manage_jobs` caller too). Returns an error string to reject, or null to
   * allow. Seam tests omit it → token-only auth.
   */
  authorize?: (c: import('hono').Context, job: LiveChatJobRec) => string | null;
}

export function registerLiveChatPostRoutes(app: Hono<any>, deps: LiveChatPostDeps): void {
  const {
    jobReadyTokenSecret, jobService, screen, resolveCanonicalTaskId, addActivity,
    agentIdentity, channelService, eventBus, liveSessions, authorize,
  } = deps;

  const authAndMessage = async (
    c: import('hono').Context,
    jobId: string,
  ): Promise<{ job: LiveChatJobRec; message: string } | { error: string; status: 400 | 403 | 404 }> => {
    const job = jobService.get(jobId);
    if (!job) return { error: 'Job not found', status: 404 };
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const token = c.req.header('X-RunHQ-Job-Token') ?? body.token;
    if (!verifyJobReadyToken(job.id, token, jobReadyTokenSecret)) {
      const authErr = authorize ? authorize(c, job) : 'Forbidden';
      if (authErr) return { error: authErr, status: 403 };
    }
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!message) return { error: 'message required', status: 400 };
    return { job, message };
  };

  // The live chat the user develops in (frequent, short, questions).
  //
  // Screened only when someone outside the team can read it: the screen exists
  // so a customer never sees code, paths, ids or secrets, and it is the widget
  // live session that carries this message to them. A job whose ticket has no
  // live session (a member's own ticket) posts to its team as written — the
  // team already sees everything the coder does, so screening there only cost
  // the coder rejected replies it had to rewrite.
  app.post('/jobs/:id/say', async (c) => {
    const r = await authAndMessage(c, c.req.param('id'));
    if ('error' in r) return c.json({ ok: false, error: r.error }, r.status);
    const { job, message } = r;

    const canonicalTaskId = await resolveCanonicalTaskId(job);
    // Nothing awaits between the lookup and the write when there is no
    // session, so none can appear between this decision and the mirror seeing
    // the row (`LiveSessions.find` re-reads what a session opened mid-lookup).
    // A private browser job has no live session (services/beOutboundPrivacy.ts): its text is never screened by, nor
    // sent to, anyone outside its member.
    const session = privateJobAmong(job.id, job.channelId)
      ? null
      : (await liveSessions?.find({ channelId: job.channelId ?? null, canonicalTaskId })) ?? null;

    let safe = message;
    if (session) {
      const outcome = await screen(job, message, 'conversational');
      if (outcome.outcome === 'unavailable') {
        // Screener couldn't render a verdict (platform outage). Transient 503, and
        // crucially NOT a "rephrase" instruction — see SCREENING_UNAVAILABLE_ERROR.
        return c.json({ ok: false, error: SCREENING_UNAVAILABLE_ERROR }, 503);
      }
      if (outcome.outcome === 'blocked') {
        const reason = outcome.reasons.filter(Boolean).join('; ') || 'not safe to share';
        return c.json({
          ok: false,
          error: `Message blocked (${reason}). Remove any code, file paths, identifiers, URLs, or secrets and rephrase in plain language.`,
        }, 422);
      }
      safe = outcome.text;
    }

    const { agentId, agentName } = agentIdentity(job);

    if (job.channelId && agentId) {
      // Agent-backed coding job: the live chat the user is watching renders the
      // AGENT CONVERSATION (not the channel's team chat). Deliver the message
      // there as an assistant turn and emit `agent:message` — the WS bridge
      // broadcasts it into the live chat AND attachLiveCoderMirror forwards it to
      // the widget live session when one is registered, so the widget mirror
      // comes for free (no explicit forward needed here).
      const meta = { senderId: agentId, senderName: agentName };
      const row = channelService.addConversationMessage(job.channelId, 'assistant', safe, meta);
      // Carry the row id so attachLiveCoderMirror keys the widget forward on it
      // (`lc:<id>`) — making the mirror idempotent + collision-free.
      eventBus?.emit('agent:message', job.channelId, { id: row.id, role: 'assistant', content: safe, senderId: agentId, senderName: agentName });
      return c.json({ ok: true, delivered: true });
    }

    // Agent-less job: no agent conversation; write to the channel's team chat
    // and forward to the widget live session explicitly (the chat row id is the
    // stable mirror dedup key) — only to the session the text was screened for.
    let originId: string = randomUUID();
    if (job.channelId) {
      const msg = channelService.addChatMessage(job.channelId, 'agent', agentName, safe);
      originId = msg.id;
      eventBus?.emit('chat:message', job.channelId, msg);
    }
    const forwarded = session && liveSessions
      ? await liveSessions.forward({
          channelId: job.channelId ?? null, canonicalTaskId, kind: 'agent_message', text: safe, originId,
          conversationId: session.conversationId,
        })
      : false;
    return c.json({ ok: true, forwarded });
  });

  // The customer activity feed (status-change gated, short summary).
  app.post('/jobs/:id/milestone', async (c) => {
    const r = await authAndMessage(c, c.req.param('id'));
    if ('error' in r) return c.json({ ok: false, error: r.error }, r.status);
    const { job, message } = r;

    // A private browser job's milestone: its words stay its member's (the team's feed gets the neutral marker from
    // CanonicalTaskApiClient), so they are not sent out for screening either.
    if (privateJobAmong(job.id, job.channelId)) {
      const canonicalTaskId = await resolveCanonicalTaskId(job);
      if (canonicalTaskId) await addActivity(canonicalTaskId, PRIVATE_JOB_PROGRESS, job);
      return c.json({ ok: true });
    }

    const outcome = await screen(job, message, 'status');
    if (outcome.outcome === 'unavailable') {
      return c.json({ ok: false, error: SCREENING_UNAVAILABLE_ERROR }, 503);
    }
    if (outcome.outcome === 'blocked') {
      const reason = outcome.reasons.filter(Boolean).join('; ') || 'not safe to share with the customer';
      return c.json({
        ok: false,
        error: `Update blocked (${reason}). Rewrite it as plain-language progress with no code, file paths, identifiers, URLs, or secrets.`,
      }, 422);
    }
    const canonicalTaskId = await resolveCanonicalTaskId(job);
    if (canonicalTaskId) await addActivity(canonicalTaskId, outcome.text, job);
    return c.json({ ok: true });
  });
}

/**
 * The longest name a person or caller may give a job. Generated names are a
 * handful of words; this bounds what a caller can put in the sidebar row and
 * the job header, for a create and a rename alike.
 */
export const JOB_NAME_MAX_LENGTH = 200;

/**
 * Reads a caller-supplied job name. `name: null` means none was given (absent,
 * null, empty or whitespace only), so the server names the job itself; a
 * non-string or an over-long name is refused rather than silently altered.
 */
export function parseExplicitJobName(raw: unknown): { ok: true; name: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null) return { ok: true, name: null };
  if (typeof raw !== 'string') return { ok: false, error: 'name must be a string' };
  const name = raw.trim();
  if (!name) return { ok: true, name: null };
  if (name.length > JOB_NAME_MAX_LENGTH) {
    return { ok: false, error: `name must be at most ${JOB_NAME_MAX_LENGTH} characters` };
  }
  return { ok: true, name };
}

export function createJobRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const { config, roleService, jobService, todoService, canonicalTaskApi, projectService, worktreeManager, previewManager, prPreviewService, eventBus, channelService, agentEntityService, agentRunner, serverModel, terminalManager, jobLifecycleService, worktreeCleanup, onSetJobStatus, prAuditService, gitCredentialSecret } = deps;
  const api = new Hono<{ Variables: Variables }>();
  const { requireServerPermission, requireJobPermission } = createPermissionHelpers(config, roleService);
  const jobReadyTokenSecret = resolveJobReadyTokenSecret({
    gitCredentialSecret,
    serverToken: config.serverToken,
    staticToken: config.staticToken,
    serverId: config.serverId,
  });
  const taskExecutionContext = todoService
    ? new TaskExecutionContextService(canonicalTaskApi, deps.db, config.dataDir)
    : null;
  const taskReadService = deps.taskReadService ?? (todoService
    ? new WorkspaceTaskReadService(config, canonicalTaskApi, todoService, jobService, eventBus)
    : null);
  // Reads the project's secret VALUES so the status-update gate can scrub
  // them. The server's own service — wherever the edition keeps secrets (the
  // project `.env`, or the encrypted vault) — and a `.env`-backed one only
  // where none was wired. Throws NoProjectFolderError for folderless (e.g.
  // GitHub) projects — callers treat that as "no secret values to scrub".
  const projectSecretsService = deps.projectSecretsService ?? (projectService
    ? new ProjectSecretsService(projectService as ConstructorParameters<typeof ProjectSecretsService>[0], new EnvSecretsStore())
    : null);
  // Every outward screen of a job's words scrubs the same values (agent/sensitiveValues.ts).
  const scrubSources = { projectSecretsService, serverSecretsService: deps.serverSecretsService ?? null, projectService, heldSecrets: deps.heldSecrets ?? null };

  // A private job (it used a member's own browser) reaches anyone else redacted (services/privacy/JobPrivacy.ts).
  const shown = <T extends Job>(c: { get(key: 'userId'): string | null }, jobs: T[]): T[] =>
    deps.jobPrivacy ? jobs.map((j) => deps.jobPrivacy!.forViewer(j, c.get('userId'))) : jobs;

  api.get('/jobs', (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const projectId = c.req.query('tankId');
    const agentId = c.req.query('agentId');
    const active = c.req.query('active') === 'true';
    const includeArchived = c.req.query('includeArchived') === 'true';
    const opts = { includeArchived };

    if (projectId) {
      const jobs = shown(c, jobService.listByProject(projectId, opts));
      return c.json({ success: true, data: active ? jobs.filter(s => s.status !== 'completed') : jobs });
    }
    if (agentId) {
      const jobs = shown(c, jobService.listByAgent(agentId, opts));
      return c.json({ success: true, data: active ? jobs.filter(s => s.status !== 'completed') : jobs });
    }
    const serverId = c.req.query('serverId') || config.serverId;
    // listActive intentionally never includes archived rows — archive removes
    // a job from the active set by definition.
    const jobs = active ? jobService.listActive(serverId) : jobService.listByServer(serverId, opts);
    return c.json({ success: true, data: shown(c, jobs) });
  });

  // Search a project's jobs by chat content. Returns the IDs of jobs whose
  // backing agent conversation contains `q` (case-insensitive substring).
  // Name/objective matching is done client-side (those fields are already in
  // the client); this endpoint covers only the chat content the client cannot
  // see without N+1 fetches. Scoped to the requested project's jobs, i.e. the
  // same set the requester already sees in the sidebar — no extra RBAC gate.
  //
  // ARCHIVED jobs are searched too. Archiving takes a job off the board, not
  // out of existence: the sidebar lists the archive and searches it, and an
  // archived job's chat is where the thing someone is trying to find again
  // usually is. Excluding it here would have left the client's half of the
  // search (name/objective) reaching further than the server's.
  api.get('/jobs/search-chat', (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const projectId = c.req.query('tankId');
    const q = (c.req.query('q') ?? '').trim();
    if (!projectId) return c.json({ success: false, error: 'tankId is required' }, 400);
    if (q.length < 2) return c.json({ success: true, data: [] });

    const jobs = jobService.listByProject(projectId, { includeArchived: true });
    const channelToJob = new Map<string, string>();
    for (const job of jobs) {
      // Another member's private job's conversation is not searched for anyone else.
      if (deps.jobPrivacy && !deps.jobPrivacy.canSee(c.get('userId'), job.id)) continue;
      if (job.channelId) channelToJob.set(job.channelId, job.id);
    }
    const matchedChannels = channelService.searchConversationContent(
      [...channelToJob.keys()],
      q,
    );
    const jobIds = matchedChannels
      .map((ch) => channelToJob.get(ch))
      .filter((id): id is string => !!id);
    return c.json({ success: true, data: jobIds });
  });

  api.post('/jobs/reorder', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    if (!Array.isArray(body.jobIds)) return c.json({ success: false, error: 'jobIds array required' }, 400);
    jobService.reorder(body.jobIds);
    return c.json({ success: true });
  });

  api.get('/jobs/:id', (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const job = jobService.get(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);
    return c.json({ success: true, data: shown(c, [job])[0] });
  });

  api.post('/jobs/:id/ready-for-review', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);

    const job = jobService.get(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);

    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const token = c.req.header('X-RunHQ-Job-Token') ?? body.token;
    const hasScopedJobToken = verifyJobReadyToken(job.id, token, jobReadyTokenSecret);
    if (!hasScopedJobToken) {
      const permErr = requireJobPermission(c, job, 'manage_jobs');
      if (permErr) return c.json({ success: false, error: permErr }, 403);
    }

    if (body.summary !== undefined && typeof body.summary !== 'string') {
      return c.json({ success: false, error: 'summary must be a string' }, 400);
    }

    const summary = (typeof body.summary === 'string' && body.summary.trim())
      ? body.summary.trim().slice(0, 300)
      : 'Ready for review';

    // A deploy audit's job is done when its report is in, not before: a deploy
    // may be waiting on it. Its coder is told so here, where it would stop.
    if (deps.deployService?.auditJobAwaitingReport(job)) {
      return c.json({
        success: false,
        error: 'This job is a deploy audit and its report has not been sent. Write the answer JSON and run `runhq audit report <file>` (see `runhq audit help`); that marks the job done.',
        code: 'audit_report_missing',
      }, 409);
    }

    // A private browser job hands its work back here: its branch goes from its own tree into the project's shared
    // repository, recorded as the job's, so it stays its member's (readable by the team only when shared, acted on by
    // its member alone). Nothing of it goes to GitHub or opens a pull request on its own: that is its member's call.
    const privateJob = deps.jobPrivacy?.holderOfJob(job.id) != null;
    let published: { branch: string } | null = null;
    if (privateJob) {
      try {
        published = (await deps.browserJobs?.publishJobWork?.(job, c.get('userId'), hasScopedJobToken)) ?? null;
      } catch (e) {
        const status = (e as { status?: number }).status === 403 ? 403 : 409;
        return c.json({ success: false, error: e instanceof Error ? e.message : 'The job’s work could not be published.', code: status === 403 ? 'job_private' : 'publish_failed' }, status);
      }
    }

    // A customer ticket's job holds no git credential (gitCredential.ts: an untrusted operator never holds a token
    // that could write anywhere in the repository), so its own `git push` is refused and its branch would never reach
    // GitHub: no pull request, nothing to merge. Its finished branch is published here instead, by the server, before
    // the BE is told the branch is ready — exactly the job's own branch, never forced (WorktreeManager.pushJobBranch).
    const pushOnBehalf = !privateJob && job.untrusted && !!job.gitBranch && !!job.gitWorktreePath && !!worktreeManager
      && !!job.projectId && !!projectService?.get(job.projectId)?.github;
    let pushed: { branch: string } | null = null;
    let pushError: string | null = null;
    if (pushOnBehalf) {
      const project = projectService!.get(job.projectId!);
      const baseBranch = project?.baseBranch ?? project?.github?.defaultBranch ?? null;
      try {
        if (await worktreeManager!.pushJobBranch(job.gitWorktreePath!, job.gitBranch!, baseBranch) === 'pushed') pushed = { branch: job.gitBranch! };
      } catch (err) {
        const detail = err instanceof GitError ? err.stderr.trim() : (err instanceof Error ? err.message : String(err));
        pushError = `RunHQ couldn’t push ${job.gitBranch} to GitHub: ${detail || 'git push failed'}`;
        console.warn(`[Jobs] Push on behalf of job ${job.id} (${job.gitBranch}) failed:`, err);
      }
    }

    // Captured from the BE's PATCH response: it opens (or declines to open) a PR
    // as a side-effect of the done/ready transition and returns WHY. The auto
    // path used to discard this, so a link that silently can't push left the job
    // "done" with no PR and no explanation — the exact reported symptom.
    let prResult: PrOpenResult | null = null;
    if (job.todoId && taskReadService) {
      try {
        const todo = await taskReadService.get(job.todoId, c.get('userId') ?? undefined);
        if (todo?.canonicalTaskId) {
          const projectIdForJob = job.projectId || null;
          const projectForJob = projectIdForJob ? (projectService?.get(projectIdForJob) ?? null) : null;
          const projectNameForJob = projectForJob?.name ?? null;
          // "Ready for review" reports that the work is complete — it is not a
          // request to move the task backwards. Completion is already implied by
          // anything the task has shipped past, so on a merged/deployed ticket
          // (a resumed session signals ready again at the end of its turn) the
          // task keeps the status it has; writing `done` would erase a shipping
          // fact no later deploy can restore. Ordinary tickets below `done`
          // advance exactly as before. There is nobody to confirm a destructive
          // change on this path, and nothing here intends one.
          const readyStatus = isStatusRegression(todo.status, 'done', projectForJob?.deployConfig?.environments ?? [])
            ? todo.status
            : 'done';
          await canonicalTaskApi.updateTask(todo.canonicalTaskId, {
            status: readyStatus,
            readyForReview: true,
            // Which branch is being declared ready. The BE stamps this against
            // the task so GitHub's push webhook — which may only record the
            // branch a beat AFTER this call lands — can still open the pull
            // request ready rather than as a locked draft. Scoped to the branch
            // so a later, different branch on the same ticket can't inherit it.
            // A private job's branch is not on GitHub and is not offered for a pull request (its member's call).
            readyForReviewBranch: privateJob ? null : (job.gitBranch ?? null),
            workspaceProjectId: projectIdForJob,
            workspaceProjectName: projectNameForJob,
          }, { onPrResult: (r) => { prResult = r; } });
        }
      } catch (err) {
        console.warn(`[Jobs] Failed to mark canonical task ready for review for job ${job.id}:`, err);
        return c.json({ success: false, error: 'Failed to mark task ready for review' }, 502);
      }
    }

    // Surface (or clear) a PR-open failure on the job itself, so "done but no PR /
    // no merge button" isn't silent. Only for jobs that genuinely should have
    // opened a PR — an isolated-branch job on a GitHub-linked project — so an
    // ordinary non-GitHub job never gets a spurious warning.
    // A push that failed is the cause of whatever the BE then said ("no pushed commits"), so it is what the job shows.
    const prOpenWarning = pushError ?? prOpenWarningForReadyJob(prResult, {
      isBranchJob: !!job.gitBranch,
      isLinkedProject: !!(job.projectId && projectService?.get(job.projectId)?.github),
    });

    // The coder's declaration names a commit: the one its worktree holds now.
    // Recorded before the status write so the `completed` broadcast carries it.
    // Auto-merge holds the declaration against the PR's head, which is what
    // lets a finished round merge even after the activity monitor re-guesses
    // the job as `working` / `needs_help` while the coder sits at its prompt.
    if (worktreeManager && job.gitWorktreePath && !privateJob) {
      try {
        jobService.recordReadyHead(job.id, await worktreeManager.headSha(job.gitWorktreePath));
      } catch (err) {
        console.warn(`[Jobs] Could not read the declared commit of job ${job.id}:`, err);
      }
    }

    if (onSetJobStatus) {
      onSetJobStatus(job.id, 'completed', summary);
    } else {
      const updated = jobService.updateStatus(job.id, 'completed', { statusSummary: summary, result: summary });
      if (updated) eventBus?.emit('job:change', updated, 'updated');
    }
    // Persist the warning as a separate write: `onSetJobStatus` (the wired path)
    // carries only a summary, and we always write the field — a null clears a
    // stale warning once the link is fixed and the PR opens.
    const withWarning = jobService.updateStatus(job.id, 'completed', { error: prOpenWarning });
    if (withWarning) eventBus?.emit('job:change', withWarning, 'updated');

    const updated = jobService.get(job.id) ?? job;

    // Kick the PR audit off as a DIRECT consequence of the ready signal, rather
    // than leaving it to the deferred job:change → maybeAuditForJob path, which
    // re-reads the job's mutable status when the event is processed. A watchdog
    // can flip that status to needs_help in the gap and the event path would then
    // silently skip the audit. ready-for-review is the authoritative "work is
    // done, please review it" signal, so the audit trigger is anchored to it.
    // Idempotent with the event path via PrAuditService's per-completion dedup.
    // A private job's PR audit would be RunHQ acting on it (and its findings the job's): never.
    if (!privateJob) prAuditService?.auditForReadyJob(updated);

    return c.json({ success: true, data: updated, ...(published ? { published } : {}), ...(pushed ? { pushed } : {}), ...(pushError ? { pushError } : {}) });
  });

  // POST /jobs/:id/publish — its member hands a private job's work back on their own (the job's ⋯ menu): its branch,
  // from its own tree into the project's shared repository, still its member's (services/repo/RepoPrivacy.ts).
  api.post('/jobs/:id/publish', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const job = jobService.get(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);
    if (!deps.jobPrivacy?.holderOfJob(job.id)) return c.json({ success: false, error: 'Only a private browser job’s work is published this way; this job pushes its branch itself.' }, 409);
    try {
      const published = await deps.browserJobs?.publishJobWork?.(job, c.get('userId'), false);
      if (!published) return c.json({ success: false, error: 'This job has no tree of its own to publish from: it was started while Isolate jobs was off, so its work is already in the project’s checkout.' }, 409);
      return c.json({ success: true, data: published });
    } catch (e) {
      const status = (e as { status?: number }).status === 403 ? 403 : 409;
      return c.json({ success: false, error: e instanceof Error ? e.message : 'The job’s work could not be published.', ...(status === 403 ? { code: 'job_private' } : {}) }, status);
    }
  });

  // Resolve a job's worktree branch work-state (from the workspace's own git),
  // used both by the branch-work-state endpoint and the open-pr preflight. Null
  // when the job has no worktree on disk or the manager is unavailable (older
  // shared-checkout jobs), in which case the caller falls back to the BE.
  const resolveBranchWorkState = async (job: { projectId?: string | null; gitWorktreePath?: string | null }) => {
    if (!worktreeManager || !job.gitWorktreePath) return null;
    const workStateProject = job.projectId ? projectService?.get(job.projectId) : null;
    const baseBranch = workStateProject?.baseBranch ?? workStateProject?.github?.defaultBranch ?? null;
    try {
      return await worktreeManager.getBranchWorkState(job.gitWorktreePath, baseBranch);
    } catch (err) {
      console.warn(`[Jobs] Failed to read branch work-state for job:`, err);
      return null;
    }
  };

  api.get('/jobs/:id/branch-work-state', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const job = jobService.get(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);
    const permErr = requireJobPermission(c, jobService?.get(c.req.param('id')), 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const workState = await resolveBranchWorkState(job);
    return c.json({ success: true, data: workState });
  });

  api.post('/jobs/:id/open-pr', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);

    const job = jobService.get(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);

    const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
    const token = c.req.header('X-RunHQ-Job-Token') ?? body.token;
    const hasScopedJobToken = verifyJobReadyToken(job.id, token, jobReadyTokenSecret);
    if (!hasScopedJobToken) {
      const permErr = requireJobPermission(c, job, 'manage_jobs');
      if (permErr) return c.json({ success: false, error: permErr }, 403);
    }

    // Two SEPARATE signals of intent from the confirm dialog:
    //  - `confirmed`     — the user accepted it: push, then open the PR.
    //  - `commitMessage` — and authorized committing the working tree first.
    // Keeping them apart is what stops a push-only confirmation ("Push & open
    // PR", message field hidden) from committing files the user never agreed to
    // commit if the tree goes dirty between their click and this read.
    // Back-compat: an older client bundle only ever sent `commitMessage`, and
    // sent it on both paths — its presence still implies confirmation.
    const commitMessage = typeof body.commitMessage === 'string' ? body.commitMessage.trim() : '';
    const confirmed = body.confirmed === true || commitMessage !== '';

    // Preflight against the workspace's own git so we can answer precisely
    // (instead of relying on GitHub's opaque "no commits" refusal) and, when the
    // user confirmed, commit + push the branch before asking the BE to open the PR.
    const workState = await resolveBranchWorkState(job);
    if (workState) {
      if (!confirmed) {
        // First click — the branch has work that isn't on the remote yet. Tell
        // the client which case it is so it can open the commit-&-push dialog.
        if (workState.classification === 'empty') {
          return c.json({
            success: false,
            code: 'empty',
            workState,
            error: 'No committed work on this branch yet — the agent is still working or waiting on you. Let it finish (or make changes in the Terminal), then open the pull request.',
          }, 200);
        }
        if (workState.classification === 'uncommitted' || workState.classification === 'unpushed') {
          return c.json({
            success: false,
            code: 'needs_push',
            workState,
            error: 'This branch has work that hasn’t been pushed yet.',
          }, 200);
        }
        // 'pushed' → the remote already has the commits; fall through to the BE.
      } else {
        // Confirmed: commit the working tree (if dirty), then push, before the PR.
        try {
          if (workState.classification === 'empty') {
            return c.json({
              success: false,
              code: 'empty',
              workState,
              error: 'There is nothing to commit or push on this branch yet.',
            }, 200);
          }
          // Commit only where AUTHORIZATION (a commit message from the dialog
          // that asked for one) meets FACT (the tree really is dirty right now).
          // Neither alone is enough: keying on `classification` instead would
          // drop the user's confirmed intent when the branch got pushed
          // underneath them and re-classified 'pushed' with a dirty tree, while
          // keying on dirtiness alone would commit files a push-only
          // confirmation never authorized. A clean tree commits nothing, so no
          // empty commits.
          if (commitMessage && workState.uncommittedFiles > 0 && job.gitWorktreePath) {
            await worktreeManager!.commit(job.gitWorktreePath, commitMessage);
          }
          // The job's own branch, by name: whatever the job left checked out (the base, say) is not this PR's.
          if (job.gitWorktreePath && job.gitBranch) {
            await worktreeManager!.pushJobBranch(job.gitWorktreePath, job.gitBranch, null);
          } else if (job.gitWorktreePath) {
            await worktreeManager!.push(job.gitWorktreePath);
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : 'git push failed';
          return c.json({ success: false, error: `Couldn’t commit and push the branch: ${detail}` }, 200);
        }
      }
    }

    if (job.todoId && taskReadService) {
      try {
        const todo = await taskReadService.get(job.todoId, c.get('userId') ?? undefined);
        if (!todo?.canonicalTaskId) {
          return c.json({ success: false, error: 'This task is not linked to a tracked branch, so a pull request can’t be opened.' }, 200);
        }
        const prResult = await canonicalTaskApi.requestPullRequest(todo.canonicalTaskId);
        if (!prResult) {
          // BE accepted the request but returned no outcome — most often the
          // GitHub App isn't configured/installed for this repo.
          return c.json({ success: false, error: 'Couldn’t open a pull request — GitHub isn’t connected for this project.' }, 200);
        }
        // skipped / error — surface the real reason so the UI isn't silent.
        // Tag the "nothing pushed" case with a machine-readable code so the
        // client can react to it even for jobs without an on-disk worktree
        // (where the preflight above couldn't run).
        if (prResult.status === 'skipped') {
          const reason = prResult.reason || 'Couldn’t open a pull request.';
          const isNoCommits = /no\s+(pushed\s+)?commits?/i.test(reason);
          return c.json({ success: false, ...(isNoCommits ? { code: 'no_pushed_commits' } : {}), error: reason }, 200);
        }
        if (prResult.status === 'error') {
          return c.json({ success: false, error: humanizeOpenPrError(prResult.message) }, 200);
        }
        return c.json({ success: true, prNumber: prResult.prNumber, url: prResult.url });
      } catch (err) {
        console.warn(`[Jobs] Failed to open PR for canonical task for job ${job.id}:`, err);
        return c.json({ success: false, error: 'Failed to open pull request' }, 502);
      }
    }

    return c.json({ success: true });
  });

  /** What New job offers for the job's coder, and the caller's last pick (services/coder/newJobCoders.ts). */
  api.get('/coders/new-job', async (c) => {
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    if (!deps.newJobCoders) return c.json({ success: false, error: 'Choosing a coder is not available on this server' }, 503);
    const data: NewJobCoderOptions = await deps.newJobCoders.options(c.get('userId') ?? 'local');
    return c.json({ success: true, data });
  });

  api.post('/jobs', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const body = await c.req.json();
    const projectId = body.projectId || body.tankId;
    if (!projectId) return c.json({ success: false, error: 'projectId is required' }, 400);
    // The job's agent is one of:
    //   - agentId: reference an existing persistent agent_entities row
    //   - agentConfig: an inline agent with no persistent row
    //   - neither, the normal case: nobody picks. The job runs the built-in
    //     coder, built from the deployed templates (WorkflowService.forkForJob),
    //     not any agent on the workspace's Agents list.
    const hasAgentId = typeof body.agentId === 'string' && body.agentId.length > 0;
    // The coder and model picked in New job: which built-in coder the job runs
    // and the model its first conversation starts on. Server-owned past this
    // point — `coderModel` is only ever what a checked pick says.
    delete body.coderModel;
    let coderChoice: NewJobCoderChoice | null = null;
    if (body.coder !== undefined && body.coder !== null) {
      if (hasAgentId || body.agentConfig) {
        return c.json({ success: false, error: 'coder picks the built-in coder; it cannot be combined with agentId or agentConfig' }, 400);
      }
      if (!deps.newJobCoders) return c.json({ success: false, error: 'Choosing a coder is not available on this server' }, 503);
      const parsed = await deps.newJobCoders.parse(body.coder);
      if (!parsed.ok) return c.json({ success: false, error: parsed.error }, 400);
      coderChoice = parsed.choice;
    }
    delete body.coder;
    if (!hasAgentId && !(body.agentConfig && typeof body.agentConfig.name === 'string')) {
      const kind = coderChoice?.kind ?? 'claude';
      body.agentConfig = { name: agentNameForCoder(kind), character: 'bot', runtime: 'peonbot', template: templateForCoder(kind) };
      if (coderChoice?.model) body.coderModel = coderChoice.model;
    }
    body.projectId = projectId;

    // A name the caller chose is authoritative: it is the job's name from
    // the first frame, and neither the seed nor the AI refinement below
    // touches it. An empty or whitespace-only name means "name it for me".
    const explicitName = parseExplicitJobName(body.name);
    if (!explicitName.ok) return c.json({ success: false, error: explicitName.error }, 400);
    if (explicitName.name) body.name = explicitName.name;
    else delete body.name;

    // Auto-set job name (only when the caller named none). Two-phase to keep the create-job HTTP request snappy:
    //   1. SEED synchronously with first-5-words via `seedTitleFromText`.
    //      Sources, in order: backing todo (`${title}: ${description}`) →
    //      QuickTask `body.command`. The seed is what the sidebar shows the
    //      moment the job appears.
    //   2. REFINE asynchronously after the response is sent: hit Claude Haiku
    //      for a smarter label and emit `job:change` 'updated' so the sidebar
    //      swaps the seed for the refined version. See the post-create block
    //      further down for the fire-and-forget call.
    //
    // Without phase (1), QuickTask "+ New Agent" jobs (Ctrl+Shift+J) used to
    // sit on "Session" until the AI call returned (~1–10s). The seed makes
    // the sidebar update instant; the refinement is a polish.
    let titleSeedText: string | null = null;
    let titleProxyContext: ClaudeCallContext = { agentId: body.agentId ?? undefined };
    // Captured so we can derive `untrusted` below — a todo-backed job is
    // untrusted iff its originating todo came from the widget (BE ticket).
    // ONE authoritative read of the task for the whole request. Every later
    // step (assignment event, launch template, task prompt) reuses it: each
    // used to re-fetch it from the BE — five serial round trips of 0.4–0.9 s
    // each, before the client could close its modal.
    const requestUserId = c.get('userId') ?? undefined;
    const createTodo: Todo | null = (body.todoId && todoService)
      ? await taskReadService?.getFromSnapshotOrRemote(body.todoId, requestUserId) ?? null
      : null;
    if (createTodo) {
      const todo = createTodo;
      {
        titleSeedText = todo.description
          ? `${todo.title}: ${todo.description}`
          : todo.title;
        titleProxyContext = {
          taskId: body.todoId,
          taskLabel: todo.title,
          agentId: body.agentId ?? undefined,
        };
      }
    } else if (typeof body.command === 'string' && body.command.trim()) {
      titleSeedText = body.command.trim();
    }
    if (titleSeedText && !explicitName.name) {
      body.name = seedTitleFromText(titleSeedText);
    }
    // Manually-created native jobs (no todo) default to untrusted: false.
    body.untrusted = isUntrustedTodoSource(createTodo?.sourceType);
    // The tool starting the job — named by the caller (Evolve, Analytics…),
    // else the tool that filed its task (Settings › SDK's hand-off): a job
    // for a task a tool filed is that tool's work whoever presses Start.
    body.origin = workOriginOf(body.origin) ?? createTodo?.origin ?? null;

    // Server-owned: the job runs its coder in the Formatted view, as every
    // creator's job does (JobService's default); the caller cannot pick.
    body.coderLaunchMode = DEFAULT_CODER_LAUNCH_MODE;
    // "Use my browser": checked before the job exists, and made its member's to instruct right after its row is,
    // before anything of it (its channel, its record, its terminals) reaches anyone (services/privacy/JobPrivacy.ts).
    const wantsBrowser = body.remoteBrowser === true;
    if (wantsBrowser) {
      if (body.untrusted) return c.json({ success: false, error: 'Jobs from a customer’s ticket never use a member’s browser.' }, 403);
      if (!deps.browserJobs?.canStartBrowserJob(c.get('userId'))) {
        return c.json({ success: false, error: 'Connect your browser first: Account settings › Browser.', code: 'no_browser' }, 409);
      }
    }
    // Starting a task that already has an open job opens that job. Checked here,
    // synchronously right before the insert with no await between, because every
    // concurrent start for the task has already waited on the task read above:
    // a frozen client flushing five queued Start presses made five jobs on one
    // widget ticket. In one tick, check + insert is atomic.
    if (body.todoId) {
      const open = jobService.openJobOfTodo(body.todoId);
      if (open) return c.json({ success: true, data: shown(c, [open])[0] }, 200);
    }
    // A task a browser job works is its member's to start a job on (JobService.create refuses anyone else).
    let job: Job;
    try {
      job = jobService.create(body, config.serverId, c.get('userId') ?? null);
    } catch (e) {
      if (e instanceof JobPrivacyError) return c.json({ success: false, error: e.message, code: 'job_private' }, 403);
      throw e;
    }
    if (wantsBrowser) {
      try {
        await deps.browserJobs!.startBrowserJob(job, c.get('userId'));
      } catch (e) {
        // Never left half-made: a job that was to use its member's browser and does not is no job at all.
        jobService.delete(job.id);
        return c.json({ success: false, error: e instanceof Error ? e.message : 'Could not start a browser job' }, 409);
      }
    }
    // What was started on is what New job opens on next time, for whoever started it.
    if (coderChoice) deps.newJobCoders?.remember(c.get('userId') ?? 'local', coderChoice);

    // Persist the user's task description (body.command) as job.objective
    // so the workflow's $job ctx has an `allTaskDetails` source even when
    // the job isn't backed by a todo. Without this, the default agent
    // template's {{$job.allTaskDetails}} reference would fail to resolve
    // for QuickTaskModal jobs created without "Create as todo task".
    if (typeof body.command === 'string' && body.command.trim()) {
      const objective = body.command.trim();
      const objectiveJob = jobService.updateStatus(job.id, job.status, { objective });
      if (objectiveJob) Object.assign(job, { objective: objectiveJob.objective });
    }

    // Set to true when the agent's workflow has a job-started trigger that
    // takes over execution. Gates legacy paths (jobStartCommand typing,
    // agentRunner.run) so we don't double-run.
    let routedToWorkflow = false;

    // CPU admission queue: a terminal-based agent's resolved `jobStartCommand`
    // (e.g. the claude-code/codex templates that launch `claude` into the PTY)
    // is the real workload for those agents. We create the terminal + run any
    // dev-server command immediately (below), but capture the AGENT launch here
    // and fire it from inside the deferred `startNow` thunk, so it is held just
    // like workflow/design-loop starts when the box is over its CPU threshold.
    let deferredAgentTerminalLaunch: (() => void) | null = null;
    // Serializable twin of `deferredAgentTerminalLaunch`, persisted with the
    // admission-queue descriptor. The live launch writes into a PTY session
    // created for THIS request; that session dies with the process, so restart
    // recovery re-opens one from this spec instead of carrying a dangling id.
    let deferredAgentTerminalSpec: KickoffStartPayload['terminal'] = null;

    // Resolve channel-creation inputs from either the persistent agent
    // entity (existing agent path) or the inline agentConfig (QuickTask
    // "+ New Agent" path).
    const agentEntity = (hasAgentId && agentEntityService)
      ? agentEntityService.get(body.agentId)
      : null;
    if (hasAgentId && !agentEntity) {
      try { jobService.delete(job.id); } catch {}
      return c.json({ success: false, error: 'Agent entity not found' }, 400);
    }

    // Auto-create a backing channel for this job so ModalityServer/ToolAgentChat works
    if (channelService) {
      const agentSource: {
        name: string;
        systemPrompt?: string | null;
        model?: string | null;
        character?: string | null;
        runtime?: string | null;
        config?: any;
        enabledTools?: string[] | null;
        startingCommand?: string | null;
        jobStartCommand?: string | null;
      } = agentEntity
        ? {
            name: agentEntity.name,
            systemPrompt: agentEntity.systemPrompt,
            model: agentEntity.model,
            character: agentEntity.character,
            runtime: agentEntity.runtime,
            config: agentEntity.config,
            enabledTools: agentEntity.enabledTools,
            startingCommand: agentEntity.startingCommand,
            jobStartCommand: agentEntity.jobStartCommand,
          }
        : {
            name: body.agentConfig.name,
            systemPrompt: body.agentConfig.systemPrompt ?? null,
            model: body.agentConfig.model ?? null,
            character: body.agentConfig.character ?? null,
            runtime: body.agentConfig.runtime ?? 'peonbot',
            config: null,
            enabledTools: body.agentConfig.enabledTools ?? null,
            startingCommand: null,
            jobStartCommand: null,
          };

      try {
          const project = projectService?.get(body.projectId);
          const channel = channelService.createFromAgentInput({
            serverId: config.serverId,
            name: agentSource.name,
            systemPrompt: agentSource.systemPrompt ?? undefined,
            model: agentSource.model ?? undefined,
            character: (agentSource.character as any) ?? undefined,
            runtime: (agentSource.runtime as any) ?? 'peonbot',
            config: agentSource.config ?? undefined,
          }, undefined, {
            startupTools: agentSource.enabledTools?.length ? agentSource.enabledTools : ['terminal'],
            startingFolder: project?.startingFolder ?? undefined,
            startingCommand: agentSource.startingCommand ?? undefined,
            jobStartCommand: agentSource.jobStartCommand ?? undefined,
            // A private job's agent is never linked into the team's rooms (where group chat would hand it work).
            autoLink: !wantsBrowser,
          });
          jobService.setChannelId(job.id, channel.id);
          if (wantsBrowser && deps.jobPrivacy) {
            // Its channel is the job's, privately, before anything names it to anyone; and what its terminals run is
            // fixed now, from what it was started with (services/privacy/JobPrivacy.ts bindChannel).
            deps.jobPrivacy.bindChannel(job.id, channel.id, {
              projectId: body.projectId ?? null,
              startupTools: channel.agentConfig?.startupTools ?? ['terminal'],
              startingCommand: channel.agentConfig?.startingCommand ?? null,
              jobStartCommand: channel.agentConfig?.jobStartCommand ?? null,
              startingFolder: channel.agentConfig?.startingFolder ?? null,
            });
          }
          eventBus?.emit('channel:change', channel, 'created');
          const chatCh = channelService.getChatChannel(channel.id);
          if (chatCh) eventBus?.emit('chat-channel:change', chatCh, 'created');
          console.log(`[Jobs] Created backing channel ${channel.id} for job ${job.id}`);

          // Create a dedicated workflow channel for this job so the
          // workflow panel in the UI has a channel to render into.
          try {
            createWorkflowChannel(deps.db, job.id, config.serverId);
            console.log(`[Jobs] Created workflow channel for job ${job.id}`);
          } catch (wfErr: any) {
            console.error(`[Jobs] Failed to create workflow channel for ${job.id}:`, wfErr.message);
          }

          // Fork the agent's master workflow into a per-job copy at
          // creation time so the Graph tab has something to load even
          // if no workflow trigger ever fires for this job. Without
          // this, GET /jobs/:jobId/workflow 404s for jobs that don't
          // have a job-started trigger and the UI hangs at "Loading…".
          // Idempotent — workflowSvc.forkForJob no-ops on second call.
          if (deps.workflowSubsystem) {
            try {
              // When the job has no persistent agent, forkForJob falls back
              // to buildDefaultWorkflow(template) — that's the contract.
              deps.workflowSubsystem.workflowSvc.forkForJob(
                job.id,
                body.agentId ?? null,
                body.agentConfig?.template,
              );
            } catch (forkErr: any) {
              console.error(`[Jobs] Failed to fork workflow for ${job.id}:`, forkErr.message);
            }
          }

          // Workflow takeover: if the agent's master workflow has a
          // job-started trigger, take over execution and skip the legacy
          // paths (jobStartCommand typing, agentRunner.run further down).
          // Without this gating the same job-start would run twice —
          // once via workflow nodes, once via legacy paths — doubling
          // work, credits, and duplicating chat output.
          //
          // Always attempt workflow takeover. Detect the trigger now (set
          // routedToWorkflow so the legacy gates below short-circuit) but
          // DEFER the actual fire to after the task message is persisted
          // to chat. Otherwise the workflow run finishes (~1s) before the
          // task message arrives and the chat shows the agent's reply
          // ABOVE the user's task. If the graph has no job-started
          // trigger, routedToWorkflow stays false and the legacy path runs.
          if (deps.workflowSubsystem) {
            try {
              const jw = deps.workflowSubsystem.workflowSvc.getJobWorkflow(job.id);
              // Only a BUILT pipeline takes over. An unbuilt seed (just a
              // job-started trigger) must NOT — taking over here forces
              // shouldAutoStart=false, skips routeJobKickoff (the design
              // loop), and fires an empty ~18ms seed run, losing the user's
              // goal (regression: a "make daily blog post" job never ran its design loop).
              if (jw && shouldWorkflowTakeOver(jw.definition)) {
                routedToWorkflow = true;
              }
            } catch (err: any) {
              console.error(`[Jobs] Failed to inspect workflow for ${job.id}:`, err.message);
            }
          }

          // Auto-open startup tool instances. A terminal is only created on
          // the legacy POST /jobs path when there's a command that has to run
          // in one — startingCommand, previewStartCommand, or jobStartCommand.
          // Without those, the workflow's Terminal node (or the agent's
          // terminal_* tools) creates the session on demand, so an eager empty
          // terminal would just confuse users — they'd see e.g. an empty
          // "terminal_chat" tab next to the workflow's "terminal_1".
          //
          // The legacy chat-side terminal is given the fixed label
          // `terminal_chat` so it can't accidentally collide with a workflow
          // Terminal node's default `terminal_1`. Two parallel commands typed
          // into the same PTY (one from this path, one from the workflow's
          // resolveOrCreate matching `terminal_1`) was the original "why isn't
          // my workflow `claude` actually running?" footgun.
          // The terminal is created and any dev-server command (plainStartCmd)
          // runs immediately below. The AGENT launch (jobStartCommand) is NOT
          // fired here — it is captured into `deferredAgentTerminalLaunch` and
          // fired from the `startNow` thunk, so the CPU admission queue can hold
          // it under load (see the dispatch block further down).
          const launch = resolveAgentLaunch(channel.id, { channelService, jobService, projectService, jobPrivacy: deps.jobPrivacy });
          const startupTools = launch.agentConfig?.startupTools ?? ['terminal'];
          const agentPath = path.resolve(config.dataDir, 'sessions', channel.id);
          const plainStartCmd = plainStartCommand(launch);
          const pendingJobCmd = launch.agentConfig?.jobStartCommand;
          const needsTerminal = !!(plainStartCmd || pendingJobCmd);

          for (const tool of startupTools) {
            if (tool === 'terminal' && terminalManager && needsTerminal) {
              const cwd = launch.agentConfig?.startingFolder || agentPath;
              if (!fs.existsSync(cwd)) {
                fs.mkdirSync(cwd, { recursive: true });
              }
              const termSessionId = terminalManager.createSession(channel.id, { cwd, jobId: job.id, label: CHAT_TERMINAL_LABEL, source: 'http:job-create' });
              console.log(`[Jobs] Created terminal ${termSessionId} for channel ${channel.id} (job ${job.id})`);
              // Run plain startingCommand (e.g. "npm run dev") — runs on every terminal
              if (plainStartCmd) {
                setTimeout(() => {
                  const cmd = plainStartCmd.replace(/\r?\n/g, '\r');
                  terminalManager.write(termSessionId, cmd + '\r');
                }, 500);
              }

              // Run jobStartCommand with template variable resolution — only on job launch.
              //
              // History note: this was previously gated by `!routedToWorkflow` (commit
              // 1cb49505) on the premise that "a workflow Terminal node connected to the
              // trigger is the user's intended replacement for this command". That premise
              // breaks down because the default `claude-code` / `codex` templates ship a
              // hardcoded `Terminal("claude")` node — so any user who set the legacy
              // jobStartCommand on top of a default agent silently lost their flags.
              // Run it whenever it's configured; users who explicitly set both fields
              // are responsible for the resulting double PTY write. `routedToWorkflow`
              // still suppresses the legacy agentRunner.run below — that one IS a
              // double-agent-loop hazard with no UI for the user to see.
              const jobCmd = pendingJobCmd;
              if (jobCmd) {
                const templateCtx: TemplateContext = {
                  JOB_ID: job.id,
                  AGENT_NAME: { value: agentSource.name, escape: true },
                };
                if (body.todoId && todoService) {
                  const todoForTemplate = createTodo;
                  if (todoForTemplate) {
                    templateCtx.TASK_ID = todoForTemplate.id;
                    templateCtx.TASK_TITLE = { value: todoForTemplate.title, escape: true };
                    if (todoForTemplate.description) {
                      templateCtx.TASK_DESCRIPTION = { value: todoForTemplate.description, escape: true };
                    }
                    if (taskExecutionContext) {
                      templateCtx.ALL_TASK_DETAILS = {
                        value: await taskExecutionContext.buildTaskDetailsBlock(todoForTemplate),
                        escape: true,
                      };
                    }
                  }
                }
                if (project?.startingFolder) {
                  templateCtx.PROJECT_PATH = project.startingFolder;
                }
                const resolvedCmd = resolveCommandTemplate(jobCmd, templateCtx);
                // Delay slightly more if plainStartCmd also ran, so they don't collide
                const delay = plainStartCmd ? 1000 : 500;
                // Capture the launch instead of firing it now. `startNow` (or the
                // release loop, if queued) invokes this; the setTimeout delay then
                // applies relative to actual start, preserving the anti-collision
                // stagger with plainStartCmd.
                const sessionForLaunch = termSessionId;
                deferredAgentTerminalLaunch = () => {
                  setTimeout(() => {
                    const cmd = resolvedCmd.replace(/\r?\n/g, '\r');
                    terminalManager.write(sessionForLaunch, cmd + '\r');
                  }, delay);
                };
                deferredAgentTerminalSpec = { cwd, command: resolvedCmd, delayMs: delay };
              }
              const termSession = terminalManager.getSession(termSessionId);
              eventBus?.emit('instance:created', channel.id, {
                instanceId: termSessionId,
                modalityType: 'terminal',
                label: termSession?.label ?? 'terminal_unknown',
                state: { cwd: termSession?.cwd || agentPath },
              });
            }
          }
      } catch (err: any) {
        console.error(`[Jobs] Failed to create backing channel for ${job.id}:`, err.message);
        // Clean up the orphaned job — a job without a backing channel is unusable
        try { jobService.delete(job.id); } catch {}
        return c.json({ success: false, error: 'Failed to create job channel' }, 500);
      }
    } else {
      // Required services not available — clean up
      try { jobService.delete(job.id); } catch {}
      return c.json({ success: false, error: 'Channel service not available' }, 503);
    }

    // If linked to a todo, update the todo's assignment and set job objective.
    // Captured into `linkedTodo` (outer scope) so the worktree-provisioning
    // block below can read the task's `useWorktree` flag + canonical id without
    // a second fetch.
    let linkedTodo: { canonicalTaskId?: string | null; useWorktree?: boolean } | null = null;
    if (body.todoId && todoService) {
      const todo = createTodo;
      linkedTodo = todo;
      if (todo && todo.canonicalTaskId) {
        // body.agentId may be null for QuickTask jobs — the canonical task
        // is still updated with the jobId, just with no persistent agent.
        const assigned = todoService.assignCanonicalTask(todo.id, body.agentId ?? null, job.id);
        // The assignment is local state over the task just read: announce
        // the merge rather than re-reading the task from the BE.
        if (assigned) {
          eventBus?.emit('todo:change', {
            ...todo,
            assignedAgentId: assigned.assignedAgentId ?? null,
            jobId: assigned.jobId ?? null,
            updatedAt: Math.max(todo.updatedAt, assigned.updatedAt),
          }, 'updated');
        }
      }
      if (todo) {
        jobService.updateStatus(job.id, 'idle', {
          objective: todo.title,
        });
      }
    }

    // The job exists: row, backing channel, assignment. Announce it and
    // answer NOW — the client closes its modal and lists the job on this.
    // The worktree (a `git fetch` + `worktree add`: 1.3–4 s on a large
    // repo), the preview port, the title refinement, the task prompt and
    // the agent launch continue behind the response; each lands on the job
    // as a `job:change` update, exactly as it did while the request waited.
    // As its creator may see it (a private browser job carries its privacy: services/privacy/JobPrivacy.ts).
    const createdJob = deps.jobPrivacy ? deps.jobPrivacy.forViewer(jobService.get(job.id) || job, c.get('userId')) : jobService.get(job.id) || job;
    eventBus?.emit('job:change', createdJob, 'created');
    // Nothing below may touch `c` after this point: capture what it needs.
    const requestUserName = c.get('userName') ?? undefined;
    const requestAuthHeader = c.req.header('Authorization');

    const continueStart = async (): Promise<void> => {
    // Provision an isolated worktree+branch. An explicit `createBranch` is the
    // caller's decision for this run (it mirrors the checkbox the user just
    // saw) and wins in both directions; otherwise fall back to the task's stored
    // opt-in. Always non-fatal: a non-git project or git error leaves the job in
    // the shared checkout.
    let jobChangedBehindTheResponse = false;
    if (shouldProvisionWorktree(body.createBranch, linkedTodo?.useWorktree)) {
      const provisioned = await provisionWorktreeForJob(
        { jobService, projectService, worktreeManager, canonicalTaskExecutionStateService: todoService },
        { jobId: job.id, projectId: body.projectId, canonicalTaskId: linkedTodo?.canonicalTaskId },
      );
      jobChangedBehindTheResponse ||= provisioned;
    }

    // Allocate preview port if requested
    if (body.allocatePreview && previewManager) {
      try {
        const port = await previewManager.allocatePort(job.id);
        const url = previewManager.getPreviewUrl(job.id);
        if (url) jobService.setPreview(job.id, url, port);
        jobChangedBehindTheResponse = true;
      } catch (err: any) {
        console.error(`[Jobs] Failed to allocate preview for ${job.id}:`, err.message);
      }
    }

    // Re-read the job to include any worktree/preview updates, and tell the
    // clients that already list it.
    const updatedJob = jobService.get(job.id) || job;
    if (jobChangedBehindTheResponse) eventBus?.emit('job:change', updatedJob, 'updated');

    // Phase 2 of name auto-set (see seed comment above): fire-and-forget AI
    // refinement. Only worth doing when the seed text is >5 words — otherwise
    // `generateTitleFromDescription` just returns the input verbatim.
    //
    // Race-safety: if the user (or another process) renamed the job while the
    // AI call was in flight, leave their name alone. We detect this by
    // comparing the current name to our seed.
    //
    // Auth: prefer the request's own bearer token. The cached
    // `agentRunner.getLatestAuthToken()` returns the FIRST token in insertion
    // order — on servers where no agent has ever run, that's undefined; on
    // servers where the first cached session has expired, it's a dead token.
    // Either case makes the BE proxy 401, the LLM call fails, and we fall
    // through to the first-5-words word-slice fallback. The current request
    // always has a fresh token (the user just authenticated to make this
    // call), so use it directly.
    const titleAuthHeader = requestAuthHeader;
    const titleAuthToken = titleAuthHeader?.startsWith('Bearer ')
      ? titleAuthHeader.slice(7)
      : agentRunner?.getLatestAuthToken?.();
    const seedName = updatedJob.name;
    if (!explicitName.name && titleSeedText && seedName && titleSeedText.split(/\s+/).filter(Boolean).length > 5) {
      generateTitleFromDescription(titleSeedText, {
        model: serverModel ?? null,
        anthropicApiKey: config.anthropicApiKey,
        authToken: titleAuthToken,
        proxyContext: titleProxyContext,
      }).then(refined => {
        if (!refined || refined === seedName) return;
        const current = jobService.get(job.id);
        if (!current || current.name !== seedName) return;
        const renamed = jobService.rename(job.id, refined);
        if (renamed) eventBus?.emit('job:change', renamed, 'updated');
      }).catch(err => {
        console.warn(`[Jobs] Async title refinement failed for ${job.id}:`, err.message ?? err);
      });
    }

    // Always persist the task message to chat history so the agent has context,
    // but only start the agent loop if autoStartTasks is enabled and the workflow
    // hasn't already taken over (see workflow takeover block above).
    // QuickTask jobs (no agentId) default to autoStart=true — they always
    // intend to run on creation.
    const shouldAutoStart = !routedToWorkflow && (body.agentId && agentEntityService
      ? (agentEntityService.get(body.agentId)?.autoStartTasks ?? true)
      : true);

    // Build the task message content. Prefer the todo (rich task prompt) when
    // a todoId is present; otherwise fall back to body.command (the user's
    // free-form description from QuickTaskModal). May be null when neither is
    // available — the workflow can still fire without a chat seed.
    let content: string | null = null;
    if (body.todoId && todoService && updatedJob.channelId) {
      const todo = createTodo;
      if (todo) {
        content = taskExecutionContext
          ? await taskExecutionContext.buildTaskExecutionPrompt(todo, body.command)
          : `# Task: ${todo.title}\n\n**Task ID:** ${todo.id}`;
      }
    }
    if (!content && typeof body.command === 'string' && body.command.trim()) {
      content = body.command.trim();
    }

    if (updatedJob.channelId) {
      try {
        const senderId = requestUserId || 'system';
        const senderName = requestUserName || 'System';
        const authHeader0 = requestAuthHeader;
        const reqAuthToken = authHeader0?.startsWith('Bearer ') ? authHeader0.slice(7) : undefined;

        // Unbuilt-seed routing (takes precedence over both the legacy
        // runner and fireJobStarted): if the agent's master workflow is
        // just a trigger (the planner-free `general` seed), firing it
        // runs an empty ~28ms no-op and the user's goal never reaches the
        // conversational design loop. Hand the objective to the design
        // loop on the job's channel instead. Built pipelines fall through
        // to the existing fireJobStarted/legacy behavior unchanged.
        // The design loop IS "the AI loop" the per-agent "Auto-start agent
        // on assignment" toggle (`autoStartTasks`) governs — same as the
        // legacy `agentRunner.run` path below, which is already gated on
        // `shouldAutoStart`. When auto-start is OFF the user wants ONLY the
        // task message persisted to chat (+ whatever the channel's terminal
        // jobStartCommand does); NO agent inference. routeJobKickoff has
        // side effects (it STARTS the design loop), so it must not be
        // invoked at all in that case — skip it and fall through to the
        // persist-only branch, exactly as pre-12628559 behaved.
        // The whole dispatch is wrapped in `startNow` so the CPU admission
        // controller can either run it immediately or hold it until the box has
        // headroom. `reqAuthToken` (a captured string) is used instead of
        // re-reading `c.req.header()` here — when this thunk is deferred by the
        // queue it runs after the request has ended, so it must not touch `c`.
        const channelId = updatedJob.channelId;
        const startNow = async (): Promise<void> => {
          // Fire a terminal-based agent's captured jobStartCommand (e.g. launch
          // `claude` into the PTY). Held here with the rest of the start when the
          // job was queued; runs immediately otherwise.
          deferredAgentTerminalLaunch?.();
          const kickoff = shouldAutoStart
            ? await routeJobKickoff({
            jobId: job.id,
            agentEntityId: body.agentId,
            projectId: updatedJob.projectId,
            channelId,
            // `content` is ALREADY the unified objective, computed above:
            // for a todo-backed job it is the rich task-execution prompt
            // (`buildTaskExecutionPrompt(todo, body.command)` — which folds
            // body.command INTO the full task details), and for a QuickTask
            // it is the bare free-form command. Preferring raw body.command
            // here threw the task details away for EVERY UI assignment (the
            // client always sends a generic command like "Proceed with
            // implementation" — TodoView.handleCreateAndAssignTodo), so the
            // agent kicked off with zero task context.
            objective: content,
            userId: senderId,
            userName: senderName,
            authToken: reqAuthToken,
            workflowSvc: deps.workflowSubsystem?.workflowSvc,
            agentConversationService: deps.agentConversationService,
            triggerRouter: deps.workflowSubsystem?.triggerRouter,
            jobService,
            serverId: config.serverId,
            eventBus,
            channelService,
            agentEntityService: deps.agentEntityService,
            projectService,
            db: deps.db,
          })
            : { routedToDesign: false };
          if (kickoff.routedToDesign) {
            // Design loop owns this job's start; it posts into the channel.
            // Do NOT mark 'working' (no workflow run will happen — mirrors
            // agents.ts path-3 which leaves the job idle until the design
            // loop's runCloser spawns a run).
          } else if (shouldAutoStart && agentRunner && content) {
            // agentRunner.run() persists the message, broadcasts it, and starts the agent loop
            agentRunner.run(channelId, content, reqAuthToken, { senderId, senderName }, { jobId: job.id }).catch(err => {
              console.error(`[Jobs] Agent run error for ${job.id}:`, err.message);
            });
            // Immediately mark job as working since agent is starting
            const workingJob = jobService.updateStatus(job.id, 'working');
            if (workingJob) eventBus?.emit('job:change', workingJob, 'updated');
          } else if (routedToWorkflow && channelService && deps.workflowSubsystem) {
            // Workflow took over — persist the user-visible task message FIRST
            // (so it shows above the workflow's system summary), then fire the
            // job-started trigger. Order matters: the workflow run completes
            // quickly and posts its own summary; if we fired the trigger
            // before persisting the task, the summary would land above the
            // user's message in chat. Content is optional here — workflows
            // can be triggered without a chat seed (e.g. cron, manual UI).
            if (content) {
              channelService.addConversationMessage(channelId, 'user', content, { senderId, senderName });
              eventBus?.emit('agent:message', channelId, { role: 'user' as const, content, senderId, senderName });
            }
            // Mark the job as working so the UI reflects the workflow run.
            const workingJob = jobService.updateStatus(job.id, 'working');
            if (workingJob) eventBus?.emit('job:change', workingJob, 'updated');

            // Fire the deferred job-started trigger now. Async — return
            // doesn't wait on workflow completion.
            deps.workflowSubsystem.triggerRouter.fireJobStarted({
              jobId: job.id,
              agentId: body.agentId,
              authToken: reqAuthToken,
              actingUserId: c.get('userId') ?? null,
            }).then(wfRunId => {
              if (wfRunId !== null) {
                console.log(`[Jobs] Workflow job-started trigger fired for ${job.id} (run ${wfRunId})`);
              }
            }).catch(err => {
              console.error(`[Jobs] fireJobStarted failed for ${job.id}:`, err);
            });
          } else if (channelService && content) {
            // No auto-start or no agent runner — persist the message so the agent has task context
            channelService.addConversationMessage(channelId, 'user', content, { senderId, senderName });
            eventBus?.emit('agent:message', channelId, { role: 'user' as const, content, senderId, senderName });
          }
        };

        // Only real, CPU-consuming starts are eligible for queuing: an agent
        // inference/design-loop start (shouldAutoStart), a workflow takeover
        // (routedToWorkflow), or a terminal-agent launch (jobStartCommand). A
        // persist-only assignment (none of these) does no work, so it always
        // runs immediately regardless of CPU pressure.
        const willDoWork = shouldAutoStart || routedToWorkflow || !!deferredAgentTerminalLaunch;
        if (willDoWork && deps.jobAdmissionController) {
          // Durable twin of `startNow` for restart recovery. `routedToWorkflow`
          // is deliberately NOT persisted — the resumer re-inspects the agent's
          // graph, which may have changed while the job waited.
          const resume: QueuedStartDescriptor = {
            kind: KICKOFF_RESUME_KIND,
            payload: {
              agentId: body.agentId ?? null,
              projectId: updatedJob.projectId ?? null,
              channelId,
              objective: content,
              senderId,
              senderName,
              autoStart: shouldAutoStart,
              terminal: deferredAgentTerminalSpec,
            } satisfies KickoffStartPayload,
          };
          await deps.jobAdmissionController.admit(job.id, startNow, { objective: content, resume });
        } else {
          await startNow();
        }
      } catch (err: any) {
        console.error(`[Jobs] Failed to start agent for job ${job.id}:`, err.message);
      }
    }
    };

    void continueStart().catch((err: any) => {
      console.error(`[Jobs] Start of job ${job.id} failed behind the response:`, err?.message ?? err);
    });

    return c.json({ success: true, data: createdJob }, 201);
  });

  api.patch('/jobs/:id', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const permErr = requireJobPermission(c, jobService?.get(c.req.param('id')), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    const parsed = parseExplicitJobName(body.name);
    if (!parsed.ok) return c.json({ success: false, error: parsed.error }, 400);
    if (!parsed.name) return c.json({ success: false, error: 'name is required' }, 400);
    const job = jobService.rename(c.req.param('id'), parsed.name);
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);
    eventBus?.emit('job:change', job, 'updated');
    return c.json({ success: true, data: job });
  });

  /**
   * Re-name the job from what it has been doing lately — the header's
   * regenerate button. Reads the newest turns of the job's conversation (prose
   * only, from the transcript's tail) plus the task it started from, asks the
   * labeling model for a name (utils/generateJobName.ts), and renames the job
   * as PATCH would. Same permission as renaming.
   *
   * 422 when there is nothing to name it from yet (never ran, no task) or no
   * model answered — the name is left as it was.
   */
  api.post('/jobs/:id/name/generate', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const job = jobService.get(c.req.param('id'));
    const permErr = requireJobPermission(c, job, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);

    const transcripts = deps.workflowSubsystem?.jobTranscripts;
    const turns = transcripts
      ? await transcripts.recentTurns(job.id, { limit: JOB_NAME_TURN_LIMIT, maxBytes: JOB_NAME_TRANSCRIPT_BYTES })
      : [];
    const authHeader = c.req.header('Authorization');
    const name = await generateJobName(
      { startedFrom: job.objective ?? null, turns },
      {
        model: serverModel ?? null,
        anthropicApiKey: config.anthropicApiKey,
        authToken: authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : agentRunner?.getLatestAuthToken?.(),
        proxyContext: { agentId: job.agentId ?? undefined, ...(job.todoId ? { taskId: job.todoId } : {}) },
      },
    );
    if (!name) {
      return c.json({
        success: false,
        error: turns.length === 0 && !job.objective ? 'Nothing to name this job from yet' : 'Could not generate a name',
      }, 422);
    }
    const renamed = name === job.name ? job : jobService.rename(job.id, name);
    if (!renamed) return c.json({ success: false, error: 'Job not found' }, 404);
    if (renamed !== job) eventBus?.emit('job:change', renamed, 'updated');
    return c.json({ success: true, data: renamed });
  });

  /**
   * Switch the job's coder — Claude Code ⇄ Codex — in place, keeping the job,
   * its worktree, its branch and its chat. Body: `{ kind: 'claude' | 'codex' }`.
   *
   * The reason it exists: a coder that hits its usage limit mid-ticket used
   * to force a NEW job to carry on with the other coder. See
   * services/coder/switchJobCoder.ts for what a switch does, in order; this
   * route only supplies the machinery — the chat-owned Claude process to
   * close, the job's terminal shells to stop coders under, and the per-kind
   * login check — and maps refusals to statuses.
   *
   * 404 unknown job; 400 bad kind; 409 for every refusal a person can act on
   * (`code`: not_logged_in | active_run | no_coder | already); 503 on a
   * server without the workflow subsystem or the coder-kind resolver.
   */
  api.post('/jobs/:id/coder', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const permErr = requireJobPermission(c, jobService?.get(c.req.param('id')), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const subsystem = deps.workflowSubsystem;
    const coderKinds = deps.coderKinds;
    if (!subsystem || !coderKinds || !channelService) {
      return c.json({ success: false, error: 'Coder switching is not available on this server' }, 503);
    }
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const kind = body.kind;
    if (kind !== 'claude' && kind !== 'codex') {
      return c.json({ success: false, error: '`kind` must be "claude" or "codex"' }, 400);
    }
    const claudeCodeManager = deps.claudeCodeManager;
    const outcome = await switchJobCoder(
      {
        privacy: deps.jobPrivacy ?? NOTHING_PRIVATE,
        jobService,
        channelService,
        workflowSvc: subsystem.workflowSvc,
        runSvc: subsystem.runSvc,
        triggerRouter: subsystem.triggerRouter,
        jobCoderDisposition: (id) => subsystem.jobCoderDisposition(id),
        // Signed in on this server, or sent by the job's project to a coder gateway (no sign-in needed).
        coderReady: (k, job) =>
          coderKinds().some((o) => o.kind === k && o.loggedIn) || !!deps.coderGateways?.launchFor(job.projectId)[k],
        // A Chat-launched job's Claude lives in the chat manager, not a PTY;
        // it holds the transcript until closed (awaited — see the manager).
        // Every chat session that IS this job's coder or shows it, whichever
        // way it came to be: a chat-launched process, a terminal
        // conversation taken over into the chat (launch mode still
        // 'terminal'), a session opened from one of the job's terminal panes,
        // or a read-only MIRROR of the Claude TUI in one of the job's
        // terminals (a terminal-launched job's Formatted view) — which would
        // otherwise outlive the TUI the switch stops and keep the pane on the
        // old coder. Exited ones too: a coder's exited process is kept so its
        // pane can offer Continue, which after a switch would continue the
        // wrong coder. close() forgets each session before its exit fires,
        // so nothing else announces it; the switch does, once the new coder
        // is known (see switchJobCoder).
        closeChatCoder: async (job, reason) => {
          const closed: string[] = [];
          const ownsTerminal = (terminalId: string | null) => !!terminalId && terminalManager?.getSession(terminalId)?.jobId === job.id;
          if (claudeCodeManager && job.channelId) {
            const taskConversation = jobClaudeSessionId(job.todoId ?? job.id);
            for (const s of claudeCodeManager.getSessionsForAgent(job.channelId)) {
              const isTaskProcess = s.kind === 'process' && s.claudeSessionId === taskConversation;
              if (!isTaskProcess && !ownsTerminal(s.terminalId)) continue;
              await claudeCodeManager.close(s.id, reason);
              closed.push(s.id);
            }
          }
          if (deps.codexChatManager && job.channelId) {
            for (const s of deps.codexChatManager.getSessionsForAgent(job.channelId)) {
              if (s.jobId !== job.id && !ownsTerminal(s.terminalId)) continue;
              await deps.codexChatManager.close(s.id, reason);
              closed.push(s.id);
            }
          }
          return closed;
        },
        // The coder TUIs in the job's terminals, found under each shell's pid.
        stopTerminalCoders: terminalManager
          ? (id) => stopJobCoders({
              shellsOf: (jobId) => terminalManager.getSessionsByJob(jobId)
                .flatMap((s) => (s.pty?.pid !== undefined ? [{ sessionId: s.id, pid: s.pty.pid }] : [])),
            }, id)
          : undefined,
        eventBus,
      },
      {
        jobId: c.req.param('id'),
        kind,
        actor: { userId: c.get('userId') ?? 'local', name: c.get('userName') ?? null },
      },
    );
    if (!outcome.ok) {
      return c.json({ success: false, error: outcome.message, code: outcome.code }, outcome.code === 'not_found' ? 404 : outcome.code === 'job_private' ? 403 : 409);
    }
    const { ok: _ok, ...data } = outcome;
    return c.json({ success: true, data });
  });

  // Pin / unpin a job. A pinned job is exempt from every AUTOMATIC removal
  // (the deployed-jobs reaper and the post-deploy fully-merged auto-close) no
  // matter how long it has been done/deployed; explicit End Session / Delete
  // still apply. Same `manage_jobs` gate as rename.
  api.post('/jobs/:id/pin', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const permErr = requireJobPermission(c, jobService?.get(c.req.param('id')), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json().catch(() => ({}));
    if (typeof body?.pinned !== 'boolean') {
      return c.json({ success: false, error: 'pinned must be a boolean' }, 400);
    }
    const job = jobService.setPinned(c.req.param('id'), body.pinned);
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);
    eventBus?.emit('job:change', job, 'updated');
    return c.json({ success: true, data: job });
  });

  // Archive / un-archive a job BY HAND.
  //
  // Archiving used to be automatic-only — the post-deploy fully-merged close and
  // the deployed-jobs reaper wrote `archived_at`, and nothing a user could reach
  // ever cleared it. A job archived by a deploy was therefore gone from every
  // list query for good, while still being the live session of a task that had
  // been reopened. This is the door back, and the hand-archive that pairs with
  // it. Same `manage_jobs` gate as pin/rename.
  //
  // `archived: true` goes through `archiveByUser`, NOT the sweeps' `archive()`:
  // its status and pin guards exist to stop AUTOMATIC removal of a job someone
  // is still using, and have no standing against the user saying to archive it.
  // `archived: false` goes through `unarchiveByUser`, which also keeps the job
  // out of every later automatic archive until someone archives it by hand —
  // otherwise the next deploy of its branch archives it straight back.
  // Both directions are idempotent, so a repeated request (double click, retry)
  // answers with the job as it stands rather than restamping it.
  api.post('/jobs/:id/archive', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const permErr = requireJobPermission(c, jobService?.get(c.req.param('id')), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json().catch(() => ({}));
    if (typeof body?.archived !== 'boolean') {
      return c.json({ success: false, error: 'archived must be a boolean' }, 400);
    }
    const jobId = c.req.param('id');
    if (!jobService.get(jobId)) return c.json({ success: false, error: 'Job not found' }, 404);
    const changed = body.archived
      ? jobService.archiveByUser(jobId, c.get('userId') ?? null)
      : jobService.unarchiveByUser(jobId);
    const job = jobService.get(jobId);
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);
    // No write, no broadcast — the row is already where the caller wants it.
    if (changed) eventBus?.emit('job:change', job, 'updated');
    return c.json({ success: true, data: job });
  });

  // Reassign a job's owner (the user it's grouped under in the sidebar, the
  // drag-to-reassign action). `ownerUserId: null` unassigns the job (drops it
  // into the "System" group). Managing the job: a job is all of its own
  // people's whatever their roles (RoleService JOB_PEOPLE_FLAGS — its
  // terminals, its coder), so naming its owner hands that out. Its own people
  // or "Manage everyone's jobs" only — never any member on a teammate's job.
  api.post('/jobs/:id/owner', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const existing = jobService.get(c.req.param('id'));
    if (!existing) return c.json({ success: false, error: 'Job not found' }, 404);
    const permErr = requireJobPermission(c, existing, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json().catch(() => ({}));
    const ownerUserId = body?.ownerUserId ?? null;
    if (ownerUserId !== null && typeof ownerUserId !== 'string') {
      return c.json({ success: false, error: 'ownerUserId must be a string or null' }, 400);
    }
    const job = jobService.setOwner(c.req.param('id'), ownerUserId);
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);
    eventBus?.emit('job:change', job, 'updated');
    return c.json({ success: true, data: job });
  });

  api.post('/jobs/:id/viewed', (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const job = jobService.get(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);
    return c.json({ success: true, data: job });
  });

  /**
   * Put a message into a job's chat and get its coder to act on it — the same
   * chat-message trigger a person's own message fires, so a coder that is not
   * running is RESUMED rather than the caller being told to press Resume.
   *
   * This is the route behind the assistant's `send_job_message`. Writing into
   * the channel alone would not drive anything (see driveJobMessage), and a
   * direct write into a live coder process only ever worked while one happened
   * to be alive — which is how a finished job's follow-up went nowhere.
   *
   * `dispatched: false` means the coder could not be driven (no coder graph,
   * the server is at its run cap): the message is recorded, the job is put back
   * as it was, and the caller must say so rather than claim it landed.
   */
  api.post('/jobs/:id/message', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const permErr = requireJobPermission(c, jobService?.get(c.req.param('id')), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) return c.json({ success: false, error: '`text` is required' }, 400);

    const sender = resolveSenderInfo(c, body);
    const outcome = await messageJob(deps, {
      jobId: c.req.param('id'),
      instruction: text,
      reopenSummary: 'Reopened by a message in its chat',
      logTag: 'job-message',
      sender: { senderId: sender?.senderId ?? 'system', senderName: sender?.senderName ?? 'RunHQ' },
      actingUserId: c.get('userId'),
    });
    if (isJobMessageRefusal(outcome)) return c.json({ success: false, error: outcome.error, ...(outcome.code ? { code: outcome.code } : {}) }, outcome.status);
    return c.json({ success: true, data: outcome });
  });

  api.post('/jobs/:id/close', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    if (!jobLifecycleService) return c.json({ success: false, error: 'Job lifecycle service not available' }, 503);
    const permErr = requireJobPermission(c, jobService?.get(c.req.param('id')), 'manage_jobs', { stopping: true });
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const jobId = c.req.param('id');
    const jobBefore = jobService.get(jobId);
    if (!jobBefore) return c.json({ success: false, error: 'Job not found' }, 404);

    // Ending a session leaves the worktree alone unless the caller opts in, and
    // even then JobWorktreeCleanup re-derives safety from git and declines when
    // anything could be lost — the flag is a request, never an instruction.
    const closeBody = await c.req.json().catch(() => ({}));
    // Throwing the job's work away is not the "safe direction" the stopping
    // leniency above is for: it needs the full right on the job.
    if (closeBody?.discardWork === true) {
      const discardErr = requireJobPermission(c, jobBefore, 'manage_jobs');
      if (discardErr) return c.json({ success: false, error: discardErr }, 403);
    }
    const actorId = c.get('userId');
    const result = await jobLifecycleService.close(jobId, {
      cleanupWorktree: closeBody?.cleanupWorktree === true,
      discardWork: closeBody?.discardWork === true,
      actor: actorId ? { userId: actorId, name: c.get('userName') ?? null } : undefined,
    });
    if (!result) return c.json({ success: false, error: 'Job not found' }, 404);
    if (result.won === false) {
      return c.json({ success: false, error: 'Job is already being ended' }, 409);
    }

    // Emit todo update if the job was linked to a todo.
    if (jobBefore.todoId && todoService) {
      const todo = await taskReadService?.get(jobBefore.todoId, c.get('userId') ?? undefined) ?? null;
      if (todo) eventBus?.emit('todo:change', todo, 'updated');
    }

    // 207 Multi-Status if any teardown step failed; 200 otherwise.
    if (result.report.totalFailures > 0) {
      const warnings = [
        ...result.report.steps.filter(s => !s.ok),
        ...result.report.jobSteps.filter(s => !s.ok),
      ];
      return c.json({ success: true, data: result.job, worktree: result.report.worktree, warnings }, 207);
    }
    return c.json({ success: true, data: result.job, worktree: result.report.worktree });
  });

  api.delete('/jobs/:id', async (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    if (!jobLifecycleService) return c.json({ success: false, error: 'Job lifecycle service not available' }, 503);
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const jobId = c.req.param('id');
    const jobBefore = jobService.get(jobId);
    if (!jobBefore) return c.json({ success: false, error: 'Job not found' }, 404);

    // Like End session, deleting can take the worktree with it — on request
    // only, and JobWorktreeCleanup re-derives safety from git first. Without
    // it, a finished job's worktree outlives the only row that pointed at it.
    const deleteBody = await c.req.json().catch(() => ({}));
    const deleteActorId = c.get('userId');
    const result = await jobLifecycleService.delete(jobId, {
      cleanupWorktree: deleteBody?.cleanupWorktree === true,
      discardWork: deleteBody?.discardWork === true,
      actor: deleteActorId ? { userId: deleteActorId, name: c.get('userName') ?? null } : undefined,
    });
    if (!result) return c.json({ success: false, error: 'Job not found' }, 404);
    if (result.won === false) {
      return c.json({ success: false, error: 'Job is already being deleted' }, 409);
    }

    // Emit todo update if the job was linked to a todo.
    if (jobBefore.todoId && todoService) {
      const todo = await taskReadService?.get(jobBefore.todoId, c.get('userId') ?? undefined) ?? null;
      if (todo) eventBus?.emit('todo:change', todo, 'updated');
    }

    if (result.report.totalFailures > 0) {
      const warnings = [
        ...result.report.steps.filter(s => !s.ok),
        ...result.report.jobSteps.filter(s => !s.ok),
      ];
      return c.json({ success: true, worktree: result.report.worktree, warnings }, 207);
    }
    return c.json({ success: true, worktree: result.report.worktree });
  });

  // --- Worktree ---

  api.post('/jobs/:id/worktree', async (c) => {
    if (!jobService || !worktreeManager || !projectService) {
      return c.json({ success: false, error: 'Worktree service not available' }, 503);
    }
    const permErr = requireJobPermission(c, jobService?.get(c.req.param('id')), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const job = jobService.get(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);

    const project = projectService.get(job.projectId);
    if (!(project as any)?.projectPath || !(project as any).githubBranch) {
      return c.json({ success: false, error: 'Project has no linked repo' }, 400);
    }

    try {
      const body = await c.req.json().catch(() => ({}));
      const slug = (body.slug || job.name || job.id).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').substring(0, 40);
      const worktree = await worktreeManager.create(slug, (project as any).projectPath, (project as any).githubBranch);
      jobService.setGitBranch(job.id, worktree.branch, worktree.worktreePath);
      const updated = jobService.get(job.id)!;
      eventBus?.emit('job:change', updated, 'updated');
      return c.json({ success: true, data: { job: updated, worktree } });
    } catch (err: any) {
      if (err instanceof JobPrivacyError) return c.json({ success: false, error: err.message, code: 'job_private' }, 403);
      return c.json({ success: false, error: err.message || 'Failed to create worktree' }, 500);
    }
  });

  // Would ending this session be able to clean the worktree up, and if not, why?
  // The dialog asks the SAME guard the close path runs rather than re-deriving
  // "merged" for itself, so the checkbox can never promise something the server
  // then declines (or hide an option the server would have honoured).
  api.get('/jobs/:id/worktree-cleanup', async (c) => {
    if (!jobService || !worktreeCleanup) {
      return c.json({ success: false, error: 'Worktree service not available' }, 503);
    }
    const job = jobService.get(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);
    // Same gate as branch-work-state and the close it informs.
    const permErr = requireJobPermission(c, jobService?.get(c.req.param('id')), 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    return c.json({ success: true, data: await worktreeCleanup.assess(job) });
  });

  // Remove a job's worktree outright — the explicit action, where the caller has
  // already been told what they're discarding. The guarded variant (used when a
  // session ends) is the SAME removal behind JobWorktreeCleanup.removeIfSafe, so
  // the two can't drift: both stop the PR preview, delete the worktree + branch,
  // clear the job's now-dangling pointers and broadcast the change.
  api.delete('/jobs/:id/worktree', async (c) => {
    if (!jobService || !worktreeCleanup) {
      return c.json({ success: false, error: 'Worktree service not available' }, 503);
    }
    const permErr = requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const job = jobService.get(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);
    if (!job.gitWorktreePath) return c.json({ success: false, error: 'Job has no worktree' }, 400);

    const deleteActorId = c.get('userId');
    try {
      await worktreeCleanup.remove(job, deleteActorId ? { userId: deleteActorId, name: c.get('userName') ?? null } : undefined);
      return c.json({ success: true, data: jobService.get(job.id) });
    } catch (err: any) {
      return c.json({ success: false, error: err.message || 'Failed to delete worktree' }, 500);
    }
  });

  api.get('/jobs/:id/diff', async (c) => {
    if (!jobService || !worktreeManager || !projectService) {
      return c.json({ success: false, error: 'Worktree service not available' }, 503);
    }

    const job = jobService.get(c.req.param('id'));
    if (!job?.gitWorktreePath) return c.json({ success: false, error: 'Job has no worktree' }, 400);

    const project = projectService.get(job.projectId);
    if (!(project as any)?.githubBranch) return c.json({ success: false, error: 'Project has no base branch' }, 400);

    try {
      const diff = await worktreeManager.getDiff(job.gitWorktreePath, (project as any).githubBranch);
      const status = await worktreeManager.getStatus(job.gitWorktreePath);
      return c.json({ success: true, data: { diff, status } });
    } catch (err: any) {
      return c.json({ success: false, error: err.message }, 500);
    }
  });

  // --- Preview ---

  api.post('/jobs/:id/preview', async (c) => {
    if (!jobService || !previewManager) {
      return c.json({ success: false, error: 'Preview service not available' }, 503);
    }
    const permErr = requireJobPermission(c, jobService?.get(c.req.param('id')), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const job = jobService.get(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);

    try {
      const port = await previewManager.allocatePort(job.id);
      const url = previewManager.getPreviewUrl(job.id);
      if (url) jobService.setPreview(job.id, url, port);
      const updated = jobService.get(job.id)!;
      eventBus?.emit('job:change', updated, 'updated');
      return c.json({ success: true, data: { job: updated, port, url } });
    } catch (err: any) {
      return c.json({ success: false, error: err.message }, 500);
    }
  });

  api.delete('/jobs/:id/preview', (c) => {
    if (!jobService || !previewManager) {
      return c.json({ success: false, error: 'Preview service not available' }, 503);
    }
    const permErr = requireJobPermission(c, jobService?.get(c.req.param('id')), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    const job = jobService.get(c.req.param('id'));
    if (!job) return c.json({ success: false, error: 'Job not found' }, 404);

    previewManager.releasePort(job.id);
    jobService.setPreview(job.id, null as any, null as any);
    const updated = jobService.get(job.id)!;
    eventBus?.emit('job:change', updated, 'updated');
    return c.json({ success: true, data: updated });
  });

  // --- Conversations ---

  api.get('/jobs/:id/conversations', (c) => {
    if (!jobService) return c.json({ success: false, error: 'Job service not available' }, 503);
    const convs = jobService.getConversations(c.req.param('id'));
    return c.json({ success: true, data: convs });
  });

  // --- /jobs/:id/say + /jobs/:id/milestone (live chat + activity feed) -------
  // Single implementation (the seam above), wired with the job's screening and
  // agent identity. Token-or-manage_jobs auth.
  if (jobService) registerLiveChatPostRoutes(api, {
    jobReadyTokenSecret,
    jobService,
    agentIdentity: (job) => {
      const jobAgentId = (job as { agentId?: string | null }).agentId ?? null;
      const jobAgentName =
        (job as { agentName?: string | null }).agentName ??
        (jobAgentId ? (deps.agentEntityService?.get(jobAgentId)?.name ?? deps.agentService.get(jobAgentId)?.name) : null) ??
        jobAgentId ??
        'agent';
      return { agentId: jobAgentId, agentName: jobAgentName };
    },
    screen: (job, raw, mode) => {
      return screenStatusUpdate(raw, {
        ...jobScrubInputs(job as ScrubbableJob, scrubSources),
        mode,
        model: serverModel ?? null,
        authToken: config.serverToken ?? undefined,
      });
    },
    resolveCanonicalTaskId: async (job) => {
      const todoId = (job as { todoId?: string | null }).todoId ?? null;
      if (!todoId || !taskReadService) return null;
      const todo = await taskReadService.get(todoId);
      return todo?.canonicalTaskId ?? null;
    },
    addActivity: async (canonicalTaskId, text, job) => {
      const jobAgentId = (job as { agentId?: string | null }).agentId ?? null;
      const jobAgentName =
        (job as { agentName?: string | null }).agentName ??
        (jobAgentId ? (deps.agentEntityService?.get(jobAgentId)?.name ?? deps.agentService.get(jobAgentId)?.name) : null) ??
        jobAgentId ??
        null;
      await canonicalTaskApi.addActivity(canonicalTaskId, {
        type: 'agent_update',
        content: text,
        // The job that posted it: what it posted is that job's (a private one's is its member's, services/taskPrivacy.ts).
        metadata: { jobId: (job as { id: string }).id },
        createdByType: 'agent',
        createdById: jobAgentId,
        createdByName: jobAgentName,
      });
    },
    channelService,
    // ServerEventBus.emit is generic; the seam declares the two concrete events
    // it uses. The runtime instance satisfies both — narrow it for the seam.
    eventBus: eventBus as LiveChatPostDeps['eventBus'],
    ...(deps.liveSessions ? { liveSessions: deps.liveSessions } : {}),
    authorize: (c) => requireServerPermission(c, 'manage_jobs'),
  });

  // --- /jobs/:id/deploy/* (`runhq deploy`: the project's deploy environments,
  // and changing one when the job's STARTER may manage the project). Job-token
  // only; never a deploy.
  if (jobService && deps.deployAccess) registerJobDeployRoutes(api, {
    jobReadyTokenSecret,
    jobService,
    projectService: deps.projectService ?? { get: () => null },
    saveDeployEnvironments: deps.saveDeployEnvironments ?? null,
    changeLog: deps.deployEnvironmentChangeLog ?? null,
    deployService: deps.deployService ?? null,
    access: deps.deployAccess,
  });

  // --- /jobs/:id/audit/report (`runhq audit report`: a deploy audit's job
  // answers the deploy runs that wait on it). Job-token only.
  if (jobService && deps.deployService) registerJobAuditRoutes(api, {
    jobReadyTokenSecret,
    jobService,
    deployService: deps.deployService,
  });

  // --- /jobs/:id/preview/tabs (`runhq preview`: the project's Preview tabs,
  // and adding one when the job's STARTER may manage the project). Job-token only.
  if (jobService && projectService && deps.deployAccess) registerJobPreviewRoutes(api, {
    jobReadyTokenSecret,
    jobService,
    projectService,
    emitProjectChange: (project) => eventBus?.emit('project:change', project, 'updated'),
    access: deps.deployAccess,
  });

  return api;
}
