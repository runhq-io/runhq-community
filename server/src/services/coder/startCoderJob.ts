/**
 * startCoderJob — start a coding agent (a job) on a task or a prompt, with a
 * fresh inline coder (Claude Code or Codex) or one of the server's agents:
 * `POST /api/jobs`, without the HTTP.
 *
 * Extracted from the assistant's unattended `create_job` adapter
 * (`assistant/wireUnattendedActions.ts`, an automation a person armed) so a
 * coder job started with nobody at a browser runs ONE sequence, and the same
 * one the browser's `createJob({ agentConfig: { template: coder }, createBranch })`
 * does — which is what the build launcher calls.
 *
 * What a job started here gets, from the job row itself rather than from the
 * caller remembering to ask for it:
 *
 *   - `untrusted` when its task came from outside the team
 *     (`isUntrustedTodoSource`: widget, errors, a legacy Evolve task) — such a job's
 *     terminals are confined strictly and fail closed when they cannot be;
 *   - for a task-backed job, its own `ticket-<8hex>` worktree + branch
 *     (`provisionWorktreeForJob`) — the shape the BE's pull_request webhook
 *     links PRs by;
 *   - the coder template's graph (`forkForJob(..., template)`), whose finish-up
 *     is commit → push → `runhq ready-for-review` — and its job-started
 *     trigger FIRED, which is what launches the coder, as `POST /jobs` fires
 *     it (`startWorkflow`).
 *
 * The job row, its backing channel and the assignment exist when this
 * returns; the worktree checkout and the coder kickoff continue behind the
 * answer, exactly as they do behind `POST /api/jobs`'s response — a checkout
 * and an agent start take minutes, and callers are told a job was started,
 * not that it finished.
 */

import { isUntrustedTodoSource, type AgentTemplateId, type Job, type Todo, type ToolId } from '@runhq/server-protocol';
import type { Config } from '../../config.js';
import type { DrizzleDb } from '../../db/index.js';
import type { TaskStore } from '../../edition/contracts.js';
import type { JobService } from '../JobService.js';
import type { ChannelService } from '../ChannelService.js';
import type { ProjectService } from '../TankService.js';
import type { AgentEntityService } from '../AgentEntityService.js';
import type { WorktreeManager } from '../WorktreeManager.js';
import type { TodoService } from '../CanonicalTaskExecutionStateService.js';
import type { ServerEventBus } from '../../events/ServerEventBus.js';
import type { WorkflowSubsystem } from '../../workflow/wireWorkflowSubsystem.js';
import type { AgentConversationService } from '../AgentConversationService.js';
import { TaskExecutionContextService } from '../TaskExecutionContextService.js';
import { createWorkflowChannel } from '../../workflow/channelBackfill.js';
import { routeJobKickoff } from '../../workflow/jobKickoff.js';
import { shouldWorkflowTakeOver } from '../../workflow/modifyWorkflow.js';
import { provisionWorktreeForJob, shouldProvisionWorktree } from '../../workflow/jobWorktree.js';
import { seedTitleFromText } from '../../utils/generateTitleFromDescription.js';

/** The coders a fresh inline agent can be. */
export type InlineCoder = 'claude' | 'codex';

export interface StartCoderJobDeps {
  config: Config;
  db: DrizzleDb;
  jobService: JobService;
  channelService: ChannelService;
  projectService: ProjectService;
  agentEntityService: AgentEntityService;
  worktreeManager: WorktreeManager;
  todoService: TodoService;
  canonicalTaskApi: TaskStore;
  eventBus: ServerEventBus;
  workflowSubsystem: WorkflowSubsystem | null;
  agentConversationService?: AgentConversationService | undefined;
}

export interface StartCoderJobArgs {
  /**
   * Who starts the job. `userId` null is the system: the job is
   * system-attributed, as the widget launcher's are, and the kickoff runs as
   * `system`.
   */
  actor: { userId: string | null; userName: string };
  projectId: string;
  /** The task the job works on, already read by the caller (as its viewer); null for a prompt-only job. */
  task: Todo | null;
  /** A free-form instruction: what a prompt-only job is told, an extra steer for a task-backed one. */
  prompt?: string | undefined;
  /**
   * What a TASK-BACKED job row's `objective` reads (the sidebar's and search's
   * line for the job) — the caller's to name: `POST /jobs` records the task
   * title, the unattended `create_job` its automation's prompt. Absent: left
   * unset. A task-backed coder is told its task (+ `prompt`), not this.
   *
   * A task-less job takes none: its coder is launched from the stored
   * objective (`$job.allTaskDetails` falls back to it — jobContextResolver),
   * so it records `prompt` there; a different objective would silently
   * replace what the coder is told. Name such a job with `name`.
   */
  objective?: string | undefined;
  /** The job's name (Job.name); absent: seeded from the task, else the prompt. */
  name?: string | undefined;
  /** One of the server's agents; absent ⇒ a fresh inline coder of `coder`. */
  agentId?: string | undefined;
  coder: InlineCoder;
  /** The tool starting the job for the actor (Job.origin), when one is; else inherited from the task's. */
  origin?: ToolId | null | undefined;
  /**
   * A checkout the caller made for the job (a deploy audit's snapshot of what
   * ships): the job runs in it, recorded before its coder starts. Absent: a
   * task-backed job gets its own `ticket-` worktree, a prompt-only one the
   * project's checkout.
   */
  worktree?: { branch: string; worktreePath: string } | undefined;
}

export interface StartedCoderJob {
  job: Job;
  projectName: string | null;
}

/**
 * The coder template a `coder` choice means, as an agent starter graph. The
 * names line up one-to-one today; the mapping is explicit so a new coder
 * cannot silently fall through to the `general` seed — which is a lone
 * trigger the design loop builds out conversationally, and would leave a job
 * its caller just called "started" sitting empty.
 */
export function templateForCoder(coder: InlineCoder): AgentTemplateId {
  return coder === 'codex' ? 'codex' : 'claude-code';
}

/** The persona a fresh inline coder is named after — the client's `deriveAgentName`, verbatim. */
export function agentNameForCoder(coder: InlineCoder): string {
  return coder === 'codex' ? 'Codex Coder' : 'Claude Coder';
}

/**
 * Create the job, its channel and its assignment now; provision its worktree
 * and kick its coder off behind the answer. Throws when the project or the
 * named agent does not exist, or the job's chat cannot be set up (the job is
 * then removed again: a job with no channel cannot be watched or driven).
 */
export async function startCoderJob(deps: StartCoderJobDeps, args: StartCoderJobArgs): Promise<StartedCoderJob> {
  const {
    config, db, jobService, channelService, projectService, agentEntityService,
    worktreeManager, todoService, canonicalTaskApi, eventBus, workflowSubsystem, agentConversationService,
  } = deps;
  const { actor, projectId, task, prompt, agentId, coder, origin, worktree } = args;
  if (!task && args.objective !== undefined) {
    throw new Error('A task-less job is launched from its prompt, which is what its objective records; name it with `name` instead');
  }
  const objective = task ? args.objective : (prompt || undefined);

  const project = projectService.get(projectId);
  if (!project) throw new Error(`No project with id ${projectId} on this server`);

  const agentEntity = agentId ? agentEntityService.get(agentId) : null;
  if (agentId && !agentEntity) throw new Error(`No agent with id ${agentId} on this server`);

  // The name the sidebar shows the moment the job appears — the route's
  // synchronous seed. Its async AI refinement is an attended nicety that
  // needs the requester's bearer token; unattended there is none, so the
  // seed stands.
  const seedText = task
    ? (task.description ? `${task.title}: ${task.description}` : task.title)
    : (prompt ?? '');
  const template = templateForCoder(coder);

  const job = jobService.create(
    {
      projectId,
      ...(task ? { todoId: task.id } : {}),
      ...(args.name ? { name: args.name } : seedText ? { name: seedTitleFromText(seedText) } : {}),
      ...(agentId
        ? { agentId }
        : { agentConfig: { name: agentNameForCoder(coder), character: 'bot', runtime: 'peonbot', template } }),
      untrusted: isUntrustedTodoSource(task?.sourceType),
      // As POST /jobs: the caller's origin, else the task's.
      origin: origin ?? task?.origin ?? null,
    } as Parameters<typeof jobService.create>[0],
    config.serverId,
    actor.userId,
  );

  if (objective) {
    const withObjective = jobService.updateStatus(job.id, job.status, { objective });
    if (withObjective) Object.assign(job, { objective: withObjective.objective });
  }
  // Recorded now, before anything can start the coder: its terminal opens in
  // the job's recorded worktree (defaultCwdForJob).
  if (worktree) {
    jobService.setGitBranch(job.id, worktree.branch, worktree.worktreePath);
    Object.assign(job, { gitBranch: worktree.branch, gitWorktreePath: worktree.worktreePath });
  }

  // Backing channel — the job's chat + terminal are keyed on it, so a job
  // without one renders nothing. Mirrors POST /jobs: create, link, announce,
  // give it a workflow channel, fork the graph it will run.
  let channelId: string;
  try {
    const channel = channelService.createFromAgentInput(
      {
        serverId: config.serverId,
        name: agentEntity?.name ?? agentNameForCoder(coder),
        systemPrompt: agentEntity?.systemPrompt ?? undefined,
        model: agentEntity?.model ?? undefined,
        character: (agentEntity?.character as 'bot' | undefined) ?? 'bot',
        runtime: (agentEntity?.runtime as 'peonbot' | undefined) ?? 'peonbot',
        config: agentEntity?.config ?? undefined,
      },
      undefined,
      {
        startupTools: agentEntity?.enabledTools?.length ? agentEntity.enabledTools : ['terminal'],
        startingFolder: project.startingFolder ?? undefined,
        startingCommand: agentEntity?.startingCommand ?? undefined,
        jobStartCommand: agentEntity?.jobStartCommand ?? undefined,
      },
    );
    channelId = channel.id;
    jobService.setChannelId(job.id, channel.id);
    eventBus.emit('channel:change', channel, 'created');
    const chatCh = channelService.getChatChannel(channel.id);
    if (chatCh) eventBus.emit('chat-channel:change', chatCh, 'created');
    try {
      createWorkflowChannel(db, job.id, config.serverId);
    } catch (err) {
      console.error(`[startCoderJob] workflow channel failed for ${job.id}:`, err);
    }
    try {
      workflowSubsystem?.workflowSvc.forkForJob(job.id, agentId ?? null, template);
    } catch (err) {
      console.error(`[startCoderJob] workflow fork failed for ${job.id}:`, err);
    }
  } catch (err) {
    // A job with no channel cannot be watched or driven. Undo rather than
    // report a job the person will find empty.
    try { jobService.delete(job.id); } catch { /* the create is what mattered */ }
    throw new Error(`Could not set up the job's chat: ${err instanceof Error ? err.message : String(err)}`);
  }

  // Link the task to the job — what `POST /jobs` does for a todo-backed job:
  // the task now names its job, and every viewer hears it.
  if (task?.canonicalTaskId) {
    const assigned = todoService.assignCanonicalTask(task.id, agentId ?? null, job.id);
    if (assigned) {
      eventBus.emit('todo:change', {
        ...task,
        assignedAgentId: assigned.assignedAgentId ?? null,
        jobId: assigned.jobId ?? null,
        updatedAt: Math.max(task.updatedAt, assigned.updatedAt),
      }, 'updated');
    }
  }

  const created = jobService.get(job.id) ?? job;
  eventBus.emit('job:change', created, 'created');

  /**
   * What `POST /jobs` does once the router answers that the job is not the
   * design loop's: a graph with a job-started trigger and real work — the
   * coder templates' (trigger → the terminal that launches the coder) — takes
   * over: the task goes in as the first message, the job is working, and the
   * trigger fires. The router leaves that to its caller; without it the job
   * had its branch and its graph and sat idle with nothing running (ticket
   * 4fd0d085: every job an automation started). A graph with
   * nothing to run only gets the message, as the route's persist-only path.
   */
  const startWorkflow = async (target: string, content: string | null, sender: { senderId: string; senderName: string }): Promise<void> => {
    const graph = workflowSubsystem?.workflowSvc.getJobWorkflow(job.id)?.definition;
    if (content) {
      channelService.addConversationMessage(target, 'user', content, sender);
      eventBus.emit('agent:message', target, { role: 'user' as const, content, ...sender });
    }
    if (!workflowSubsystem || !graph || !shouldWorkflowTakeOver(graph)) return;
    const working = jobService.updateStatus(job.id, 'working');
    if (working) eventBus.emit('job:change', working, 'updated');
    await workflowSubsystem.triggerRouter.fireJobStarted({ jobId: job.id, agentId: agentId ?? null, actingUserId: actor.userId });
  };

  // Everything below is the route's `continueStart()`.
  const taskExecutionContext = new TaskExecutionContextService(canonicalTaskApi, db, config.dataDir);
  void (async () => {
    try {
      // A task-seeded job runs on its own branch — the browser passes
      // `createBranch: true` with the task id.
      if (!worktree && shouldProvisionWorktree(task ? true : undefined, task?.useWorktree)) {
        const provisioned = await provisionWorktreeForJob(
          { jobService, projectService, worktreeManager, canonicalTaskExecutionStateService: todoService },
          { jobId: job.id, projectId, canonicalTaskId: task?.canonicalTaskId },
        );
        if (provisioned) {
          const updated = jobService.get(job.id);
          if (updated) eventBus.emit('job:change', updated, 'updated');
        }
      }

      // The unified objective: the rich task-execution prompt for a
      // task-backed job (which folds the task's details in), else the
      // free-form prompt.
      const content = task
        ? await taskExecutionContext.buildTaskExecutionPrompt(task, prompt)
        : (prompt ?? null);
      const kickedOff = jobService.get(job.id) ?? created;
      const kickoffChannelId = kickedOff.channelId ?? channelId;
      const senderId = actor.userId ?? 'system';
      const kickoff = await routeJobKickoff({
        jobId: job.id,
        agentEntityId: agentId ?? null,
        projectId: kickedOff.projectId,
        channelId: kickoffChannelId,
        objective: content,
        // A system start runs as `system`, as the widget launcher's do.
        userId: senderId,
        userName: actor.userName,
        workflowSvc: workflowSubsystem?.workflowSvc,
        agentConversationService,
        triggerRouter: workflowSubsystem?.triggerRouter,
        jobService,
        serverId: config.serverId,
        eventBus,
        channelService,
        agentEntityService,
        projectService,
        db,
      });
      if (!kickoff.routedToDesign) await startWorkflow(kickoffChannelId, content, { senderId, senderName: actor.userName });
    } catch (err) {
      console.error(`[startCoderJob] start of job ${job.id} failed behind the answer:`, err);
    }
  })();

  return { job: created, projectName: project.name ?? null };
}
