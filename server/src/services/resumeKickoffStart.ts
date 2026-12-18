import path from 'path';
import fs from 'fs';
import { CHAT_TERMINAL_LABEL } from '@runhq/server-protocol';
import { routeJobKickoff } from '../workflow/jobKickoff.js';
import { shouldWorkflowTakeOver } from '../workflow/modifyWorkflow.js';
import type { StartThunk } from './JobAdmissionController.js';
import type { JobService } from './JobService.js';
import type { ChannelService } from './ChannelService.js';
import type { AgentEntityService } from './AgentEntityService.js';
import type { AgentConversationService } from './AgentConversationService.js';
import type { TerminalSessionManager } from './TerminalSessionManager.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { WorkflowService } from '../workflow/service.js';
import type { TriggerRouter } from '../workflow/triggerRouter.js';
import type { DrizzleDb } from '../db/index.js';

/**
 * `kickoff` — the durable start descriptor shared by the two job-kickoff sites
 * (`POST /jobs` and `JobCreator`). Both wrap the same three-branch dispatch
 * (design loop → workflow takeover → legacy agent runner), so both resume
 * through this one module.
 *
 * Everything here is JSON-safe on purpose: it is persisted to
 * `jobs.queued_start` while the admission queue holds the job, and read back by
 * a *different process* after a restart.
 */
export const KICKOFF_RESUME_KIND = 'kickoff';

export interface KickoffStartPayload {
  /** Agent entity id, or null for a QuickTask job. */
  agentId: string | null;
  projectId: string | null;
  channelId: string;
  /** The task/goal text seeded into chat and handed to the agent. */
  objective: string | null;
  /** Chat attribution for the seeded task message. */
  senderId: string;
  senderName: string;
  /** Mirrors the live path's `shouldAutoStart` (agent's `autoStartTasks`). */
  autoStart: boolean;
  /**
   * A terminal-backed agent's `jobStartCommand`, already template-resolved at
   * queue time. The PTY session it was originally bound to died with the old
   * process, so resume re-opens the channel's chat terminal rather than
   * carrying a (now dangling) session id across the restart.
   */
  terminal?: { cwd: string; command: string; delayMs: number } | null;
}

export interface ResumeKickoffDeps {
  jobService: JobService;
  channelService: ChannelService;
  eventBus: ServerEventBus;
  serverId: string;
  agentEntityService?: AgentEntityService;
  agentConversationService?: AgentConversationService;
  workflowSvc?: WorkflowService;
  triggerRouter?: TriggerRouter;
  terminalManager?: TerminalSessionManager;
  projectService?: { get(id: string): any };
  agentRunner?: {
    run(agentId: string, prompt: string, authToken?: string, senderInfo?: { senderId: string; senderName: string }, options?: { jobId?: string }): Promise<void>;
    getLatestAuthToken?(): string | undefined;
  };
  /** Supplies `workflowsServiceAuthToken` — the preferred identity for a resumed start. */
  config?: { workflowsServiceAuthToken?: string | null };
  db?: DrizzleDb;
}

function isKickoffPayload(payload: unknown): payload is KickoffStartPayload {
  if (!payload || typeof payload !== 'object') return false;
  const p = payload as Partial<KickoffStartPayload>;
  return typeof p.channelId === 'string' && p.channelId.length > 0;
}

/**
 * Re-open the channel's chat terminal and replay the agent's `jobStartCommand`.
 *
 * `getSessionByLabel` is keyed on the job, so a session the previous process
 * created is invisible here — after a restart this always creates a fresh PTY,
 * which is exactly right (the old one is gone).
 */
function launchTerminal(
  deps: ResumeKickoffDeps,
  jobId: string,
  channelId: string,
  terminal: NonNullable<KickoffStartPayload['terminal']>,
): void {
  const { terminalManager, eventBus } = deps;
  if (!terminalManager) return;

  const existing = terminalManager.getSessionByLabel(jobId, CHAT_TERMINAL_LABEL);
  let sessionId = existing?.id;
  if (!sessionId) {
    const cwd = terminal.cwd;
    if (cwd && !fs.existsSync(cwd)) fs.mkdirSync(cwd, { recursive: true });
    sessionId = terminalManager.createSession(channelId, {
      cwd,
      jobId,
      label: CHAT_TERMINAL_LABEL,
      source: 'admission-queue:resume',
    });
    const session = terminalManager.getSession(sessionId);
    eventBus.emit('instance:created', channelId, {
      instanceId: sessionId,
      modalityType: 'terminal',
      label: session?.label ?? CHAT_TERMINAL_LABEL,
      state: { cwd: session?.cwd || cwd },
    });
  }

  const boundSessionId = sessionId;
  setTimeout(() => {
    terminalManager.write(boundSessionId, terminal.command.replace(/\r?\n/g, '\r') + '\r');
  }, terminal.delayMs);
}

/**
 * Auth for a resumed start. The requester's bearer died with the request that
 * queued the job, so this mirrors the workflow subsystem's own resolver
 * (`wireWorkflowSubsystem`: `workflowsServiceAuthToken ?? getLatestUserAuthToken()`).
 *
 * Preferring the configured SERVICE token matters: `getLatestAuthToken()`
 * returns a token cached from *any* user, so reaching for it first would run
 * Alice's resumed job under whatever bearer happened to be cached (Bob's, if he
 * opened the workspace first). The cached-token fallback is retained only
 * because it is the established last resort for every system-initiated run in
 * this codebase — without it a resumed run 401s at the BE proxy under cloud auth.
 */
function resolveResumeAuthToken(deps: ResumeKickoffDeps): string | undefined {
  // A BLANK service token counts as absent, not as a token. `getEnvOptional`
  // only guards `undefined`, so `WORKFLOWS_SERVICE_AUTH_TOKEN=` (set but empty)
  // reaches config as ''. A `??` chain would prefer that empty string over a
  // perfectly good cached token and send an unauthenticated call that 401s.
  const service = deps.config?.workflowsServiceAuthToken;
  if (service && service.trim()) return service;
  return deps.agentRunner?.getLatestAuthToken?.() || undefined;
}

/**
 * Legacy agent-runner dispatch. `agentRunner.run` persists and broadcasts the
 * task message itself, so callers must NOT have seeded it into the channel
 * first — see the ordering note in the workflow branch.
 */
function runLegacy(deps: ResumeKickoffDeps, jobId: string, p: KickoffStartPayload): void {
  const { channelId, objective, senderId, senderName } = p;
  if (!deps.agentRunner || !objective) return;

  deps.agentRunner
    .run(channelId, objective, resolveResumeAuthToken(deps), { senderId, senderName }, { jobId })
    .catch((err) => console.error(`[resumeKickoff] agent run error for job ${jobId}:`, err?.message ?? err));

  const working = deps.jobService.updateStatus(jobId, 'working');
  if (working) deps.eventBus.emit('job:change', working, 'updated');
}

/**
 * Run the kickoff a restart interrupted.
 *
 * Two deliberate differences from the live request path, both forced by the
 * restart rather than chosen:
 *
 * 1. **No request bearer token.** The requester's token died with the request
 *    that queued the job, so this start runs with the service identity — see
 *    `resolveResumeAuthToken`. Chat attribution still uses the original sender,
 *    so the job still reads as theirs.
 * 2. **Workflow takeover is recomputed, not replayed.** The agent's graph may
 *    have been edited while the job sat in the queue, so we re-inspect it here
 *    instead of trusting a flag captured before the restart.
 */
export async function resumeKickoffStart(
  deps: ResumeKickoffDeps,
  jobId: string,
  payload: KickoffStartPayload,
): Promise<void> {
  const { jobService, channelService, eventBus, serverId } = deps;
  const { channelId, objective, senderId, senderName, autoStart } = payload;

  if (payload.terminal) {
    try {
      launchTerminal(deps, jobId, channelId, payload.terminal);
    } catch (err) {
      console.error(`[resumeKickoff] terminal launch failed for job ${jobId}:`, err);
    }
  }

  let routedToWorkflow = false;
  if (deps.workflowSvc) {
    try {
      const jw = deps.workflowSvc.getJobWorkflow(jobId);
      if (jw && shouldWorkflowTakeOver(jw.definition)) routedToWorkflow = true;
    } catch (err) {
      console.error(`[resumeKickoff] failed to inspect workflow for job ${jobId}:`, err);
    }
  }

  // Branch 1 — design loop / legacy agent runner (mirrors the live path's
  // `shouldAutoStart && !routedToWorkflow` gate).
  if (autoStart && !routedToWorkflow) {
    const kickoff = await routeJobKickoff({
      jobId,
      agentEntityId: payload.agentId,
      projectId: payload.projectId,
      channelId,
      objective,
      userId: senderId,
      userName: senderName,
      authToken: undefined,
      workflowSvc: deps.workflowSvc,
      agentConversationService: deps.agentConversationService,
      triggerRouter: deps.triggerRouter,
      jobService,
      serverId,
      eventBus,
      channelService,
      agentEntityService: deps.agentEntityService,
      projectService: deps.projectService,
      db: deps.db,
    });
    // The design loop owns the start and posts into the channel itself. It
    // leaves the job idle until its runCloser spawns a run — do NOT mark
    // 'working' here.
    if (kickoff.routedToDesign) return;

    if (deps.agentRunner && objective) {
      runLegacy(deps, jobId, payload);
    }
    return;
  }

  // Branch 2 — a built pipeline takes over.
  //
  // The task message is PERSISTED before the fire but BROADCAST only after it
  // succeeds, and rolled back if it doesn't. Each half of that is forced:
  //
  // - Persist first, because `WorkflowEngine.enqueue` schedules `executeSteps`
  //   before it returns the run id, and ChatLogBroadcaster persists
  //   `workflow.run.started` as a system chat row as soon as that runs. Firing
  //   first would let "Run started" take a lower `seq` than the user's own task.
  // - Don't broadcast (or keep) it until the workflow has actually taken over,
  //   because on the fallback `agentRunner.run` persists the task itself, and it
  //   also loads the channel history as the model's `existingMessages` — so a
  //   surviving seed row would make ToolAgentLoop restore the task AND append it
  //   again, i.e. the model reads the task twice.
  //
  // The rollback is safe precisely because every `enqueue` failure (capacity
  // cap, fork, run-create) throws BEFORE `executeSteps` is scheduled, so on this
  // path the engine has written nothing and the seed row is the only trace.
  if (routedToWorkflow) {
    const seeded = objective
      ? channelService.addConversationMessage(channelId, 'user', objective, { senderId, senderName })
      : null;

    // AWAIT the fire (rather than marking 'working' and forgetting it): if the
    // engine fails to create a run, or the graph turns out to have no
    // job-started trigger, fall through to the legacy runner exactly as the live
    // JobCreator path does. Marking 'working' first and firing blind would leave
    // a job stuck "Working" forever with nothing actually running.
    let wfRunId: string | null = null;
    try {
      wfRunId = deps.triggerRouter
        ? await deps.triggerRouter.fireJobStarted({ jobId, agentId: payload.agentId, authToken: undefined, actingUserId: deps.jobService.get(jobId)?.startedByUserId ?? null })
        : null;
    } catch (err) {
      console.error(`[resumeKickoff] fireJobStarted failed for job ${jobId}:`, err);
    }

    if (wfRunId !== null) {
      if (seeded && objective) {
        eventBus.emit('agent:message', channelId, { role: 'user' as const, content: objective, senderId, senderName });
      }
      const working = jobService.updateStatus(jobId, 'working');
      if (working) eventBus.emit('job:change', working, 'updated');
      return;
    }

    console.warn(`[resumeKickoff] workflow did not take over job ${jobId} — falling back to the legacy runner`);
    if (seeded) {
      try {
        channelService.deleteMessage(seeded.id);
      } catch (err) {
        console.error(`[resumeKickoff] failed to roll back the seeded task for job ${jobId}:`, err);
      }
    }
    runLegacy(deps, jobId, payload);
    return;
  }

  // Branch 3 — auto-start is off: persist the task message only, exactly as the
  // live path does. (A pure persist never queues, but a job whose agent had
  // auto-start disabled *and* a jobStartCommand does.)
  if (objective) {
    channelService.addConversationMessage(channelId, 'user', objective, { senderId, senderName });
    eventBus.emit('agent:message', channelId, { role: 'user' as const, content: objective, senderId, senderName });
  }
}

/**
 * Build the `StartResumer` the admission controller registers for
 * `KICKOFF_RESUME_KIND`. Returns null for a payload that can no longer be
 * started, which routes the job to the controller's fail-loud reset.
 */
export function makeKickoffResumer(deps: ResumeKickoffDeps) {
  return ({ jobId, payload }: { jobId: string; payload: unknown }): StartThunk | null => {
    if (!isKickoffPayload(payload)) {
      console.error(`[resumeKickoff] job ${jobId} has an unusable kickoff payload`);
      return null;
    }
    // The backing channel is the one thing the whole dispatch needs; if it was
    // deleted while the job sat queued there is nothing to resume into.
    if (!deps.channelService.get(payload.channelId)) {
      console.error(`[resumeKickoff] channel ${payload.channelId} for job ${jobId} is gone`);
      return null;
    }
    return () => resumeKickoffStart(deps, jobId, payload);
  };
}

/** Absolute chat-terminal cwd for a channel — mirrors POST /jobs. */
export function defaultChannelCwd(dataDir: string, channelId: string): string {
  return path.resolve(dataDir, 'sessions', channelId);
}
