import type { RouteDeps } from './deps.js';
import { WorkspaceTaskReadService } from '../../services/WorkspaceTaskReadService.js';
import { jobHasChatMessageTrigger } from '../../services/liveChatBridge.js';
import { provisionJobBackingChannel } from '../../services/provisionJobBackingChannel.js';
import { randomUUID } from 'crypto';

/**
 * Hand a chat message to the unified conversational design-or-run surface,
 * binding the service-side "run it" capability (`runCloser` →
 * `triggerRouter.fireManual`). Two cases, mirroring `jobKickoff`'s two
 * branches:
 *
 *  A. **Agent-entity pipeline** — the channel maps (via job history) to an
 *     agent_entity that has a master workflow. Dispatch to
 *     `sendChatMessage` ({kind:'template'}); runCloser spawns a fresh job
 *     forking the agent master and fires it.
 *  B. **Job-scoped pipeline (QuickTask, agent-less)** — the channel is a
 *     job's own backing channel and the pipeline lives ONLY in that job's
 *     `job_workflows` row (`job.agentId` is null, no agent master).
 *     Dispatch to `sendJobDesignMessage` ({kind:'job'}); runCloser fires
 *     THAT job's own designed workflow via `fireManual({jobId})`.
 *
 * This is the single source of truth for "chat-to-idle on a pipeline-backed
 * channel". Used by BOTH `/agents/:id/queue-message` (tier 3) and
 * `/agents/:id/start` (when Operator is not handling the channel) so the two
 * chat entrypoints behave identically.
 *
 * Returns true when it dispatched (the caller must stop and not fall through
 * to the legacy runner). Returns false when neither a workflow-backed
 * agent_entity NOR a job-scoped workflow could be resolved, or the
 * conversation service is unavailable — the caller falls back to its legacy
 * path.
 */
export async function tryConversationalChatDispatch(
  deps: RouteDeps,
  args: {
    channelId: string;
    message: string;
    userId: string;
    userName: string;
    authToken?: string;
    /**
     * Row id of the user message when the CALLER already persisted it
     * (queue-message writes the row synchronously to return it in the HTTP
     * response). Threaded to the conversation service so it broadcasts the
     * live event without writing a duplicate row.
     */
    prePersistedUserMessageId?: string;
  },
): Promise<boolean> {
  const { jobService, workflowSubsystem, agentConversationService, eventBus, config, todoService, canonicalTaskApi } = deps;
  if (!jobService || !workflowSubsystem?.workflowSvc || !agentConversationService) return false;

  const workflowSvc = workflowSubsystem.workflowSvc;
  const channelId = args.channelId;
  const message = args.message;

  let channelJobs: ReturnType<typeof jobService.listByChannel> = [];
  try {
    channelJobs = jobService.listByChannel(channelId, { includeArchived: true });
  } catch (err) {
    console.error(`[chatDispatch] channel→job lookup failed:`, err);
    return false;
  }

  // --- Bypass: coding agent with a broad chat-message trigger ---
  // When the channel's job has a `chat-message` trigger, the live session
  // mirrors the live chat and a human chat message must drive the coder PTY via
  // that trigger — NOT the default conversational AI inference. Fire the trigger
  // and return handled so the caller does not fall through to the agent loop.
  const triggerRouter = workflowSubsystem?.triggerRouter;
  if (triggerRouter?.fireChatMessage) {
    for (const job of channelJobs) {
      if (jobHasChatMessageTrigger(workflowSvc, job.id, job.agentId ?? null)) {
        await triggerRouter.fireChatMessage({
          jobId: job.id,
          agentId: job.agentId ?? null,
          message,
          origin: 'member',
          actor: { externalUserId: args.userId, name: args.userName },
          ...(args.authToken ? { authToken: args.authToken } : {}),
          actingUserId: args.userId,
        });
        console.log(`[chatDispatch] chat-message trigger fired for job ${job.id} (channel ${channelId}); skipping conversational inference`);

        // Mirror the member's message OUT to the job's live session (the
        // edition's, when it has them) so the external reporter sees what the
        // team said (live chat ↔ live session sync). This is the path the
        // workspace live chat actually uses — the WS-only attachLiveChatBridge
        // never fires here. Resolve the LOCAL todo id → CANONICAL task id so the
        // session is found when none is known for the channel yet (e.g. after a
        // server restart).
        if (deps.liveSessions) {
          try {
            const canonicalTaskId = job.todoId
              ? (todoService?.getCanonicalTaskExecutionState(job.todoId)?.canonicalTaskId ?? null)
              : null;
            await deps.liveSessions.forward({
              channelId: job.channelId ?? channelId,
              canonicalTaskId,
              kind: 'team_message',
              text: message,
              authorName: args.userName,
              originId: args.prePersistedUserMessageId ?? randomUUID(),
            });
          } catch (err) {
            console.warn(`[chatDispatch] live-session mirror failed for job ${job.id}:`, err);
          }
        }

        return true;
      }
    }
  }

  // Notification recipient tracking: claim every linked task in this channel
  // for the chatting user, so a subsequent agent transition to needs_review or
  // done notifies them (not the task creator). Best-effort, fire-and-forget;
  // we never block the chat dispatch on this.
  //
  // Why claim ALL jobs rather than just the one we route to: the channel may
  // contain several linked todos and the user typing in the channel is
  // implicitly engaging with the whole conversation surface.
  void (async () => {
    if (!todoService) return;
    const workspaceTaskReadService = new WorkspaceTaskReadService(config, canonicalTaskApi, todoService, jobService, eventBus);
    for (const job of channelJobs) {
      if (!job.todoId) continue;
      try {
        const todo = await workspaceTaskReadService.get(job.todoId);
        if (todo?.canonicalTaskId) {
          await canonicalTaskApi.updateTask(todo.canonicalTaskId, {
            last_interactor_user_id: args.userId,
          });
        }
      } catch (err) {
        console.warn(`[chatDispatch] last_interactor claim failed for job ${job.id}:`, err);
      }
    }
  })();

  // --- Branch A: agent-entity master pipeline ---
  let agentEntityId: string | null = null;
  let projectId: string | null = null;
  for (const job of channelJobs) {
    if (job.agentId && workflowSvc.getForAgent(job.agentId)) {
      agentEntityId = job.agentId;
      projectId = job.projectId ?? null;
      break;
    }
  }

  if (agentEntityId && projectId) {
    const resolvedAgentEntityId = agentEntityId;
    const resolvedProjectId = projectId;

    // Reuse the channel's active task-linked job instead of spawning a new one.
    // A reuse target is an in-progress job that already carries a todoId (a task
    // was assigned to it). Re-running it via fireManual keeps the same jobId, so
    // its todoId -> {{$job.taskId}} and its terminal_1 session are preserved and
    // the idempotent terminal node resumes the existing session. Agent chats with
    // no task (todoId-less jobs) and finished tasks (terminal status) fall through
    // to spawning a fresh job, exactly as before.
    const ACTIVE_JOB_STATUSES = new Set(['idle', 'working', 'running', 'needs_help']);
    const reuseTarget = channelJobs.find(
      j => j.agentId === resolvedAgentEntityId && !!j.todoId && ACTIVE_JOB_STATUSES.has(j.status),
    ) ?? null;

    const runCloser = async (): Promise<string | null> => {
      const tr = workflowSubsystem?.triggerRouter;
      if (!tr) return null;

      if (reuseTarget) {
        console.log(`[chatDispatch] runCloser re-running existing task job ${reuseTarget.id} (channel ${channelId})`);
        return tr.fireManual({ jobId: reuseTarget.id, agentId: resolvedAgentEntityId, actingUserId: args.userId });
      }

      // Trust must flow forward: if ANY of this channel's backing jobs is
      // untrusted (widget-origin ticket), the job the design loop spawns to
      // carry out this chat message is untrusted too. Never downgrade.
      const untrustedInherited = channelJobs.some(j => j.untrusted);
      const newJob = jobService.create(
        {
          agentId: resolvedAgentEntityId,
          projectId: resolvedProjectId,
          command: message,
          untrusted: untrustedInherited,
        } as any,
        config.serverId,
        args.userId ?? null, // the human whose chat message spawned this job
      );

      // Give the spawned job its OWN backing channel rather than welding it onto
      // the originating chat channel. A job's agent-chat transcript and terminal
      // sessions are keyed on `job.channelId`, so reusing the chat's channel made
      // every job spawned from one chat render identical chat + terminal. A fresh
      // channel restores the 1-job ↔ 1-channel invariant the UI assumes. Fall
      // back to the chat channel only if provisioning fails (job stays runnable).
      const spawnedChannelId = provisionJobBackingChannel(
        {
          jobService,
          channelService: deps.channelService,
          agentEntityService: deps.agentEntityService,
          projectService: deps.projectService,
          workflowSvc,
          eventBus,
          db: deps.db,
          serverId: config.serverId,
        },
        { jobId: newJob.id, agentEntityId: resolvedAgentEntityId, projectId: resolvedProjectId, source: 'chat-dispatch' },
      ) ?? channelId;
      if (spawnedChannelId === channelId) jobService.setChannelId(newJob.id, channelId);

      const updated = jobService.updateStatus(newJob.id, newJob.status, { objective: message });
      if (updated) Object.assign(newJob, { objective: updated.objective, channelId: spawnedChannelId });

      console.log(`[chatDispatch] runCloser spawned job ${newJob.id} for agent ${resolvedAgentEntityId} (channel ${spawnedChannelId})`);
      eventBus?.emit('job:change', newJob, 'created');

      return tr.fireManual({ jobId: newJob.id, agentId: resolvedAgentEntityId, actingUserId: args.userId });
    };

    try {
      await agentConversationService.sendChatMessage({
        agentEntityId: resolvedAgentEntityId,
        message,
        channelId,
        userId: args.userId,
        userName: args.userName,
        runCloser,
        persona: reuseTarget ? 'runtime' : 'design',
        ...(args.authToken ? { authToken: args.authToken } : {}),
        ...(args.prePersistedUserMessageId
          ? { prePersistedUserMessageId: args.prePersistedUserMessageId }
          : {}),
      });
      return true;
    } catch (err) {
      console.error(`[chatDispatch] conversation loop failed:`, err);
      return false;
    }
  }

  // --- Branch B: job-scoped (QuickTask, agent-less) pipeline ---
  // No agent_entity master resolved. If the channel maps to a job whose
  // pipeline lives in its own `job_workflows` row, route to the job-scoped
  // design-or-run loop and fire THAT job's own workflow. Without this, a
  // QuickTask "run now" falls through to the run-incapable legacy worker
  // and the agent hand-simulates the pipeline instead of executing the graph.
  let jobScoped: { id: string; agentId: string | null } | null = null;
  for (const job of channelJobs) {
    try {
      if (workflowSvc.getJobWorkflow(job.id)) {
        jobScoped = { id: job.id, agentId: job.agentId ?? null };
        break;
      }
    } catch (err) {
      console.error(`[chatDispatch] getJobWorkflow failed for ${job.id}:`, err);
    }
  }

  if (!jobScoped) return false;

  const resolvedJobId = jobScoped.id;
  const resolvedJobAgentId = jobScoped.agentId;

  const jobRunCloser = async (): Promise<string | null> => {
    console.log(`[chatDispatch] runCloser firing job-scoped workflow for job ${resolvedJobId} (channel ${channelId})`);
    return workflowSubsystem?.triggerRouter
      ? workflowSubsystem.triggerRouter.fireManual({ jobId: resolvedJobId, agentId: resolvedJobAgentId, actingUserId: args.userId })
      : null;
  };

  try {
    await agentConversationService.sendJobDesignMessage({
      jobId: resolvedJobId,
      agentEntityId: resolvedJobAgentId,
      message,
      channelId,
      userId: args.userId,
      userName: args.userName,
      runCloser: jobRunCloser,
      ...(args.authToken ? { authToken: args.authToken } : {}),
      ...(args.prePersistedUserMessageId
        ? { prePersistedUserMessageId: args.prePersistedUserMessageId }
        : {}),
    });
    return true;
  } catch (err) {
    console.error(`[chatDispatch] job-scoped conversation loop failed:`, err);
    return false;
  }
}
