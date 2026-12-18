/**
 * Job Creator
 *
 * Creates a Job from a Todo, sets up the backing channel,
 * and starts the agent. Used by CronSchedulerService for
 * automated job creation from scheduled/delayed todos.
 *
 * The HTTP route (POST /jobs) has additional features
 * (AI naming, worktrees, previews, template commands) that
 * are not needed for scheduled runs and remains separate.
 */

import * as path from 'path';
import * as fs from 'fs';
import type { Job, JobWidgetStarter, Todo } from '@runhq/server-protocol';
import { CHAT_TERMINAL_LABEL, isUntrustedTodoSource } from '@runhq/server-protocol';
import { KICKOFF_RESUME_KIND, type KickoffStartPayload } from './resumeKickoffStart.js';
import type { QueuedStartDescriptor } from './JobAdmissionController.js';
import type { Config } from '../config.js';
import type { DrizzleDb } from '../db/index.js';
import type { TaskStore } from '../edition/contracts.js';
import type { JobService } from './JobService.js';
import type { TodoService } from './CanonicalTaskExecutionStateService.js';
import type { AgentEntityService } from './AgentEntityService.js';
import type { ChannelService } from './ChannelService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { TerminalSessionManager } from './TerminalSessionManager.js';
import type { TriggerRouter } from '../workflow/triggerRouter.js';
import type { WorkflowService } from '../workflow/service.js';
import { TaskExecutionContextService } from './TaskExecutionContextService.js';
import { WorkspaceTaskReadService } from './WorkspaceTaskReadService.js';
import { createWorkflowChannel } from '../workflow/channelBackfill.js';
import { routeJobKickoff } from '../workflow/jobKickoff.js';
import { provisionWorktreeForJob } from '../workflow/jobWorktree.js';
import { shouldWorkflowTakeOver } from '../workflow/modifyWorkflow.js';

export interface JobCreatorDeps {
  jobService: JobService;
  todoService: TodoService;
  canonicalTaskApi: TaskStore;
  agentEntityService: AgentEntityService;
  channelService: ChannelService;
  eventBus: ServerEventBus;
  terminalManager?: TerminalSessionManager;
  projectService?: { get(id: string): any };
  /** Optional — used to provision an isolated worktree+branch for tasks that
   * opted in (todo.useWorktree). Same WorktreeManager wired into POST /api/jobs. */
  worktreeManager?: import('./WorktreeManager.js').WorktreeManager;
  agentRunner?: {
    run(agentId: string, prompt: string, authToken?: string, senderInfo?: { senderId: string; senderName: string }, options?: { jobId?: string; hideUserMessage?: boolean }): Promise<void>;
    getLatestAuthToken(): string | undefined;
  };
  /** Optional — wired after workflow subsystem boots via setTriggerRouter(). */
  triggerRouter?: TriggerRouter;
  /** Optional — used to fork the agent's master workflow into a per-job
   * copy at creation time (so the Graph tab has data even if no
   * workflow trigger fires). Wired alongside triggerRouter. */
  workflowSvc?: WorkflowService;
  /** Optional — the unified conversational design loop. When the agent's
   * master workflow is an unbuilt seed, the job's objective is handed here
   * instead of firing an empty workflow. Wired after it boots. */
  agentConversationService?: import('./AgentConversationService.js').AgentConversationService;
  serverId: string;
  dataDir: string;
  db: DrizzleDb;
  config: Config;
  /** CPU-aware admission control. When absent, jobs start immediately (legacy behavior). */
  jobAdmissionController?: import('./JobAdmissionController.js').JobAdmissionController;
}

export class JobCreator {
  constructor(public deps: JobCreatorDeps) {}

  /** Wire in the trigger router after workflow subsystem boots (avoids circular dep). */
  setTriggerRouter(tr: TriggerRouter): void {
    this.deps.triggerRouter = tr;
  }

  /** Wire in the workflow service after the workflow subsystem boots. */
  setWorkflowService(svc: WorkflowService): void {
    this.deps.workflowSvc = svc;
  }

  /** Wire in the conversational design loop after it boots. */
  setAgentConversationService(
    svc: import('./AgentConversationService.js').AgentConversationService,
  ): void {
    this.deps.agentConversationService = svc;
  }

  /**
   * Create a Job from a Todo, set up backing channel, and start the agent.
   * Returns the created Job, or null on failure.
   *
   * `opts.onJobCreated` is invoked SYNCHRONOUSLY once the job + backing channel
   * + terminal + todo link are committed, but BEFORE the (potentially slow)
   * agent kickoff turn. This lets a caller that cannot block on the LLM turn
   * (e.g. the widget assign route, whose BE caller has a short fetch timeout)
   * capture the jobId immediately and fire-and-forget the rest. INVARIANT: the
   * callback must remain ahead of the method's first `await` so it runs before
   * control returns to a non-awaiting caller — do not introduce an `await`
   * above the `onJobCreated` call site.
   *
   * `opts.startedByWidgetUser` is the non-member the job is started for (the
   * widget user whose ticket it is) — shown as who started it, nothing more.
   */
  async createAndStart(todo: Todo, opts?: { onJobCreated?: (job: Job) => void; startedByWidgetUser?: JobWidgetStarter | null }): Promise<Job | null> {
    const {
      jobService, todoService, agentEntityService, channelService,
      eventBus, terminalManager, projectService, agentRunner,
      serverId, dataDir,
    } = this.deps;

    if (!todo.assignedAgentId) {
      console.warn(`[JobCreator] Todo ${todo.id} has no assigned agent — skipping`);
      return null;
    }

    const agentEntity = agentEntityService.get(todo.assignedAgentId);
    if (!agentEntity) {
      console.warn(`[JobCreator] Agent ${todo.assignedAgentId} not found for todo ${todo.id}`);
      return null;
    }

    // Create the job — resolve project from channel when todo lacks a projectId
    let projectId = todo.projectId;
    if (!projectId && todo.channelId) {
      const ch = channelService.get(todo.channelId);
      projectId = ch?.projectId || todo.channelId;
    }
    const jobName = todo.title.split(/\s+/).slice(0, 5).join(' ');
    const job = jobService.create({
      agentId: todo.assignedAgentId,
      projectId: projectId || todo.channelId,
      todoId: todo.id,
      name: jobName,
      untrusted: isUntrustedTodoSource(todo.sourceType),
    }, serverId, null, { startedByWidgetUser: opts?.startedByWidgetUser }); // no member starts it: cron/scheduled todos, or a widget user (named)

    // Create backing channel
    try {
      const project = todo.projectId && projectService ? projectService.get(todo.projectId) : null;
      const channel = channelService.createFromAgentInput({
        serverId,
        name: agentEntity.name,
        systemPrompt: agentEntity.systemPrompt ?? undefined,
        model: agentEntity.model ?? undefined,
        character: agentEntity.character ?? undefined,
        runtime: agentEntity.runtime ?? 'peonbot',
        config: agentEntity.config ?? undefined,
      }, undefined, {
        startupTools: agentEntity.enabledTools?.length ? agentEntity.enabledTools : ['terminal'],
        startingFolder: project?.startingFolder ?? undefined,
        startingCommand: agentEntity.startingCommand ?? undefined,
      });

      jobService.setChannelId(job.id, channel.id);
      eventBus.emit('channel:change', channel, 'created');
      const chatCh = channelService.getChatChannel(channel.id);
      if (chatCh) eventBus.emit('chat-channel:change', chatCh, 'created');
      console.log(`[JobCreator] Created backing channel ${channel.id} for job ${job.id}`);

      // Create a dedicated workflow channel for this job.
      try {
        createWorkflowChannel(this.deps.db, job.id, serverId);
        console.log(`[JobCreator] Created workflow channel for job ${job.id}`);
      } catch (wfErr: any) {
        console.error(`[JobCreator] Failed to create workflow channel for ${job.id}:`, wfErr.message);
      }

      // Fork the agent's master workflow into a per-job copy at
      // creation time so the Graph tab has something to load even if
      // no workflow trigger ever fires for this job. Idempotent —
      // forkForJob no-ops if the row already exists.
      if (this.deps.workflowSvc) {
        try {
          this.deps.workflowSvc.forkForJob(job.id, todo.assignedAgentId);
        } catch (forkErr: any) {
          console.error(`[JobCreator] Failed to fork workflow for ${job.id}:`, forkErr.message);
        }
      }

      // (job-started workflow trigger fires below, AFTER buildPrompt, so we
      // can decide whether the workflow handled the kickoff and skip legacy
      // agentRunner.run accordingly. See the dispatch block below.)

      // Auto-open terminal
      const startupTools = channel.agentConfig?.startupTools ?? ['terminal'];
      if (startupTools.includes('terminal') && terminalManager) {
        const agentPath = path.resolve(dataDir, 'sessions', channel.id);
        const cwd = channel.agentConfig?.startingFolder || agentPath;
        if (!fs.existsSync(cwd)) fs.mkdirSync(cwd, { recursive: true });
        // Fixed label `terminal_chat` so this legacy chat-side terminal can't
        // collide with a workflow Terminal node's default `terminal_1`. See
        // server/src/http/routes/jobs.ts for the matching POST /jobs path.
        const termId = terminalManager.createSession(channel.id, { cwd, jobId: job.id, label: CHAT_TERMINAL_LABEL, source: 'cron-scheduler' });
        const termSession = terminalManager.getSession(termId);
        eventBus.emit('instance:created', channel.id, {
          instanceId: termId,
          modalityType: 'terminal',
          label: termSession?.label ?? 'terminal_unknown',
          state: { cwd: termSession?.cwd || agentPath },
        });

        const startCmd = channel.agentConfig?.startingCommand;
        if (startCmd) {
          setTimeout(() => terminalManager.write(termId, startCmd.replace(/\r?\n/g, '\r') + '\r'), 500);
        }
      }
    } catch (err: any) {
      console.error(`[JobCreator] Failed to create backing channel for job ${job.id}:`, err.message);
      try { jobService.delete(job.id); } catch {}
      return null;
    }

    // Link todo to job and notify client
    if (!todo.canonicalTaskId) {
      console.warn(`[JobCreator] Todo ${todo.id} has no canonical task id — cannot link job`);
      try { jobService.delete(job.id); } catch {}
      return null;
    }
    todoService.assignCanonicalTask(todo.id, todo.assignedAgentId, job.id);

    // Synchronous handoff (see method doc): the job + channel + terminal + link
    // are now committed, so a non-awaiting caller can read the jobId here —
    // BEFORE the first `await` below — without blocking on the agent kickoff.
    opts?.onJobCreated?.(jobService.get(job.id) ?? job);

    // Emit a client-facing todo:change so the UI picks up the new assignment.
    // taskReadService.get() now propagates non-404 BE errors; the job + channel
    // + local assignment are already committed above, so a transient BE failure
    // must not roll them back — swallow and log, emit a stale-but-best-available
    // fallback event so the client at least re-renders.
    try {
      const taskReadService = new WorkspaceTaskReadService(this.deps.config, this.deps.canonicalTaskApi, todoService, jobService, eventBus);
      const refreshedTodo = await taskReadService.get(todo.id);
      if (refreshedTodo) eventBus.emit('todo:change', refreshedTodo, 'updated');
    } catch (error) {
      console.warn(`[JobCreator] Failed to read refreshed todo for ${todo.id} after assignment:`, error);
      eventBus.emit('todo:change', { ...todo, assignedAgentId: todo.assignedAgentId, jobId: job.id }, 'updated');
    }
    jobService.updateStatus(job.id, 'idle', { objective: todo.title });

    const updatedJob = jobService.get(job.id) || job;
    eventBus.emit('job:change', updatedJob, 'created');

    // The rich task-details prompt — the SAME content the legacy
    // agentRunner path uses below. Build it ONCE here so the design-loop
    // kickoff gets the full task details too (passing only `todo.title`
    // meant a design-routed scheduled task lost its description / task id /
    // attachments — the agent kicked off with almost no context).
    const taskPrompt = await this.buildPrompt(todo, todoService, dataDir);

    // Provision an isolated worktree+branch when the task opted in
    // (todo.useWorktree). Shared helper — identical logic to the interactive
    // POST /api/jobs path. Always non-fatal: a non-git project or git error
    // leaves the job in the shared checkout. The worktree is recorded on the
    // job BEFORE kickoff, so defaultCwdForJob runs the terminal inside it and
    // {{$job.gitBranch}} resolves. (Agents whose graph still contains a
    // Worktree node compose safely — that node is idempotent and reuses this
    // branch instead of creating a second one.)
    if (todo.useWorktree === true) {
      await provisionWorktreeForJob(
        { jobService, projectService: this.deps.projectService, worktreeManager: this.deps.worktreeManager, canonicalTaskExecutionStateService: this.deps.todoService },
        { jobId: job.id, projectId: updatedJob.projectId, canonicalTaskId: todo.canonicalTaskId },
      );
    }

    // Job kickoff dispatch:
    //
    // 1. Always attempt fireJobStarted first. If the agent's workflow has a
    //    job-started trigger, the workflow engine handles execution.
    // 2. If no job-started trigger is configured (fireJobStarted returns null),
    //    fall back to the legacy agentRunner.run path.
    //
    // This prevents the workflow and the legacy runner from BOTH executing on
    // job creation (which would double-run work, double-charge credits, and
    // produce duplicated chat output).
    // The kickoff dispatch is wrapped in `startNow` so the CPU admission
    // controller can run it immediately or hold it until the box has headroom.
    // A cron/scheduled start is always real agent work, so it is always
    // eligible for queuing. All inputs come from the persisted job/todo, so the
    // thunk is safe to defer.
    const startNow = async (): Promise<void> => {
    let routedToWorkflow = false;

    // Unbuilt-seed routing: if the agent's master workflow is just a trigger
    // (the planner-free `general` seed) firing it here runs an empty ~28ms
    // no-op and the goal never reaches the design loop. Hand the objective
    // to the conversational design loop instead, and SKIP fireJobStarted /
    // the legacy runner for this job (it would just no-op). Built pipelines
    // fall through to the existing behavior unchanged.
    const kickoff = await routeJobKickoff({
      jobId: job.id,
      agentEntityId: todo.assignedAgentId,
      projectId: updatedJob.projectId,
      channelId: updatedJob.channelId,
      objective: taskPrompt,
      // Cron scheduler / job creator — not a user request. Mirror the
      // job-started auth stance: no cached user token; identify as system.
      userId: 'system',
      userName: 'System',
      workflowSvc: this.deps.workflowSvc,
      agentConversationService: this.deps.agentConversationService,
      triggerRouter: this.deps.triggerRouter,
      jobService,
      serverId: this.deps.serverId,
      eventBus,
      channelService: this.deps.channelService,
      agentEntityService: this.deps.agentEntityService,
      projectService: this.deps.projectService,
      db: this.deps.db,
    });
    if (kickoff.routedToDesign) {
      // Design loop owns this job's start; it posts into the channel. Do
      // NOT also fire the empty seed and do NOT mark 'working' (no
      // workflow run will happen — mirrors agents.ts path-3 which leaves
      // the job idle until the design loop's runCloser spawns a run).
      return;
    }

    if (this.deps.triggerRouter) {
      try {
        // Detect a built job-started pipeline BEFORE firing so we can persist
        // the task message to chat FIRST — otherwise the workflow run (which
        // executes async right after fireJobStarted resolves) posts its own
        // system summary above the user's task, and on the legacy path the
        // chat is seeded by agentRunner.run below. Without this, workflow-
        // backed agents left the widget/cron chat pane EMPTY (the design-loop
        // path seeds via routeJobKickoff; this is the missing third path that
        // made the widget assign inconsistent with the Todo page).
        let willTakeOver = false;
        if (this.deps.workflowSvc) {
          try {
            const jw = this.deps.workflowSvc.getJobWorkflow(job.id);
            if (jw && shouldWorkflowTakeOver(jw.definition)) willTakeOver = true;
          } catch (inspectErr: any) {
            console.error(`[JobCreator] Failed to inspect workflow for ${job.id}:`, inspectErr.message);
          }
        }
        if (willTakeOver && updatedJob.channelId && taskPrompt) {
          channelService.addConversationMessage(updatedJob.channelId, 'user', taskPrompt, { senderId: 'system', senderName: 'System' });
          eventBus.emit('agent:message', updatedJob.channelId, {
            role: 'user' as const,
            content: taskPrompt,
            senderId: 'system',
            senderName: 'System',
          });
        }

        // Job-started is NOT user-triggered (cron scheduler / job creator),
        // so we must not pass agentRunner.getLatestAuthToken() — that returns
        // whatever user token was last cached on the singleton agentRunner,
        // which would have the workflow execute under an arbitrary user's
        // identity. Passing undefined makes the adapter fall back to its
        // boot-time service token (deps.authToken) instead.
        const wfRunId = await this.deps.triggerRouter.fireJobStarted({
          jobId: job.id,
          agentId: todo.assignedAgentId!,
          authToken: undefined,
          actingUserId: null, // the scheduler: RunHQ itself
        });
        // fireJobStarted resolves at run-create time; the engine continues
        // executing async. A non-null runId means a job-started trigger was
        // configured and the engine took responsibility for this job's start.
        if (wfRunId !== null) {
          routedToWorkflow = true;
          const workingJob = jobService.updateStatus(job.id, 'working');
          if (workingJob) eventBus.emit('job:change', workingJob, 'updated');
        }
      } catch (err: any) {
        // Workflow path errored before the run was created. Log and fall
        // through to the legacy runner so the job still makes progress.
        console.error(`[workflow] fireJobStarted failed for job ${job.id}:`, err);
      }
    }

    if (!routedToWorkflow && agentRunner && updatedJob.channelId) {
      const authToken = agentRunner.getLatestAuthToken();

      agentRunner.run(
        updatedJob.channelId,
        taskPrompt,
        authToken,
        { senderId: 'system', senderName: 'Scheduler' },
        { jobId: job.id },
      ).catch(err => {
        console.error(`[JobCreator] Agent run error for job ${job.id}:`, err.message);
      });

      const workingJob = jobService.updateStatus(job.id, 'working');
      if (workingJob) eventBus.emit('job:change', workingJob, 'updated');
    }
    };

    if (this.deps.jobAdmissionController) {
      // Durable twin of `startNow`, used only if the process dies before the
      // queue releases this job. A scheduled start is system-attributed and
      // always auto-starts, and it owns no request-scoped terminal. Without a
      // backing channel there is nothing to resume into, so we omit it and let
      // the controller take its fail-loud path.
      const resume: QueuedStartDescriptor | undefined = updatedJob.channelId
        ? {
            kind: KICKOFF_RESUME_KIND,
            payload: {
              agentId: todo.assignedAgentId ?? null,
              projectId: updatedJob.projectId ?? null,
              channelId: updatedJob.channelId,
              objective: taskPrompt,
              senderId: 'system',
              senderName: 'Scheduler',
              autoStart: true,
              terminal: null,
            } satisfies KickoffStartPayload,
          }
        : undefined;
      await this.deps.jobAdmissionController.admit(job.id, startNow, { objective: taskPrompt, resume });
    } else {
      await startNow();
    }

    return jobService.get(job.id) || updatedJob;
  }

  private async buildPrompt(todo: Todo, _todoService: TodoService, dataDir: string): Promise<string> {
    const executionContext = new TaskExecutionContextService(
      this.deps.canonicalTaskApi,
      this.deps.db,
      dataDir,
    );
    return executionContext.buildTaskDetailsBlock(todo);
  }
}
