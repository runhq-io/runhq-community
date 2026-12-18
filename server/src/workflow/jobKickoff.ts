import type { WorkflowDefinition } from '@runhq/server-protocol';
import { isUnbuiltSeed } from './modifyWorkflow.js';
import type { WorkflowService } from './service.js';
import type { TriggerRouter } from './triggerRouter.js';
import type { AgentConversationService } from '../services/AgentConversationService.js';
import type { JobService } from '../services/JobService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { ChannelService } from '../services/ChannelService.js';
import type { AgentEntityService } from '../services/AgentEntityService.js';
import type { DrizzleDb } from '../db/index.js';
import { provisionJobBackingChannel } from '../services/provisionJobBackingChannel.js';

/**
 * Job kickoff routing — the single decision shared by BOTH job-creation
 * kickoff sites (JobCreator for todo-assigned jobs, POST /jobs for QuickTask).
 *
 * After the in-graph planner was retired, the `general` agent seed is a lone
 * `job-started` trigger with no work node. Firing it on job creation ran an
 * empty ~28ms no-op and the agent went idle — the user's goal never reached
 * the conversational design loop (`AgentConversationService.sendChatMessage`),
 * which until now was only invoked from the chat-to-idle follow-up path.
 *
 * If the agent's master workflow is an unbuilt seed AND we have an objective
 * + a channel + a resolvable agent entity + the conversational service, hand
 * the objective to the design loop on the job's channel (skipping the empty
 * `fireJobStarted`). The `runCloser` mirrors agents.ts path-3 exactly: it
 * spawns a fresh job for the chat message and fires its workflow via
 * `fireManual`. Built pipelines (any work node) keep firing on creation
 * unchanged.
 */
export interface RouteJobKickoffArgs {
  /** The created job's id (used for logging / status only). */
  jobId: string;
  /** Agent entity id (todo.assignedAgentId for JobCreator, body.agentId for /jobs). */
  agentEntityId: string | null | undefined;
  /** Project the job belongs to (so runCloser places follow-up jobs correctly). */
  projectId: string | null | undefined;
  /** The job's backing chat channel id. */
  channelId: string | null | undefined;
  /** The user's task/goal text (todo.title or body.command). */
  objective: string | null | undefined;
  /** Requesting user id, or a system default at the caller's discretion. */
  userId: string;
  /** Requesting user name, or a system default at the caller's discretion. */
  userName: string;
  /** Requesting user's bearer token, if available. */
  authToken?: string;
  workflowSvc: WorkflowService | null | undefined;
  agentConversationService: AgentConversationService | null | undefined;
  triggerRouter: TriggerRouter | null | undefined;
  jobService: JobService;
  serverId: string;
  eventBus?: ServerEventBus;
  /**
   * Optional services used to give each `runCloser`-spawned job its OWN backing
   * channel instead of welding it onto the originating chat channel. When any is
   * absent the spawn falls back to reusing `channelId` (legacy behavior).
   */
  channelService?: ChannelService;
  agentEntityService?: AgentEntityService;
  projectService?: { get(id: string): any };
  db?: DrizzleDb;
}

export interface RouteJobKickoffResult {
  /** When true the design loop took over — callers MUST skip fireJobStarted
   *  and MUST NOT mark the job 'working' (no workflow run will happen). */
  routedToDesign: boolean;
}

export async function routeJobKickoff(
  args: RouteJobKickoffArgs,
): Promise<RouteJobKickoffResult> {
  const {
    agentEntityId, projectId, channelId, objective, workflowSvc,
    agentConversationService, triggerRouter, jobService, serverId, eventBus,
    channelService, agentEntityService, projectService, db,
  } = args;

  const trimmedObjective = typeof objective === 'string' ? objective.trim() : '';

  // Guards common to BOTH design branches. NOTE: `agentEntityId` is NO
  // LONGER a hard guard — a QuickTask job has none, and that case is exactly
  // the one that must now reach a design loop (it used to bail here, fire an
  // empty seed, and go idle with the user's goal lost). The two branches
  // below split on whether an agent entity is present.
  if (
    !channelId ||
    !trimmedObjective ||
    !workflowSvc ||
    !agentConversationService
  ) {
    return { routedToDesign: false };
  }

  const resolvedProjectId = projectId ?? null;
  const resolvedChannelId = channelId;

  // ===========================================================================
  // Branch A — AGENT-BACKED job (agentEntityId present): TEMPLATE-scoped design
  //
  // Unchanged behavior. The agent has a master workflow; if it is an unbuilt
  // seed we design it via the template path (`sendChatMessage`, which targets
  // `{kind:'template',agentEntityId}`). The runCloser spawns a fresh job for
  // the message and fires its workflow — mirrors agents.ts path-3 exactly.
  // ===========================================================================
  if (agentEntityId) {
    let def: WorkflowDefinition | undefined;
    try {
      def = workflowSvc.getForAgent(agentEntityId)?.definition;
    } catch (err) {
      console.error(`[jobKickoff] getForAgent failed for ${agentEntityId}:`, err);
      return { routedToDesign: false };
    }

    // No master def, or a built pipeline → keep existing fireJobStarted behavior.
    if (!def || !isUnbuiltSeed(def)) {
      return { routedToDesign: false };
    }

    const resolvedAgentEntityId = agentEntityId;

    // Mirror agents.ts path-3 runCloser EXACTLY: spawn a new job for the
    // message, reuse the same channel, persist the command as objective, then
    // fireManual against the new job (manual falls back to any trigger node).
    const runCloser = async (): Promise<string | null> => {
      // Trust must flow forward: a job respawned by the design loop from an
      // untrusted (widget-origin) originating job is itself untrusted. Never
      // downgrade — default to false only when the originating job can't be
      // read (e.g. already archived/deleted).
      const originatingUntrusted = jobService.get(args.jobId)?.untrusted ?? false;
      const newJob = jobService.create(
        {
          agentId: resolvedAgentEntityId,
          projectId: resolvedProjectId,
          command: trimmedObjective,
          untrusted: originatingUntrusted,
        } as any,
        serverId,
        null, // agent/workflow-spawned job — system-attributed, not the triggering human
      );
      // Give the spawned job its OWN backing channel rather than reusing the
      // chat's — otherwise multiple jobs spawned from one channel render
      // identical chat + terminal (both are keyed on job.channelId). Falls back
      // to the chat channel when the provisioning services aren't wired.
      const spawnedChannelId = (channelService && db)
        ? (provisionJobBackingChannel(
            { jobService, channelService, agentEntityService, projectService, workflowSvc, eventBus, db, serverId },
            { jobId: newJob.id, agentEntityId: resolvedAgentEntityId, projectId: resolvedProjectId, source: 'job-kickoff' },
          ) ?? resolvedChannelId)
        : resolvedChannelId;
      if (spawnedChannelId === resolvedChannelId) jobService.setChannelId(newJob.id, resolvedChannelId);

      const updated = jobService.updateStatus(newJob.id, newJob.status, {
        objective: trimmedObjective,
      });
      if (updated) {
        Object.assign(newJob, {
          objective: updated.objective,
          channelId: spawnedChannelId,
        });
      }
      console.log(
        `[jobKickoff] runCloser spawned job ${newJob.id} for unbuilt-seed agent ${resolvedAgentEntityId} (channel ${spawnedChannelId})`,
      );
      eventBus?.emit('job:change', newJob, 'created');

      return triggerRouter
        ? triggerRouter.fireManual({ jobId: newJob.id, agentId: resolvedAgentEntityId, actingUserId: args.userId })
        : null;
    };

    try {
      await agentConversationService.sendChatMessage({
        agentEntityId: resolvedAgentEntityId,
        message: trimmedObjective,
        channelId: resolvedChannelId,
        userId: args.userId,
        userName: args.userName,
        runCloser,
        authToken: args.authToken,
      });
      console.log(
        `[jobKickoff] unbuilt-seed agent ${resolvedAgentEntityId} + objective → template design loop on channel ${resolvedChannelId} (job ${args.jobId})`,
      );
      return { routedToDesign: true };
    } catch (err) {
      // Design loop failed to start — fall back to existing behavior so the
      // job still makes progress (do not crash the kickoff).
      console.error(
        `[jobKickoff] sendChatMessage failed for job ${args.jobId}; falling back:`,
        err,
      );
      return { routedToDesign: false };
    }
  }

  // ===========================================================================
  // Branch B — QUICKTASK job (no agentEntityId): JOB-scoped design
  //
  // The job has no agent master; its planner-free seed lives ONLY in its own
  // forked workflow (`job_workflows`). Before this branch existed, the
  // agentEntityId guard above bailed → an empty seed run → the goal was lost.
  // Now: ensure the job's workflow row exists (fork agent-less), and if it is
  // an unbuilt seed, hand the goal to the JOB-scoped design loop
  // (`sendJobDesignMessage`, target `{kind:'job',jobId}`) which designs INTO
  // the job's own workflow via `saveJobWorkflow`. The runCloser fires THIS
  // job's (now-designed) workflow — there is no separate agent pipeline.
  // ===========================================================================
  let jobDef: WorkflowDefinition | undefined;
  try {
    // The job MUST have a workflow row before design so the loop's
    // `getJobWorkflow` returns the seed to design into. forkForJob is
    // idempotent — it returns the existing fork unchanged if present, else
    // forks agent-less from the planner-free default seed.
    jobDef =
      workflowSvc.getJobWorkflow(args.jobId)?.definition ??
      workflowSvc.forkForJob(args.jobId, null).definition;
  } catch (err) {
    console.error(`[jobKickoff] job-workflow resolve/fork failed for job ${args.jobId}:`, err);
    return { routedToDesign: false };
  }

  // A built pipeline (any work node) → keep existing fireJobStarted behavior.
  if (!jobDef || !isUnbuiltSeed(jobDef)) {
    return { routedToDesign: false };
  }

  // Fire THIS job's own (designed) workflow. fireManual forks idempotently
  // and falls back to any trigger node — agent-less (agentId:null) for a
  // QuickTask job.
  const runCloser = async (): Promise<string | null> => {
    console.log(
      `[jobKickoff] runCloser firing QuickTask job ${args.jobId}'s own designed workflow (channel ${resolvedChannelId})`,
    );
    return triggerRouter
      ? triggerRouter.fireManual({ jobId: args.jobId, agentId: null, actingUserId: args.userId })
      : null;
  };

  try {
    await agentConversationService.sendJobDesignMessage({
      jobId: args.jobId,
      agentEntityId: null,
      message: trimmedObjective,
      channelId: resolvedChannelId,
      userId: args.userId,
      userName: args.userName,
      runCloser,
      authToken: args.authToken,
    });
    console.log(
      `[jobKickoff] unbuilt-seed QuickTask job ${args.jobId} + objective → job-scoped design loop on channel ${resolvedChannelId}`,
    );
    return { routedToDesign: true };
  } catch (err) {
    console.error(
      `[jobKickoff] sendJobDesignMessage failed for job ${args.jobId}; falling back:`,
      err,
    );
    return { routedToDesign: false };
  }
}
