/**
 * fileWorkspaceTask — file a task in a project as a member: `POST /todos`,
 * without the HTTP.
 *
 * For automations a person armed (the assistant's unattended `create_task`,
 * Fix failed deploys): the task is that member's — filed by them, in the
 * project's own ticket list with its default visibility — exactly as if they
 * had filed it, which is also what lets the work that follows be trusted as
 * theirs (auto-merge reads the task's author).
 */
import type { ToolId, Todo } from '@runhq/server-protocol';
import type { Config } from '../../config.js';
import type { ChannelService } from '../ChannelService.js';
import type { TaskStore } from '../../edition/contracts.js';
import type { WorkspaceTaskReadService } from '../WorkspaceTaskReadService.js';
import type { TodoService } from '../CanonicalTaskExecutionStateService.js';
import type { ServerEventBus } from '../../events/ServerEventBus.js';
import type { ProjectService } from '../TankService.js';
import { projectTicketList } from '../projectTicketList.js';

export interface FileWorkspaceTaskDeps {
  config: Pick<Config, 'serverId'>;
  channelService: Pick<ChannelService, 'list' | 'create'>;
  projectService: Pick<ProjectService, 'get'>;
  canonicalTaskApi: Pick<TaskStore, 'createTask' | 'addActivity'>;
  todoService: Pick<TodoService, 'ensureCanonicalTaskExecutionState'>;
  taskReadService: Pick<WorkspaceTaskReadService, 'get'>;
  eventBus: Pick<ServerEventBus, 'emit'>;
}

export interface FileWorkspaceTaskArgs {
  actor: { userId: string; userName: string };
  projectId: string;
  title: string;
  description?: string | null;
  /** Work it on its own branch (a job started on it gets a worktree and a pull request). */
  useWorktree?: boolean;
  /** The tool filing it for the member: its jobs show as that tool's. */
  origin?: ToolId | null;
}

export async function fileWorkspaceTask(deps: FileWorkspaceTaskDeps, args: FileWorkspaceTaskArgs): Promise<Todo> {
  const { config, channelService, projectService, canonicalTaskApi, todoService, taskReadService, eventBus } = deps;
  const { actor, projectId, title, description, useWorktree, origin } = args;

  // Here the project is named, so the list is the project's own ticket list
  // (made if it has none, as `POST /todos` does for a task filed by project).
  const todoChannel = projectTicketList({
    serverId: config.serverId,
    channelService,
    projectExists: (id) => !!projectService.get(id),
    eventBus,
  }, projectId);

  const canonicalTask = await canonicalTaskApi.createTask({
    workspaceProjectId: projectId,
    workspaceChannelId: todoChannel?.id ?? null,
    title,
    description: description ?? null,
    status: 'pending',
    visibility: todoChannel?.todoConfig?.defaultVisibility ?? 'private',
    isPublished: true,
    sourceType: 'workspace',
    ...(origin ? { origin } : {}),
    createdByType: 'member',
    createdById: actor.userId,
    createdByName: actor.userName,
    commentsDisabled: false,
    useWorktree: useWorktree === true,
    // Task scheduling is retired: a task is always a plain task.
    type: 'regular',
    schedule: null,
    scheduledAt: null,
    timezone: null,
  });

  const executionState = todoService.ensureCanonicalTaskExecutionState(canonicalTask);
  const todo = await taskReadService.get(executionState.todoId, actor.userId);
  if (!todo) throw new Error('The task was created but could not be read back');
  eventBus.emit('todo:change', todo, 'created');

  try {
    await canonicalTaskApi.addActivity(canonicalTask.id, {
      type: 'task_created',
      createdByType: 'member',
      createdById: actor.userId,
      createdByName: actor.userName,
    });
  } catch (err) {
    console.warn(`[fileWorkspaceTask] could not record task_created for ${canonicalTask.id}:`, err);
  }
  return todo;
}
