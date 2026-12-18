/**
 * The seven unattended actions, bound to this workspace's services.
 *
 * `UnattendedActionExecutor` is deliberately service-free: every action is a
 * narrow function it is handed, so the executor's own rules (validate the
 * model's JSON, check the permission the route checks, turn a failure into a
 * sentence rather than a throw) are testable without a workspace. This module
 * is the other half — the adapters that satisfy those functions from the
 * services `server.ts` already runs.
 *
 * Each adapter mirrors what its HTTP route does AROUND the service call, and
 * nothing more: the route's channel resolution, its actor attribution, its
 * refusal of a status regression, its event emissions. It does NOT go through
 * HTTP — an automation has no session to authenticate with, and the permission
 * a route would have enforced is enforced by the executor's `permits` instead
 * (`ACTION_PERMISSIONS`), against the person who armed the automation.
 *
 * The precedent for reaching the product path without a request is
 * `startHarnessJob` (`http/routes/tests-harness.ts`), which drives the real
 * QuickTask creation sequence the same way.
 */

import {
  isStatusRegression,
  isTerminalStatus,
  todoStatusLabel,
  type BaseBranchSyncResult,
  type PermissionFlag,
  type Todo,
} from '@runhq/server-protocol';
import type { Config } from '../config.js';
import type { RoleService } from '../services/RoleService.js';
import type { JobService } from '../services/JobService.js';
import type { ChannelService } from '../services/ChannelService.js';
import type { ProjectService } from '../services/TankService.js';
import type { AgentEntityService } from '../services/AgentEntityService.js';
import type { WorktreeManager } from '../services/WorktreeManager.js';
import type { DeployService } from '../services/DeployService.js';
import type { TaskStore } from '../edition/contracts.js';
import type { WorkspaceTaskReadService } from '../services/WorkspaceTaskReadService.js';
import type { TodoService } from '../services/CanonicalTaskExecutionStateService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { DrizzleDb } from '../db/index.js';
import type { WorkflowSubsystem } from '../workflow/wireWorkflowSubsystem.js';
import type { AgentConversationService } from '../services/AgentConversationService.js';
import type { GitHubCredentials } from '../edition/contracts.js';
import { linkRepoRef } from '../services/github/repoRef.js';
import type { PrMergeRegistry } from '../services/github/PrMergeRegistry.js';
import type { ProjectRepoService } from '../services/repo/ProjectRepoService.js';
import type { UnattendedActionDeps, UnattendedActor, OpenPullRequestOutcome } from './UnattendedActionExecutor.js';

import { driveJobMessage } from '../services/coder/driveJobMessage.js';
import { assertMayActOnJob, JobPrivacyError, type JobActGuard } from '../services/privacy/JobPrivacy.js';
import { privateTaskRefusal, type TaskPrivacy } from '../services/taskPrivacy.js';
import { executeMergePullRequest } from '../services/github/mergeExecutor.js';
import { startCoderJob } from '../services/coder/startCoderJob.js';
import { fileWorkspaceTask } from '../services/coder/fileWorkspaceTask.js';
import { humanizeOpenPrError } from '../http/routes/jobs.js';
import type { ApprovalGatePolicy } from '../edition/agentSafety.js';
import { gateFor, type ApprovalGate } from '../services/agentSafety/approvalGate.js';

export interface UnattendedWiringDeps {
  config: Config;
  db: DrizzleDb;
  roleService: RoleService;
  /** Live-socket owner check — the same seam every other offline permission read uses. */
  isOwner: (userId: string) => boolean;
  /**
   * Who may act on which job (services/privacy/JobPrivacy.ts): an automation acts as the member who armed it, and a
   * teammate's private job is not theirs to message or open a pull request for.
   */
  privacy: JobActGuard;
  /** A task a private job works is its member's to change (services/taskPrivacy.ts). Absent: nothing is private. */
  taskPrivacy?: TaskPrivacy;
  jobService: JobService;
  channelService: ChannelService;
  projectService: ProjectService;
  agentEntityService: AgentEntityService;
  worktreeManager: WorktreeManager;
  todoService: TodoService;
  canonicalTaskApi: TaskStore;
  taskReadService: WorkspaceTaskReadService;
  deployService: DeployService;
  eventBus: ServerEventBus;
  workflowSubsystem: WorkflowSubsystem | null;
  agentConversationService?: AgentConversationService;
  github?: Pick<GitHubCredentials, 'mergePullRequest' | 'getPullRequest'> | null;
  projectRepoService?: ProjectRepoService;
  prMergeRegistry?: PrMergeRegistry;
  /**
   * The edition's approval gates (agentSafety/approvalGate.ts). Under
   * Community's policy a deploy the assistant starts waits for a person.
   * Absent: no gate (Cloud).
   */
  approvals?: { policy: ApprovalGatePolicy; gate?: ApprovalGate };
}

export function buildUnattendedActionDeps(deps: UnattendedWiringDeps): UnattendedActionDeps {
  const {
    config, db, roleService, isOwner, privacy, taskPrivacy, jobService, channelService, projectService,
    agentEntityService, worktreeManager, todoService, canonicalTaskApi, taskReadService,
    deployService, eventBus, workflowSubsystem, agentConversationService,
    github, projectRepoService, prMergeRegistry, approvals,
  } = deps;
  const approveDeploy = approvals ? gateFor(approvals.policy, approvals.gate, 'deploy') : null;

  /** The project a task/job belongs to, by name, for an action-log line. */
  const projectName = (projectId: string | null | undefined): string | null =>
    projectId ? projectService.get(projectId)?.name ?? null : null;

  /**
   * `GET /jobs/:id/branch-work-state`, as the open-pr preflight reads it: null
   * when the job never got a worktree (an older shared-checkout job), in which
   * case the BE's own refusal is the only answer available.
   */
  const branchWorkState = async (job: { projectId?: string | null; gitWorktreePath?: string | null }) => {
    if (!job.gitWorktreePath) return null;
    const project = job.projectId ? projectService.get(job.projectId) : null;
    const baseBranch = project?.baseBranch ?? project?.github?.defaultBranch ?? null;
    try {
      return await worktreeManager.getBranchWorkState(job.gitWorktreePath, baseBranch);
    } catch (err) {
      console.warn('[unattended] could not read branch work-state:', err);
      return null;
    }
  };

  return {
    // -----------------------------------------------------------------------
    // permits — the one place the attended path's route permission still lands.
    // Same ladder as the assistant's own `hasServerPermission` seam: an owner
    // may do anything, a server with no auth gates nothing, otherwise the
    // person's roles decide.
    // -----------------------------------------------------------------------
    permits: (actor: UnattendedActor, permission: PermissionFlag): boolean =>
      isOwner(actor.userId)
      || config.authMode === 'none'
      || roleService.hasServerPermission(config.serverId, actor.userId, permission),

    // -----------------------------------------------------------------------
    // create_job — `POST /api/jobs`, without the HTTP (`startCoderJob`).
    // -----------------------------------------------------------------------
    createJob: async ({ actor, projectId, taskId, prompt, agentId, coder }) => {
      // Read as the person who armed the automation: the task they can see.
      // Always a task — the executor files a prompt as one first — so the job
      // gets its own branch (`startCoderJob` provisions one for every task).
      const task: Todo | null = await taskReadService.getFromSnapshotOrRemote(taskId, actor.userId) ?? null;
      if (!task) throw new Error(`No task with id ${taskId} on this server`);

      const { job, projectName } = await startCoderJob(
        {
          config, db, jobService, channelService, projectService, agentEntityService,
          worktreeManager, todoService, canonicalTaskApi, eventBus, workflowSubsystem, agentConversationService,
        },
        {
          actor,
          projectId,
          task,
          prompt,
          // The automation's steer when it gave one, else — as `POST /jobs`
          // records a task-backed job — its task's title.
          objective: prompt ?? task.title,
          agentId,
          coder: coder === 'codex' ? 'codex' : 'claude',
        },
      );

      return {
        jobId: job.id,
        name: job.name ?? null,
        // A job seeded from a visitor's ticket carries their words in its name;
        // the executor names it by id for the unattended turn (R94).
        untrusted: job.untrusted === true,
        projectName,
      };
    },

    // -----------------------------------------------------------------------
    // send_job_message — `POST /jobs/:id/message`, without the HTTP.
    // -----------------------------------------------------------------------
    sendJobMessage: async ({ actor, jobId, text }) => {
      const job = jobService.get(jobId);
      if (!job) throw new Error(`No job with id ${jobId} on this server`);
      if (!job.channelId) throw new Error('This job has no chat channel, so there is nothing to speak into');
      const triggerRouter = workflowSubsystem?.triggerRouter;
      if (!triggerRouter) throw new Error('Coder messaging is not available on this server');

      const dispatch = await driveJobMessage(
        {
          privacy,
          jobService,
          channelService,
          eventBus,
          triggerRouter,
          ...(workflowSubsystem?.workflowSvc ? { workflowSvc: workflowSubsystem.workflowSvc } : {}),
        },
        {
          job: { ...job, channelId: job.channelId },
          instruction: text,
          reopenSummary: 'Reopened by a message in its chat',
          conversationId: `job-message:${job.id}`,
          logTag: 'job-message',
          sender: { senderId: actor.userId, senderName: actor.userName },
          actingUserId: actor.userId,
          origin: 'member',
        },
      );

      return {
        delivered: dispatch.dispatched,
        jobName: job.name ?? null,
        untrusted: job.untrusted === true,
        projectId: job.projectId ?? null,
      };
    },

    // -----------------------------------------------------------------------
    // create_task — `POST /todos`, without the HTTP.
    // -----------------------------------------------------------------------
    createTask: async ({ actor, projectId, title, description, useWorktree }) => {
      const project = projectService.get(projectId);
      if (!project) throw new Error(`No project with id ${projectId} on this server`);

      const todo = await fileWorkspaceTask(
        { config, channelService, projectService, canonicalTaskApi, todoService, taskReadService, eventBus },
        { actor, projectId, title, description: description ?? null, useWorktree: useWorktree === true },
      );

      return { taskId: todo.id, title: todo.title, projectName: project.name ?? null };
    },

    // -----------------------------------------------------------------------
    // update_task_status — `PATCH /todos/:id`, without the HTTP.
    // -----------------------------------------------------------------------
    updateTaskStatus: async ({ actor, taskId, status }) => {
      const existing = await taskReadService.get(taskId, actor.userId);
      if (!existing) throw new Error(`No task with id ${taskId} on this server`);
      if (!existing.canonicalTaskId) throw new Error('This task is not linked to a tracked record, so its status cannot be changed');
      // A task a private browser job works is its member's to change, as on the route (services/taskPrivacy.ts).
      const privateRefusal = privateTaskRefusal(taskPrivacy, jobService, existing, actor.userId);
      if (privateRefusal) throw new JobPrivacyError(privateRefusal.error);

      const projectId = existing.projectId
        ?? (existing.channelId ? channelService.get(existing.channelId)?.projectId ?? null : null);
      const project = projectId ? projectService.get(projectId) : null;
      const environments = project?.deployConfig?.environments ?? [];

      // The route asks the person to confirm a regression out of a shipped
      // status, because it is a one-way door. Nobody is here to ask, so it is
      // refused with the route's own sentence and left for someone.
      if (isStatusRegression(existing.status, status, environments)) {
        const fromLabel = todoStatusLabel(existing.status, environments);
        const toLabel = todoStatusLabel(status, environments);
        throw new Error(
          `This task is already ${fromLabel}. Moving it to ${toLabel} discards that, and no future deploy will restore it. ` +
          'Nobody is at the keyboard to confirm that, so it was left alone — say so and leave it for someone.',
        );
      }

      await canonicalTaskApi.updateTask(existing.canonicalTaskId, {
        workspaceProjectId: projectId,
        workspaceProjectName: project?.name ?? null,
        status,
        completedAt: isTerminalStatus(status) ? new Date().toISOString() : null,
        last_interactor_user_id: actor.userId,
        actingUserId: actor.userId,
      } as Parameters<typeof canonicalTaskApi.updateTask>[1]);

      const updated = await taskReadService.get(existing.id, actor.userId);
      if (!updated) throw new Error('The task was updated but could not be read back');
      eventBus.emit('todo:change', updated, 'updated', {
        oldStatus: existing.status !== updated.status ? existing.status : undefined,
      });

      if (updated.status !== existing.status) {
        try {
          await canonicalTaskApi.addActivity(existing.canonicalTaskId, {
            type: 'status_change',
            metadata: { from: existing.status, to: updated.status },
            createdByType: 'member',
            createdById: actor.userId,
            createdByName: actor.userName,
          });
        } catch (err) {
          console.warn(`[unattended] could not record status_change for ${existing.canonicalTaskId}:`, err);
        }
      }

      return {
        taskId: updated.id,
        status: updated.status,
        title: updated.title ?? null,
        // What the executor needs to name a visitor's ticket without its words (R94).
        sourceType: updated.sourceType,
        visibility: updated.visibility,
        publicTitle: updated.publicTitle ?? null,
        sensitivityStatus: updated.sensitivityStatus,
        previousStatus: existing.status,
        projectId: projectId ?? null,
      };
    },

    // -----------------------------------------------------------------------
    // open_pull_request — the `POST /jobs/:id/open-pr` path.
    // -----------------------------------------------------------------------
    openPullRequest: async ({ actor, jobId, confirmPush }): Promise<OpenPullRequestOutcome> => {
      const job = jobService.get(jobId);
      if (!job) throw new Error(`No job with id ${jobId} on this server`);
      // Pushing its branch and opening its pull request act on the job: its member's alone when it is private.
      assertMayActOnJob(privacy, actor.userId, job.id);

      const workState = await branchWorkState(job);
      if (workState) {
        if (workState.classification === 'empty') {
          return {
            opened: false,
            code: 'empty',
            error: 'No committed work on this branch yet — the agent is still working or waiting on you.',
            workState,
          };
        }
        if (!confirmPush && (workState.classification === 'uncommitted' || workState.classification === 'unpushed')) {
          return { opened: false, code: 'needs_push', error: 'This branch has work that hasn’t been pushed yet.', workState };
        }
        if (confirmPush && job.gitWorktreePath) {
          // Push only. The route commits the working tree as well, but ONLY on
          // an authorization that carries a commit message a person typed —
          // and there is no person. Uncommitted files are left where they are.
          try {
            await worktreeManager.push(job.gitWorktreePath);
          } catch (err) {
            return {
              opened: false,
              code: 'failed',
              error: `Couldn’t push the branch: ${err instanceof Error ? err.message : String(err)}`,
              workState,
            };
          }
        }
      }

      if (!job.todoId) {
        return { opened: false, code: 'failed', error: 'This job is not linked to a task, so a pull request can’t be opened for it.' };
      }
      const todo = await taskReadService.get(job.todoId, actor.userId);
      if (!todo?.canonicalTaskId) {
        return { opened: false, code: 'failed', error: 'This task is not linked to a tracked branch, so a pull request can’t be opened.' };
      }

      const result = await canonicalTaskApi.requestPullRequest(todo.canonicalTaskId);
      if (!result) {
        return { opened: false, code: 'failed', error: 'Couldn’t open a pull request — GitHub isn’t connected for this project.' };
      }
      if (result.status === 'skipped') {
        const reason = result.reason || 'Couldn’t open a pull request.';
        return {
          opened: false,
          code: /no\s+(pushed\s+)?commits?/i.test(reason) ? 'no_pushed_commits' : 'failed',
          error: reason,
          workState,
        };
      }
      if (result.status === 'error') {
        return { opened: false, code: 'failed', error: humanizeOpenPrError(result.message) };
      }
      return {
        opened: true,
        prNumber: result.prNumber ?? null,
        url: result.url ?? null,
        jobName: job.name ?? null,
        untrusted: job.untrusted === true,
        projectId: job.projectId ?? null,
      };
    },

    // -----------------------------------------------------------------------
    // merge_pull_request — `executeMergePullRequest`, as the repo route calls it.
    // -----------------------------------------------------------------------
    mergePullRequest: async ({ actor, projectId, number, method }) => {
      if (!github || !projectRepoService) throw new Error('GitHub is not configured on this server');
      const project = projectService.get(projectId);
      const link = project?.github;
      if (!link) throw new Error('This project is not linked to a GitHub repository');

      const data: { merged: boolean; message: string; baseSync: BaseBranchSyncResult | null } =
        await executeMergePullRequest(
          {
            privacy,
            github,
            projectRepoService,
            jobService,
            eventBus,
            ...(prMergeRegistry ? { prMergeRegistry } : {}),
            serverId: config.serverId,
          },
          {
            projectId,
            link: linkRepoRef(link),
            prNumber: number,
            method,
            baseRef: project?.baseBranch ?? link.defaultBranch ?? null,
            headRef: null,
            actor: { userId: actor.userId, userName: actor.userName },
          },
        );

      return { merged: data.merged, message: data.message, baseSync: data.baseSync };
    },

    // -----------------------------------------------------------------------
    // deploy_project — `DeployService.trigger`, as the deploy route calls it.
    // -----------------------------------------------------------------------
    deployProject: async ({ actor, projectId, environmentId, skipTests }) => {
      if (approveDeploy) {
        const decision = await approveDeploy({
          projectId,
          jobId: null,
          subject: environmentId,
          summary: `The assistant wants to deploy ${projectName(projectId) ?? 'this project'} (${environmentId}).`,
        });
        if (decision === 'deny') throw new Error('The deploy was not approved.');
      }
      const record = await deployService.trigger({
        projectId,
        environmentId,
        userId: actor.userId,
        userName: actor.userName,
        skipTests,
      });
      return {
        recordId: record.id,
        environmentName: record.environmentName || environmentId,
        outcome: record.outcome ?? null,
        projectName: projectName(projectId),
      };
    },
  };
}
