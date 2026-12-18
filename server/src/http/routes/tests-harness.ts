import { Hono } from 'hono';
import type { Context } from 'hono';
import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { RouteDeps, Variables } from './deps.js';
import { createWorkflowChannel } from '../../workflow/channelBackfill.js';
import { routeJobKickoff } from '../../workflow/jobKickoff.js';
import { isUnbuiltSeed, formatFullTopology } from '../../workflow/modifyWorkflow.js';
import { runHarnessCase, type HarnessRunResult } from './harness/runCase.js';
import { persistHarnessRun, listHarnessRuns, getHarnessRun } from './harness/runStore.js';
import { evaluateOutcome } from './harness/evaluateOutcome.js';
import type { RunCasePorts } from './harness/ports.js';
import { ids } from '@runhq/server-shared';

/**
 * Super-admin /tests harness.
 *
 * The whole point of this module is to STOP mocking the agent path. The user
 * (via the UI) and Claude (programmatically) hit the SAME endpoint, fire a
 * prompt, and watch the agent construct its workflow graph LIVE — driven by
 * the EXACT real job-creation path `POST /api/jobs` uses for a QuickTask:
 * `jobService.create({ command, projectId, agentConfig })` → persist
 * objective → backing channel → workflow channel → fork → the VERBATIM
 * `routeJobKickoff(...)` arg object from jobs.ts. If the real product path is
 * broken, this is broken too — that is the entire purpose.
 */

const TEST_PROJECT_NAME = '__tests-harness__';

export interface TestPreset {
  id: string;
  label: string;
  prompt: string;
}

/** The 3 canonical prompts the harness ships with. */
export const TEST_PRESETS: TestPreset[] = [
  {
    id: 'blog',
    label: 'Daily blog → WordPress',
    prompt: 'make me a daily blog post about RunHQ and publish it to WordPress',
  },
  {
    id: 'claude-worktree',
    label: 'Claude Code in a worktree + review + rework',
    prompt:
      'use claude code with --dangerously-skip-permissions in a git worktree to build a hello-world app, then let me review and rework before merging',
  },
  {
    id: 'cat',
    label: 'Daily AI cat image → X',
    prompt: 'every morning generate an AI cat image and post it to X/Twitter',
  },
];

/**
 * A harness case = a prompt PLUS the written contract the AI judge scores
 * against PLUS the deterministic interaction script the driver replays
 * (answers fed to successive `ask_user` calls). Prompts + expected outcomes
 * are the same ones encoded in the live tests (quickTaskDesign /
 * clarificationPolicy / multiTurnGraphEvolution) so the page and the test
 * suite agree.
 */
export interface HarnessCase {
  id: string;
  label: string;
  prompt: string;
  /** Plain-English description of a correct result. The AI judge sees this. */
  expectedOutcome: string;
  /** Cheap structural pre-check before the AI judge (node types present). */
  expectNodeTypes: string[];
  /** Replies fed to successive ask_user calls, in order. May be empty. */
  askUserAnswers: string[];
}

export const HARNESS_CASES: HarnessCase[] = [
  {
    id: 'blog',
    label: 'Daily blog → WordPress (concrete)',
    prompt: 'make me a daily blog post about RunHQ and publish it to WordPress',
    expectedOutcome:
      'A multi-node executable graph: at least one trigger (a daily cron, ' +
      'and optionally a job-started trigger), a chat node that generates the ' +
      'blog post content, and an http (or terminal) node that publishes it to ' +
      'WordPress, terminating at an end node. The WordPress publish node must ' +
      'reference any required token as a `{{secret.NAME}}` Secret Variable ' +
      'rather than blocking the build, and the agent tells the user (in chat) ' +
      'to add that named Secret Variable. No "planner"/"dispatcher" chat node.',
    expectNodeTypes: ['trigger', 'chat'],
    askUserAnswers: [],
  },
  {
    id: 'vague-blog',
    label: 'Vague: "make daily blog posts" (ask then build)',
    prompt: 'make daily blog posts',
    expectedOutcome:
      'For a vague prompt the agent SHOULD ask a single bundled `ask_user` ' +
      'with structured `questions[]` (rendered as a wizard) covering the ' +
      'consequential uncertainties (destination, schedule, status). After ' +
      'the user answers, the agent MUST then build a complete pipeline ' +
      '(cron + job-started trigger → chat generate → publish or file-save → ' +
      'end). Either ask-first-then-build OR build-immediately with safe ' +
      'defaults is acceptable; what is NOT acceptable is ending without a ' +
      'built graph, or mixing ask_user + modify_workflow in the same turn.',
    expectNodeTypes: ['trigger', 'chat'],
    askUserAnswers: [
      'Post it to WordPress — I will add the URL and a Secret Variable for the token.',
    ],
  },
  {
    id: 'cat',
    label: 'Daily AI cat image → X/Twitter',
    prompt: 'every morning generate an AI cat image and post it to X/Twitter',
    expectedOutcome:
      'A graph with a daily cron trigger → a node that generates an AI cat ' +
      'image (chat or http) → an http (or terminal) node that posts it to ' +
      'X/Twitter → end. The X/Twitter posting node references its token as a ' +
      '`{{secret.NAME}}` Secret Variable; the build is not blocked on it.',
    expectNodeTypes: ['trigger', 'chat'],
    askUserAnswers: [],
  },
  {
    id: 'wp-blog',
    label: 'Daily WordPress blog (structured creds + post-build refine)',
    prompt: 'make daily wordpress blog articles',
    expectedOutcome:
      'A graph: cron + job-started triggers → a chat node that generates the ' +
      'article → an http node that publishes to WordPress → end. The http node ' +
      'references any required token as a `{{secret.NAME}}` Secret Variable in ' +
      'its url/headers/body (NO inlined secrets; the url is a syntactically ' +
      'valid placeholder), and the agent tells the user to add that named ' +
      'Secret Variable. After building, the agent asks ONE focused batch of ' +
      'consequential refinement questions (schedule/cadence/topic/publish-' +
      'state) with options — it does not silently assume nothing, and it does ' +
      'not ask before building.',
    expectNodeTypes: ['trigger', 'chat'],
    askUserAnswers: ['Daily at 8am ET, weekdays only, keep as draft, tech topics.'],
  },
];

/**
 * Server-side super-admin gate. Reuses RoleService's canonical global-admin
 * projection (`computeAdminSet` — the set of userIds holding a role with the
 * `administrator` permission flag, the same set the BE admin mirror uses).
 * No new role/auth concept is introduced.
 *
 * Returns a Response to send (401 no user / 403 not admin) or `null` when the
 * caller is a super-admin and the handler may proceed.
 */
export function requireSuperAdmin(
  c: { get(key: 'userId'): string | null; get(key: 'isOwner'): boolean; json: (body: unknown, status: number) => Response },
  deps: Pick<RouteDeps, 'config' | 'roleService'>,
): Response | null {
  // Local dev / no-auth servers: the cloud owner is implicitly super-admin.
  if (deps.config.authMode === 'none') return null;

  const userId = c.get('userId');
  if (!userId) {
    return c.json({ success: false, error: 'Authentication required' }, 401);
  }

  // The cloud owner is always a super-admin (mirrors how owner bypasses
  // every other RoleService permission check across the routes).
  if (c.get('isOwner') === true) return null;

  const adminSet = deps.roleService.computeAdminSet(deps.config.serverId);
  if (!adminSet.has(userId)) {
    return c.json({ success: false, error: 'Super-admin only' }, 403);
  }
  return null;
}

/**
 * Get-or-create the dedicated test project via the existing ProjectService
 * (never a raw insert — reuse the real abstraction, like every other project).
 */
function getOrCreateTestProject(deps: RouteDeps): { id: string } {
  const projectService = deps.projectService;
  if (!projectService) throw new Error('Project service not available');
  const existing = projectService
    .list(deps.config.serverId)
    .find((p) => p.name === TEST_PROJECT_NAME);
  if (existing) return existing;
  return projectService.create({
    serverId: deps.config.serverId,
    name: TEST_PROJECT_NAME,
  } as Parameters<typeof projectService.create>[0]);
}

/**
 * Module-scope run store for async harness-case runs. A `POST
 * /tests/run-case` kicks `runHarnessCase` off in the background and returns a
 * `runId`; the client polls `GET /tests/run-status/:runId`. Module scope
 * (not request scope) so the status survives across the separate polling
 * requests. Bounded only by super-admin usage — never user-facing.
 */
const HARNESS_RUNS = new Map<
  string,
  { status: 'running' | 'done' | 'error'; result?: HarnessRunResult; error?: string }
>();

/**
 * The VERBATIM real product job-creation path a QuickTask "+ New Agent" run
 * uses (jobs.ts ~line 493): real `jobService.create({command,projectId,
 * agentConfig})` → persist objective → backing channel → workflow channel →
 * fork → the EXACT `routeJobKickoff(...)` arg object jobs.ts builds. Factored
 * out so BOTH `POST /tests/run` and `POST /tests/run-case` drive the
 * identical path with zero logic duplication. If the real product path is
 * broken, this is broken too — that is the entire point of the harness.
 */
export async function startHarnessJob(
  prompt: string,
  deps: RouteDeps,
  c: Context<{ Variables: Variables }>,
): Promise<{ jobId: string; channelId: string; routedToDesign: boolean }> {
  const { config, jobService, channelService, eventBus } = deps;
  if (!jobService) throw new Error('Job service not available');
  if (!channelService) throw new Error('Channel service not available');

  const project = getOrCreateTestProject(deps);

  // Mirror jobs.ts QuickTask ("+ New Agent", no agentId) verbatim:
  // jobService.create({ command, projectId, agentConfig }, config.serverId).
  const job = jobService.create(
    {
      command: prompt,
      projectId: project.id,
      agentConfig: { name: 'tests-harness', runtime: 'peonbot' },
    } as Parameters<typeof jobService.create>[0],
    config.serverId,
  );

  // Persist the user's task as job.objective exactly as jobs.ts does so
  // {{$job.allTaskDetails}} resolves on the designed pipeline.
  const objectiveJob = jobService.updateStatus(job.id, job.status, { objective: prompt });
  if (objectiveJob) Object.assign(job, { objective: objectiveJob.objective });

  // Backing channel for the job so ModalityServer/ToolAgentChat + the live
  // Graph canvas have a channel to render into (same as jobs.ts QuickTask).
  const channel = channelService.createFromAgentInput(
    {
      serverId: config.serverId,
      name: 'tests-harness',
      runtime: 'peonbot',
    },
    undefined,
    { startupTools: ['terminal'] },
  );
  jobService.setChannelId(job.id, channel.id);
  eventBus?.emit('channel:change', channel, 'created');
  const chatCh = channelService.getChatChannel(channel.id);
  if (chatCh) eventBus?.emit('chat-channel:change', chatCh, 'created');

  // Dedicated workflow channel + fork the master workflow into a per-job
  // copy so the Graph tab has something to load immediately (jobs.ts parity).
  try {
    createWorkflowChannel(deps.db, job.id, config.serverId);
  } catch (wfErr) {
    console.error(`[tests-harness] Failed to create workflow channel for ${job.id}:`, (wfErr as Error).message);
  }
  if (deps.workflowSubsystem) {
    try {
      deps.workflowSubsystem.workflowSvc.forkForJob(job.id, null, undefined);
    } catch (forkErr) {
      console.error(`[tests-harness] Failed to fork workflow for ${job.id}:`, (forkErr as Error).message);
    }
  }

  const updatedJob = jobService.get(job.id) || job;
  eventBus?.emit('job:change', updatedJob, 'created');

  const senderId = c.get('userId') || 'system';
  const senderName = c.get('userName') || 'System';
  const authHeader = c.req.header('Authorization');
  const reqAuthToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;

  // ===================================================================
  // VERBATIM the arg object jobs.ts builds for routeJobKickoff (jobs.ts
  // ~line 493). Do NOT reimplement its logic — this IS the real path.
  // ===================================================================
  const kickoff = await routeJobKickoff({
    jobId: job.id,
    agentEntityId: undefined, // QuickTask: no persistent agent (agentConfig path)
    projectId: updatedJob.projectId,
    channelId: updatedJob.channelId,
    objective: prompt,
    userId: senderId,
    userName: senderName,
    authToken: reqAuthToken,
    workflowSvc: deps.workflowSubsystem?.workflowSvc,
    agentConversationService: deps.agentConversationService,
    triggerRouter: deps.workflowSubsystem?.triggerRouter,
    jobService,
    serverId: config.serverId,
    eventBus,
  });

  return {
    jobId: job.id,
    channelId: updatedJob.channelId as string,
    routedToDesign: kickoff.routedToDesign,
  };
}

/**
 * Construct the REAL `RunCasePorts` — every port maps to the same product
 * call the live UI / a human reply uses. No simulation:
 *   - startJob          → `startHarnessJob` (the verbatim QuickTask path)
 *   - readTranscript    → real agent-conversation store the job panel renders
 *   - postUserMessage   → the EXACT human-reply path (transcript write +
 *                         `agent:message` emit + `engine.appendToActiveLoop`)
 *   - getJobGraph       → `workflowSvc.getJobWorkflow(jobId)?.definition`
 *   - saveJobGraph      → `workflowSvc.saveJobWorkflow(jobId, def)`
 *   - isBuilt           → `!isUnbuiltSeed(def)`
 *   - pendingQuestion   → the SAME `ask_user`/`ask_choice`/`choiceRequest`
 *                         signal `StallAssessor` keys on, read off the
 *                         channel's last conversation message metadata
 *   - formatTopology    → `formatFullTopology`
 *   - evaluate          → `evaluateOutcome` with the threaded Haiku `callModel`
 */
export function buildRunCasePorts(
  deps: RouteDeps,
  c: Context<{ Variables: Variables }>,
  started: { jobId: string; channelId: string },
): RunCasePorts {
  const { jobService, channelService, eventBus } = deps;
  const workflowSvc = deps.workflowSubsystem?.workflowSvc;
  const engine = deps.workflowSubsystem?.engine;
  if (!jobService) throw new Error('Job service not available');
  if (!channelService) throw new Error('Channel service not available');
  if (!workflowSvc) throw new Error('Workflow service not available');

  const senderId = c.get('userId') || 'system';
  const senderName = c.get('userName') || 'System';

  /** The canonical "last assistant message is a blocking question" signal —
   *  byte-identical to StallAssessor (toolName ask_user/ask_choice OR a
   *  choiceRequest in the last conversation message metadata). The
   *  RunCasePorts transcript shape carries no metadata, so honor the signal
   *  by reading the channel's last message directly. */
  function lastMessageIsBlockingQuestion(channelId: string): boolean {
    const msgs = channelService!.getConversationMessages(channelId);
    const last = msgs[msgs.length - 1];
    if (!last || last.role !== 'assistant') return false;
    const meta = (last.metadata ?? {}) as { toolName?: string; choiceRequest?: unknown };
    return (
      meta.toolName === 'ask_user' ||
      meta.toolName === 'ask_choice' ||
      meta.choiceRequest != null
    );
  }

  return {
    // The job is already created+kicked-off (real `startHarnessJob`) before
    // the driver runs; this just hands back the resolved ids.
    startJob: () => ({ jobId: started.jobId, channelId: started.channelId }),
    readTranscript: (channelId: string) =>
      channelService!
        .getConversationMessages(channelId)
        .map((m) => ({ role: m.role, text: m.content })),
    postUserMessage: (channelId: string, text: string) => {
      // 1. Persist into the agent-conversation store the job panel renders
      //    + emit `agent:message` — byte-identical to jobs.ts' user-reply.
      channelService!.addConversationMessage(channelId, 'user', text, { senderId, senderName });
      eventBus?.emit('agent:message', channelId, { role: 'user' as const, content: text, senderId, senderName });
      // 2. Resolve the design loop's `awaitNextUserMessage` via the EXACT
      //    mechanism agents.ts / ws use: engine.appendToActiveLoop(jobId,..).
      engine?.appendToActiveLoop(started.jobId, text, null); // the harness's own job, which it started
    },
    getJobGraph: (jobId: string) => workflowSvc!.getJobWorkflow(jobId)?.definition ?? null,
    saveJobGraph: (jobId: string, def: WorkflowDefinition) => {
      workflowSvc!.saveJobWorkflow(jobId, def);
    },
    isBuilt: (def: WorkflowDefinition) => !isUnbuiltSeed(def),
    pendingQuestion: () => lastMessageIsBlockingQuestion(started.channelId),
    formatTopology: (def: WorkflowDefinition) => formatFullTopology(def),
    evaluate: async (a) => {
      if (!deps.callModel) {
        return { verdict: 'error', reasoning: 'no model boundary configured for the AI judge' };
      }
      return evaluateOutcome({ ...a, callModel: deps.callModel });
    },
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
  };
}

export function createTestsHarnessRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const api = new Hono<{ Variables: Variables }>();
  const { jobService, channelService } = deps;

  api.get('/tests/presets', (c) => {
    const gate = requireSuperAdmin(c, deps);
    if (gate) return gate;
    return c.json({ success: true, data: TEST_PRESETS });
  });

  api.post('/tests/run', async (c) => {
    const gate = requireSuperAdmin(c, deps);
    if (gate) return gate;

    if (!jobService) {
      return c.json({ success: false, error: 'Job service not available' }, 503);
    }
    if (!channelService) {
      return c.json({ success: false, error: 'Channel service not available' }, 503);
    }

    let body: { prompt?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, error: 'Invalid JSON body' }, 400);
    }
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) {
      return c.json({ success: false, error: 'prompt is required' }, 400);
    }

    const { jobId, channelId, routedToDesign } = await startHarnessJob(prompt, deps, c);
    return c.json({ success: true, data: { jobId, channelId, routedToDesign } });
  });

  // The harness suite the page lists + the test suite scores against.
  // Kick a harness case off ASYNC on the REAL product path. Returns
  // immediately with a runId (+ the real job/channel from startHarnessJob);
  // the client polls GET /tests/run-status/:runId for the judged result.
  //
  // The case body is supplied inline by the caller (the client loads the
  // shared suite directly from the BE — the workspace server doesn't store
  // cases). label/prompt/expectedOutcome are the only authored fields;
  // expectNodeTypes/askUserAnswers default to empty.
  api.post('/tests/run-case', async (c) => {
    const gate = requireSuperAdmin(c, deps);
    if (gate) return gate;

    if (!jobService) {
      return c.json({ success: false, error: 'Job service not available' }, 503);
    }
    if (!channelService) {
      return c.json({ success: false, error: 'Channel service not available' }, 503);
    }

    let body: { caseId?: unknown; label?: unknown; prompt?: unknown; expectedOutcome?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ success: false, error: 'Invalid JSON body' }, 400);
    }
    const labelRaw = typeof body.label === 'string' ? body.label.trim() : '';
    const promptRaw = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    const expectedRaw = typeof body.expectedOutcome === 'string' ? body.expectedOutcome.trim() : '';
    if (!labelRaw) return c.json({ success: false, error: 'label is required' }, 400);
    if (!promptRaw) return c.json({ success: false, error: 'prompt is required' }, 400);
    if (!expectedRaw) return c.json({ success: false, error: 'expectedOutcome is required' }, 400);
    if (labelRaw.length > 200) return c.json({ success: false, error: 'label exceeds 200 chars' }, 400);
    if (promptRaw.length > 8 * 1024) return c.json({ success: false, error: 'prompt exceeds 8 KB' }, 400);
    if (expectedRaw.length > 16 * 1024) return c.json({ success: false, error: 'expectedOutcome exceeds 16 KB' }, 400);

    const caseId = typeof body.caseId === 'string' && body.caseId ? body.caseId : `inline_${ids.msg()}`;
    const harnessCase: HarnessCase = {
      id: caseId,
      label: labelRaw,
      prompt: promptRaw,
      expectedOutcome: expectedRaw,
      expectNodeTypes: [],
      askUserAnswers: [],
    };

    // Real job-creation + design-loop kickoff up front so the response can
    // carry the real jobId/channelId (and the driver's ports close over
    // already-resolved ids — no async-in-sync-port gymnastics).
    let started: { jobId: string; channelId: string; routedToDesign: boolean };
    try {
      started = await startHarnessJob(harnessCase.prompt, deps, c);
    } catch (err) {
      return c.json({ success: false, error: (err as Error).message }, 503);
    }

    const runId = ids.msg();
    HARNESS_RUNS.set(runId, { status: 'running' });
    const startedAt = Date.now();

    const ports = buildRunCasePorts(deps, c, started);
    // Fire-and-forget: the design loop is genuinely long-running; the client
    // polls run-status. Generous caps — a real design loop takes many turns.
    void runHarnessCase(harnessCase, ports, { pollMs: 1500, maxPolls: 400 })
      .then((result) => {
        HARNESS_RUNS.set(runId, { status: 'done', result });
        // Durable history (additive — never blocks the live run/poll path).
        try {
          persistHarnessRun(
            deps.db,
            deps.config.serverId,
            result,
            startedAt,
            Date.now(),
            harnessCase.expectNodeTypes,
          );
        } catch (persistErr) {
          console.error(
            '[tests-harness] persist failed:',
            (persistErr as Error).message,
          );
        }
      })
      .catch((err: Error) => {
        HARNESS_RUNS.set(runId, { status: 'error', error: err.message });
      });

    return c.json({
      success: true,
      data: { runId, jobId: started.jobId, channelId: started.channelId },
    });
  });

  api.get('/tests/run-status/:runId', (c) => {
    const gate = requireSuperAdmin(c, deps);
    if (gate) return gate;
    const runId = c.req.param('runId');
    const entry = HARNESS_RUNS.get(runId);
    if (!entry) {
      return c.json({ success: false, error: `unknown runId: ${runId}` }, 404);
    }
    return c.json({ success: true, data: entry });
  });

  // Durable per-case run history (newest-first, capped at 50). Super-admin
  // only, same gate as the rest of the harness.
  api.get('/tests/runs', (c) => {
    const gate = requireSuperAdmin(c, deps);
    if (gate) return gate;
    const caseId = c.req.query('caseId') ?? '';
    if (!caseId) {
      return c.json({ success: false, error: 'caseId is required' }, 400);
    }
    return c.json({
      success: true,
      data: listHarnessRuns(deps.db, deps.config.serverId, caseId),
    });
  });

  // Full record for one historical run (incl. final graph + transcript).
  api.get('/tests/runs/:id', (c) => {
    const gate = requireSuperAdmin(c, deps);
    if (gate) return gate;
    const rec = getHarnessRun(deps.db, c.req.param('id'));
    if (!rec) {
      return c.json({ success: false, error: 'not found' }, 404);
    }
    return c.json({ success: true, data: rec });
  });

  return api;
}
