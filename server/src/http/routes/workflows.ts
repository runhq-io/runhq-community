import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import crypto from 'node:crypto';
import { contentDispositionAttachment, DEFAULT_CODER_LAUNCH_MODE, workflowDefinitionSchema, type ClaudeArchiveCursor, type JobCoderDisposition } from '@runhq/server-protocol';
import type { WorkflowService } from '../../workflow/service.js';
import type { WorkflowRunService } from '../../workflow/runService.js';
import type { WorkflowRunEventsStore } from '../../workflow/runEventsStore.js';
import type { TriggerRouter } from '../../workflow/triggerRouter.js';
import type { RoleService } from '../../services/RoleService.js';
import type { JobService } from '../../services/JobService.js';
import type { Config } from '../../config.js';
import { createPermissionHelpers, resolveSenderInfo } from './deps.js';
import type { JobTranscriptService } from '../../services/jobTranscript.js';
import { ARCHIVE_PAGE_BYTES } from '../../services/claudeSessions/transcriptArchive.js';
import type { Variables } from './deps.js';

/**
 * Default page size for GET /runs/:runId/events when no `limit` query is given.
 * 200 events ≈ a typical short workflow run, keeps reconnect-replay payloads
 * small while letting the client decide whether to keep paging.
 */
const RUN_EVENTS_REPLAY_LIMIT_DEFAULT = 200;
/**
 * Hard upper bound for `limit` on GET /runs/:runId/events.
 *
 * Prevents an unbounded query from materializing thousands of rows in one
 * response — clients must page if they need more. Mirrors the approach the
 * surrounding workflow listing endpoints use (`limit` clamped at 200 etc.).
 */
const RUN_EVENTS_REPLAY_LIMIT_MAX = 1000;

export interface WorkflowRoutesDeps {
  /** Jobs only one member may see (services/privacy/JobPrivacy.ts): their runs are theirs alone too. */
  jobPrivacy?: import('../../services/privacy/JobPrivacy.js').JobPrivacy;
  workflowSvc: WorkflowService;
  runSvc: WorkflowRunService;
  /**
   * Append-only event store used by GET /runs/:runId/events for
   * reconnect-replay (M2 canvas) and Operator's `run_inspect` (M5+).
   */
  runEventsStore: WorkflowRunEventsStore;
  /**
   * Job service — used to resolve the run's backing channel for permission
   * gating on GET /runs/:runId/events. Runs themselves don't carry a
   * channelId (see schema.ts: `workflowRuns` only has `jobId`); we resolve
   * `run.jobId → job.channelId` for `view_channel` checks. Headless jobs
   * (cron / job-started without chat surface) have no channelId — those
   * fall back to the server-level `manage_jobs` permission, matching the
   * existing /runs/:runId/steps route's gating model.
   */
  jobService: JobService;
  /**
   * Trigger router — used by POST /jobs/:jobId/workflow/run to manually fire a
   * job's workflow (the "Run" button in the graph editor). Mirrors the manual
   * entry point already used by chat dispatch (`fireManual`), so a button press
   * and a chat "run it now" go through the exact same enqueue path.
   */
  triggerRouter: TriggerRouter;
  /** Role service for RBAC checks on all workflow mutation routes. */
  roleService: RoleService;
  /** Server config — needed to resolve serverId and authMode for RBAC. */
  config: Config;
  /**
   * Is a coder TUI running in one of the job's terminals? A Run must not move a
   * job to Formatted while its terminal still owns the conversation — two
   * processes on one transcript. That job stays in the terminal (the existing
   * hand-off is the way to take it over).
   */
  terminalCoderAlive?: (jobId: string) => boolean;
  /**
   * What a run of the job's workflow will do with its coder — resume or start
   * — decided by the workflow subsystem the way the run decides it. Backs
   * GET /jobs/:jobId/workflow/coder, which the Run control's label reads.
   * Absent in wirings without a subsystem; the route then reports no coder.
   */
  jobCoderDisposition?: (jobId: string) => JobCoderDisposition | null;
  /** A job's past conversation, read from its coder's transcript (services/jobTranscript.ts). */
  jobTranscripts?: Pick<JobTranscriptService, 'read' | 'archive' | 'outline' | 'endsCutOff'>;
  /**
   * Why the job's coder is mid-turn right now, or null (services/jobCoderTurn.ts).
   * A conversation whose turn is running reads on file exactly like one that was
   * cut off, so Resume asks the coder before telling it to go on.
   */
  jobCoderMidTurn?: (jobId: string) => string | null;
  /**
   * Say `instruction` to the job's coder for `actingUserId` the way a person's
   * message reaches it (http/routes/jobMessage.ts `messageJob`): recorded in the
   * job's chat, injected into a live coder or resuming one that is not running.
   * Resolves to the run that carries it, or why none could start.
   */
  messageJobCoder?: (args: { jobId: string; instruction: string; actingUserId: string | null; sender: { senderId: string; senderName: string } }) =>
    Promise<{ runId: string } | { error: string; status: 403 | 404 | 409 | 503; code?: 'job_private' }>;
}

/**
 * What Resume tells a coder whose last turn was cut off: the word a person at
 * the CLI types to have it pick up where it stopped.
 */
export const RESUME_CUT_OFF_TURN_INSTRUCTION = 'resume';

/** A transcript read's cursor from its query: `?anchor=` / `?through=` (a message uuid) or `?before=` (an offset). */
function transcriptCursorOf(anchor: string | undefined, through: string | undefined, before: string | undefined): ClaudeArchiveCursor | null {
  if (anchor) return { anchor };
  if (through) return { through };
  const offset = Number.parseInt(before ?? '', 10);
  return Number.isFinite(offset) && offset >= 0 ? { before: offset } : null;
}

/**
 * Creates a Hono sub-app with all workflow CRUD and run-history routes.
 *
 * Routes use relative paths (no /api prefix) so the caller can mount this
 * sub-app on the auth-protected `api` sub-app in createHttpServer. Auth is
 * enforced by the api sub-app's bearer-token middleware.
 *
 * RBAC is enforced per-route using the project's existing role/permission
 * helpers. Permission matrix:
 *
 * | Route | Permission |
 * |---|---|
 * | GET /agent-entities/:agentId/workflow | view_agent |
 * | PUT /agent-entities/:agentId/workflow | manage_agent |
 * | POST /agent-entities/:agentId/workflow/webhook/:nodeId/rotate | manage_agent |
 * | GET /agent-entities/:agentId/workflow/export | view_agent |
 * | POST /agent-entities/:agentId/workflow/import | manage_agent |
 * | GET /jobs/:jobId/workflow | view_agent on the job |
 * | PUT /jobs/:jobId/workflow | manage_jobs on the job |
 * | POST /jobs/:jobId/workflow/run | manage_jobs on the job |
 * | GET /jobs/:jobId/workflow/coder | view_agent on the job |
 * | GET /jobs/:jobId/workflow/runs | view_agent on the job |
 * | GET /jobs/:jobId/workflow/export | view_agent on the job |
 * | POST /jobs/:jobId/workflow/import | manage_jobs on the job |
 * | GET /jobs/:jobId/transcript | view_agent on the job |
 * | GET /jobs/:jobId/transcript/archive | view_agent on the job |
 * | GET /jobs/:jobId/transcript/outline | view_agent on the job |
 * | GET /runs/:runId/steps | manage_jobs on the run's job — never view_agent: run steps may carry a run's execution context (env vars, file contents) |
 * | GET /runs/:runId/events | view_channel on run's channel (manage_jobs if headless) |
 *
 * "On the job" is `requireJobPermission`: the role check on the job's own
 * channel, where the job adds its grants (RoleService.withJobGrants) — all of
 * it to its own people (owner, starter) whatever their roles, and view_agent
 * (reading it) to members whose roles say "See everyone's jobs" (view_jobs).
 * So view_agent routes are READING a job; anything that changes it, runs it,
 * or reveals what a run executed with is manage_jobs. A job with no channel
 * falls back to the same permission server-wide.
 */

export function createWorkflowRoutes(deps: WorkflowRoutesDeps): Hono<{ Variables: Variables }> {
  const { workflowSvc, runSvc, runEventsStore, jobService, triggerRouter, config, roleService, terminalCoderAlive, jobCoderDisposition, jobTranscripts } = deps;
  const { requireAgentPermission, requireChannelPermission, requireServerPermission, requireJobPermission } =
    createPermissionHelpers(config, roleService);
  const app = new Hono<{ Variables: Variables }>();

  // --- Agent workflow ---

  app.get('/agent-entities/:agentId/workflow', (c) => {
    const agentId = c.req.param('agentId');
    const permErr = requireAgentPermission(c, agentId, 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const wf = workflowSvc.ensureDefaultForAgent(agentId);
    return c.json(wf);
  });

  app.put('/agent-entities/:agentId/workflow', async (c) => {
    const agentId = c.req.param('agentId');
    const permErr = requireAgentPermission(c, agentId, 'manage_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    const parsed = workflowDefinitionSchema.safeParse(body?.definition);
    if (!parsed.success) {
      throw new HTTPException(400, { message: `invalid definition: ${parsed.error.message}` });
    }
    try {
      return c.json(workflowSvc.saveForAgent(agentId, parsed.data));
    } catch (err) {
      throw new HTTPException(400, { message: (err as Error).message });
    }
  });

  // --- Job workflow ---

  app.get('/jobs/:jobId/workflow', (c) => {
    const permErr = requireJobPermission(c, jobService.get(c.req.param('jobId')), 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const jobId = c.req.param('jobId');
    let jw = workflowSvc.getJobWorkflow(jobId);
    if (!jw) {
      // Lazy-fork. A job with an agent always has a forkable workflow (the
      // agent's current master). If the eager fork at POST /jobs / JobCreator
      // didn't land for any reason (race, transient error, request handled by
      // an older build), fork on read so the Graph tab is never permanently
      // stuck at 404. Idempotent — forkForJob no-ops on a second call.
      const job = jobService.get(jobId);
      if (!job) throw new HTTPException(404, { message: 'job not found' });
      if (!job.agentId) {
        // Agent-less QuickTask jobs need the template that POST /jobs carried
        // in body.agentConfig.template; we don't have it at read time. Fall
        // back to the general default so the Graph tab still renders.
        jw = workflowSvc.forkForJob(jobId, null);
      } else {
        jw = workflowSvc.forkForJob(jobId, job.agentId);
      }
    }
    return c.json(jw);
  });

  app.put('/jobs/:jobId/workflow', async (c) => {
    const permErr = requireJobPermission(c, jobService.get(c.req.param('jobId')), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const jobId = c.req.param('jobId');
    const body = await c.req.json();
    const parsed = workflowDefinitionSchema.safeParse(body?.definition);
    if (!parsed.success) {
      throw new HTTPException(400, { message: `invalid definition: ${parsed.error.message}` });
    }
    try {
      return c.json(workflowSvc.saveJobWorkflow(jobId, parsed.data));
    } catch (err) {
      throw new HTTPException(400, { message: (err as Error).message });
    }
  });

  // --- Manual run ---

  /**
   * Manually fire a job's workflow — the "Run" button in a trigger node's
   * properties panel.
   *
   * This is the in-app equivalent of a user typing "run it now" in chat: both
   * land on TriggerRouter.fireManual, which forks the job's current workflow and
   * enqueues a real run. Side effects are real — a publishing pipeline will
   * publish. The client gates this behind an explicit confirmation.
   *
   * Body: optional `{ triggerNodeId }` — the specific trigger node to fire (the
   * node the Run button lives on). When omitted, fireManual falls back to the
   * canonical job-started trigger, then any trigger node.
   *
   * Returns { runId } on success. A request with no resolvable trigger (no
   * triggerNodeId match, or a workflow with no trigger node at all) returns 400
   * rather than silently no-op.
   */
  /**
   * Tell the job's coder to resume when its last turn was cut off (see the run
   * route). Null when that is not this press: the coder holds no conversation
   * to resume, it is working right now, or its last turn finished — the run
   * then goes ahead as it always has.
   */
  const resumeCutOffTurn = async (
    jobId: string,
    actingUserId: string | null,
    sender: { senderId: string; senderName: string } | undefined,
  ): Promise<{ runId: string } | { error: string; status: 403 | 404 | 409 | 503; code?: 'job_private' } | null> => {
    const { jobCoderMidTurn: midTurn, messageJobCoder } = deps;
    if (!jobCoderDisposition || !midTurn || !jobTranscripts || !messageJobCoder) return null;
    if (!jobCoderDisposition(jobId)?.resumes) return null;
    if (midTurn(jobId)) return null;
    if (!(await jobTranscripts.endsCutOff(jobId))) return null;
    console.log(`[workflow-run] job=${jobId}: the coder's last turn was cut off — telling it to resume`);
    return messageJobCoder({
      jobId,
      instruction: RESUME_CUT_OFF_TURN_INSTRUCTION,
      actingUserId,
      sender: { senderId: sender?.senderId ?? 'system', senderName: sender?.senderName ?? 'RunHQ' },
    });
  };

  app.post('/jobs/:jobId/workflow/run', async (c) => {
    const permErr = requireJobPermission(c, jobService.get(c.req.param('jobId')), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const jobId = c.req.param('jobId');
    const job = jobService.get(jobId);
    if (!job) throw new HTTPException(404, { message: 'job not found' });
    // Refuse to start a second run while one is still in flight — mirrors the
    // cron-fire guard (cron-fire.ts). A workflow run has real side effects
    // (publishes, sends), and the per-job engine queue would otherwise stack a
    // duplicate behind the active one. 409 so the client can surface it; the
    // editor's Run button is also disabled while a run is active.
    if (runSvc.hasActiveForJob(jobId)) {
      return c.json(
        { success: false, error: 'A run is already in progress for this job. Wait for it to finish before running again.', code: 'ACTIVE_RUN' },
        409,
      );
    }
    // Body is optional — tolerate an empty/absent payload.
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>));
    const triggerNodeId = typeof body?.triggerNodeId === 'string' ? body.triggerNodeId : undefined;

    // A person's Run starts the coder where every job is read: Formatted. The
    // conversation is the same on both surfaces (pinned session id), so moving
    // is a change of owner, not of history — but only once the terminal has let
    // go: a live TUI keeps the job (and the run's pgrep guard reports it as
    // already running).
    if (job.coderLaunchMode !== DEFAULT_CODER_LAUNCH_MODE && !terminalCoderAlive?.(jobId)) {
      jobService.setCoderLaunchMode(jobId, DEFAULT_CODER_LAUNCH_MODE);
    }
    // Resume on a job whose coder stopped in the middle of a turn — Stop was
    // pressed, a restart killed it mid-tool, a prompt went unanswered — carries
    // the turn on, as a person at the CLI would: by telling the coder to
    // resume. Reattaching alone (the run below, which never re-sends anything
    // into a conversation it resumes) leaves an idle coder in front of
    // half-done work. Only when this press resumes at all (the label's own
    // answer), when nothing is working on the conversation now (a turn in
    // flight reads on file like a cut-off one), and when its transcript says
    // the last turn did not finish (services/conversationCutOff.ts).
    const carryOn = await resumeCutOffTurn(jobId, c.get('userId') ?? null, resolveSenderInfo(c, body));
    if (carryOn) {
      if ('error' in carryOn) return c.json({ success: false, error: carryOn.error, ...(carryOn.code ? { code: carryOn.code } : {}) }, carryOn.status);
      return c.json({ runId: carryOn.runId });
    }
    // agentId mirrors the chat-dispatch manual path: a job's run is forked
    // against its own agent (null for agent-less QuickTask jobs). fireManual
    // forks the job workflow internally, so no definition is passed here.
    const runId = await triggerRouter.fireManual({ jobId, agentId: job.agentId ?? null, triggerNodeId, actingUserId: c.get('userId') ?? null });
    if (!runId) {
      throw new HTTPException(400, {
        message: triggerNodeId
          ? 'trigger node not found in workflow'
          : 'workflow has no trigger node to run',
      });
    }
    return c.json({ runId });
  });

  /**
   * What a Run press will do with the job's coder: `{ coder: null }` when the
   * graph launches none, otherwise `{ coder: { kind, resumes } }` — `resumes`
   * true when the run continues the conversation the coder already holds.
   * This is the run's own start-or-resume decision made ahead of time, so a
   * control labelled "Resume" on it never starts the ticket over.
   */
  app.get('/jobs/:jobId/workflow/coder', (c) => {
    const permErr = requireJobPermission(c, jobService.get(c.req.param('jobId')), 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const jobId = c.req.param('jobId');
    if (!jobService.get(jobId)) throw new HTTPException(404, { message: 'job not found' });
    return c.json({ coder: jobCoderDisposition?.(jobId) ?? null });
  });

  // --- The job's past conversation ---
  //
  // Read-only, from the coder's own transcript, for a job with no live session
  // to show it in (services/jobTranscript.ts). Reading a job is `view_agent` on
  // its channel — which its own people always hold, and "See everyone's jobs"
  // gives everyone else (RoleService.withJobGrants).

  /** The conversation's newest part: `{ coder, events }`, or `{ coder: null }` when the job's coder holds none on disk. */
  app.get('/jobs/:jobId/transcript', async (c) => {
    const job = jobService.get(c.req.param('jobId'));
    if (!job) throw new HTTPException(404, { message: 'job not found' });
    const permErr = requireJobPermission(c, job, 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    if (deps.jobPrivacy && !deps.jobPrivacy.canSee(c.get('userId'), job.id)) return c.json({ success: false, error: 'Permission denied', code: 'job_private' }, 403);
    const transcript = jobTranscripts ? await jobTranscripts.read(job.id) : { found: false as const };
    if (!transcript.found) return c.json({ success: true, coder: null, events: [] });
    return c.json({ success: true, coder: transcript.coder, sessionId: transcript.sessionId, events: transcript.events });
  });

  /** The conversation before what was read, a page at a time: `?anchor=` / `?through=` (a message uuid) or `?before=` (an offset). */
  app.get('/jobs/:jobId/transcript/archive', (c) => {
    const job = jobService.get(c.req.param('jobId'));
    if (!job) throw new HTTPException(404, { message: 'job not found' });
    const permErr = requireJobPermission(c, job, 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    if (deps.jobPrivacy && !deps.jobPrivacy.canSee(c.get('userId'), job.id)) return c.json({ success: false, error: 'Permission denied', code: 'job_private' }, 403);
    const cursor = transcriptCursorOf(c.req.query('anchor'), c.req.query('through'), c.req.query('before'));
    if (!cursor) return c.json({ success: false, error: 'An archive read needs a message or an offset to read back from' }, 400);
    const read = jobTranscripts?.archive(job.id, cursor, ARCHIVE_PAGE_BYTES) ?? { kind: 'unavailable' as const };
    if (read.kind === 'unavailable') return c.json({ success: false, unavailable: true, error: 'The earlier conversation is not on file' });
    return c.json({ success: true, events: read.page.events, earlier: read.page.earlier });
  });

  /** The person's messages from before a cursor (as for `/archive`), for the chat view's jump rail (services/conversationOutline). */
  app.get('/jobs/:jobId/transcript/outline', async (c) => {
    const job = jobService.get(c.req.param('jobId'));
    if (!job) throw new HTTPException(404, { message: 'job not found' });
    const permErr = requireJobPermission(c, job, 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    if (deps.jobPrivacy && !deps.jobPrivacy.canSee(c.get('userId'), job.id)) return c.json({ success: false, error: 'Permission denied', code: 'job_private' }, 403);
    const cursor = transcriptCursorOf(c.req.query('anchor'), c.req.query('through'), c.req.query('before'));
    if (!cursor) return c.json({ success: false, error: 'An outline read needs a message or an offset to read back from' }, 400);
    const read = jobTranscripts ? await jobTranscripts.outline(job.id, cursor) : { kind: 'unavailable' as const };
    if (read.kind === 'unavailable') return c.json({ success: false, unavailable: true, error: 'The earlier conversation is not on file' });
    return c.json({ success: true, entries: read.entries });
  });

  // --- Runs ---

  app.get('/jobs/:jobId/workflow/runs', (c) => {
    const permErr = requireJobPermission(c, jobService.get(c.req.param('jobId')), 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const jobId = c.req.param('jobId');
    const limit = Math.min(Number(c.req.query('limit') ?? 50), 200);
    return c.json(runSvc.listForJob(jobId, { limit }));
  });

  // --- Import / Export ---

  /**
   * Sanitize an imported workflow definition:
   * Any webhook trigger node gets a freshly generated secretToken so that
   * secrets from a foreign server never survive an import.
   */
  function sanitizeImportedDefinition(def: unknown): unknown {
    if (!def || typeof def !== 'object' || !('nodes' in def) || !Array.isArray((def as any).nodes)) {
      return def;
    }
    const nodes = (def as any).nodes.map((n: any) => {
      if (n?.type === 'trigger' && n?.data?.kind === 'webhook') {
        return { ...n, data: { ...n.data, secretToken: crypto.randomBytes(32).toString('hex') } };
      }
      return n;
    });
    return { ...(def as object), nodes };
  }

  app.get('/agent-entities/:agentId/workflow/export', (c) => {
    const agentId = c.req.param('agentId');
    const permErr = requireAgentPermission(c, agentId, 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const wf = workflowSvc.ensureDefaultForAgent(agentId);
    return c.json(
      { schemaVersion: 1, exportedAt: new Date().toISOString(), definition: wf.definition },
      200,
      {
        'content-type': 'application/json',
        'content-disposition': contentDispositionAttachment(`agent-${agentId}-workflow.json`),
      },
    );
  });

  app.post('/agent-entities/:agentId/workflow/import', async (c) => {
    const agentId = c.req.param('agentId');
    const permErr = requireAgentPermission(c, agentId, 'manage_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const body = await c.req.json();
    if (body?.schemaVersion !== 1) {
      throw new HTTPException(400, { message: 'unsupported schemaVersion (expected 1)' });
    }
    const sanitized = sanitizeImportedDefinition(body.definition);
    const parsed = workflowDefinitionSchema.safeParse(sanitized);
    if (!parsed.success) {
      throw new HTTPException(400, { message: `invalid definition: ${parsed.error.message}` });
    }
    try {
      return c.json(workflowSvc.saveForAgent(agentId, parsed.data));
    } catch (err) {
      throw new HTTPException(400, { message: (err as Error).message });
    }
  });

  app.get('/jobs/:jobId/workflow/export', (c) => {
    const permErr = requireJobPermission(c, jobService.get(c.req.param('jobId')), 'view_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const jobId = c.req.param('jobId');
    const jw = workflowSvc.getJobWorkflow(jobId);
    if (!jw) throw new HTTPException(404, { message: 'job workflow not yet forked' });
    return c.json(
      { schemaVersion: 1, exportedAt: new Date().toISOString(), definition: jw.definition },
      200,
      {
        'content-type': 'application/json',
        'content-disposition': contentDispositionAttachment(`job-${jobId}-workflow.json`),
      },
    );
  });

  app.post('/jobs/:jobId/workflow/import', async (c) => {
    const permErr = requireJobPermission(c, jobService.get(c.req.param('jobId')), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const jobId = c.req.param('jobId');
    const body = await c.req.json();
    if (body?.schemaVersion !== 1) {
      throw new HTTPException(400, { message: 'unsupported schemaVersion (expected 1)' });
    }
    const sanitized = sanitizeImportedDefinition(body.definition);
    const parsed = workflowDefinitionSchema.safeParse(sanitized);
    if (!parsed.success) {
      throw new HTTPException(400, { message: `invalid definition: ${parsed.error.message}` });
    }
    try {
      return c.json(workflowSvc.saveJobWorkflow(jobId, parsed.data));
    } catch (err) {
      throw new HTTPException(400, { message: (err as Error).message });
    }
  });

  // --- Webhook secret rotation ---

  app.post('/agent-entities/:agentId/workflow/webhook/:nodeId/rotate', (c) => {
    const agentId = c.req.param('agentId');
    const permErr = requireAgentPermission(c, agentId, 'manage_agent');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    const nodeId = c.req.param('nodeId');
    const wf = workflowSvc.ensureDefaultForAgent(agentId);
    const target = wf.definition.nodes.find(
      n =>
        n.id === nodeId &&
        n.type === 'trigger' &&
        (n.data as { kind: string }).kind === 'webhook',
    );
    if (!target) {
      throw new HTTPException(404, { message: 'webhook trigger node not found' });
    }
    const newToken = crypto.randomBytes(32).toString('hex'); // 64-char hex = 256 bits
    const newDef = {
      ...wf.definition,
      nodes: wf.definition.nodes.map(n =>
        n.id === nodeId
          ? { ...n, data: { ...(n.data as object), secretToken: newToken } }
          : n,
      ),
    };
    return c.json(workflowSvc.saveForAgent(agentId, newDef as any));
  });

  // --- Steps ---

  app.get('/runs/:runId/steps', (c) => {
    // Run steps may contain sensitive execution context (env vars, file contents, etc.): acting on the job's level —
    // its own people, or `manage_jobs` — never merely reading it ("See everyone's jobs" does not reach them).
    const runId = c.req.param('runId');
    const run = runSvc.get(runId);
    if (!run) throw new HTTPException(404, { message: 'run not found' });
    const permErr = requireJobPermission(c, jobService.get(run.jobId), 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);
    if (deps.jobPrivacy && !deps.jobPrivacy.canSee(c.get('userId'), run.jobId)) return c.json({ success: false, error: 'Permission denied', code: 'job_private' }, 403);
    return c.json(runSvc.listSteps(runId));
  });

  // --- Run events (replay) ---
  //
  // Used by:
  //   - M2 canvas reconnect-replay: client subscribes via WS, replays missed
  //     events via this endpoint when it sees a seq gap.
  //   - Operator's `run_inspect` tool (M5+): paginated read of an entire run.
  //
  // Permissioning: when the run's job has a backing channel, gate on
  // `view_channel` for that channel. Headless workflow runs (cron-fired with
  // no chat surface — `job.channelId` is null) fall back to the server-level
  // `manage_jobs` permission so admins can still inspect them. This mirrors
  // the existing /runs/:runId/steps route's "manage_jobs" model for the
  // headless case while letting any chat-channel viewer replay events for
  // their own runs (the M2 canvas use case).
  app.get('/runs/:runId/events', (c) => {
    const runId = c.req.param('runId');
    const run = runSvc.get(runId);
    if (!run) throw new HTTPException(404, { message: 'run not found' });

    const job = jobService.get(run.jobId);
    if (deps.jobPrivacy && !deps.jobPrivacy.canSee(c.get('userId'), run.jobId)) return c.json({ success: false, error: 'Permission denied', code: 'job_private' }, 403);
    if (!job) {
      // Run row exists but its parent job has been hard-deleted. Treat as 404
      // for the caller — there is no permission we can resolve for an orphan.
      throw new HTTPException(404, { message: 'run not found' });
    }

    const permErr = job.channelId
      ? requireChannelPermission(c, job.channelId, 'view_channel')
      : requireServerPermission(c, 'manage_jobs');
    if (permErr) return c.json({ success: false, error: permErr }, 403);

    // Parse + clamp afterSeq: numeric, defaults to 0 (replay from beginning).
    // Negative or NaN inputs collapse to 0 — `seq > -1` is still well-defined
    // and just behaves like 0, but we normalize here so the response shape is
    // predictable.
    const afterSeqRaw = Number.parseInt(c.req.query('afterSeq') ?? '0', 10);
    const afterSeq = Number.isFinite(afterSeqRaw) && afterSeqRaw > 0 ? afterSeqRaw : 0;

    // Parse + clamp limit: defaults to RUN_EVENTS_REPLAY_LIMIT_DEFAULT (200),
    // clamped into [1, RUN_EVENTS_REPLAY_LIMIT_MAX]. NaN / non-numeric inputs
    // fall back to the default.
    const limitRaw = Number.parseInt(c.req.query('limit') ?? String(RUN_EVENTS_REPLAY_LIMIT_DEFAULT), 10);
    const limit = Math.min(
      Math.max(1, Number.isFinite(limitRaw) ? limitRaw : RUN_EVENTS_REPLAY_LIMIT_DEFAULT),
      RUN_EVENTS_REPLAY_LIMIT_MAX,
    );

    const events = runEventsStore.readAfterSeq(runId, afterSeq, limit);
    return c.json({ events });
  });

  return app;
}
