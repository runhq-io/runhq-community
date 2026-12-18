/**
 * Turn a build prompt into a running job: create the project, file the prompt
 * as a task on it, then start the chosen coding agent on that task.
 *
 * A TASK, not a bare job command: a build is work like any other, so it
 * belongs on the project's task list, where its status follows the job. The
 * task's description is the coder's brief (`buildBrief`), so what the coder is
 * told is visible to anyone who opens the task.
 *
 * Dependency-injected (no React, no stores) for the same reason
 * `createProjectWithRepo` is: the interesting behaviour is the ROLLBACK. A
 * project whose job failed to start is worse than no project — it is an empty
 * folder in the sidebar that looks like a build in progress and isn't. So a
 * failed launch leaves nothing behind and the user just presses the button
 * again.
 */
import type { CoderLaunchMode } from '@runhq/server-protocol';
import { buildCoderAgentName, type BuildCoderId } from './coders';
import { uniqueFolderName } from './deriveProjectName';
import { buildTaskBrief, buildTaskTitle } from './buildBrief';

export interface LaunchBuildDeps {
  createProject: (data: { name: string; folderName: string }) => Promise<string | null>;
  /**
   * Mirrors `useTodoStore().createTodo`, filed by PROJECT: the server puts it on
   * that project's task list (the client may not know the new project's task
   * channel yet).
   */
  createTask: (data: { projectId: string; title: string; description: string }) => Promise<string | null>;
  /** Mirrors `useTodoStore().deleteTodo`. */
  deleteTask: (taskId: string) => Promise<unknown>;
  /** Mirrors `useJobStore().createJob`. */
  createJob: (data: {
    projectId: string;
    todoId: string;
    agentConfig: { name: string; character: string; template: BuildCoderId };
  }) => Promise<string | null>;
  /** `confirmName` must be the project's name — the server requires it to delete. */
  deleteProject: (projectId: string, confirmName: string) => Promise<unknown>;
  /**
   * Did a job actually land for this project? Asked before rolling back,
   * because `createJob` reports "server refused" and "response never came
   * back" identically, and only one of those means nothing was written.
   */
  jobExistsForProject: (projectId: string) => Promise<boolean>;
  /**
   * Still pointed at the workspace this launch started on? The transport is a
   * mutable global bound to the live connection, so a workspace switch between
   * two awaits would send the second call somewhere else entirely.
   */
  stillOnSameWorkspace: () => boolean;
  /**
   * Folder slugs already in use on this workspace. Two projects that slugify
   * the same would be handed the SAME directory by `POST /tanks`, so the
   * launcher resolves the collision before it becomes mixed-up source files.
   */
  takenFolderSlugs: () => Iterable<string>;
}

export interface LaunchBuildRequest {
  /** Verbatim user prompt: the task's title, and quoted unedited in its brief. */
  prompt: string;
  projectName: string;
  coder: BuildCoderId;
  /** Where the coder runs, when the person chose; the server falls back to their stored preference. */
}

export interface LaunchBuildResult {
  projectId: string;
  taskId: string;
  jobId: string;
  folderName: string;
}

export async function launchBuild(
  deps: LaunchBuildDeps,
  request: LaunchBuildRequest,
): Promise<LaunchBuildResult> {
  const prompt = request.prompt.trim();
  if (!prompt) throw new Error('Describe what you want to build first');
  const name = request.projectName.trim();
  if (!name) throw new Error('Give the project a name');

  const folderName = uniqueFolderName(name, deps.takenFolderSlugs());

  const projectId = await deps.createProject({ name, folderName });
  if (!projectId) throw new Error('Failed to create the project');

  // Between the two writes the user may have switched workspaces. The transport
  // follows the live connection, so continuing would create the job on the NEW
  // workspace while naming a project that only exists on the old one.
  //
  // No rollback here, deliberately: `deleteProject` would also travel down the
  // NEW connection, where this project does not exist — it cannot undo anything
  // and has no business issuing deletes against a workspace it never wrote to.
  // The empty project stays visible in the original workspace's sidebar, which
  // is the honest outcome and one the user can clear in a click.
  if (!deps.stillOnSameWorkspace()) {
    throw new Error('Workspace changed before the build could start');
  }

  let taskId: string | null;
  try {
    taskId = await deps.createTask({
      projectId,
      title: buildTaskTitle(prompt),
      description: buildTaskBrief(prompt, name),
    });
  } catch (err) {
    await rollback(deps, projectId, name, null);
    throw err instanceof Error ? err : new Error('Failed to create the task');
  }
  if (!taskId) {
    await rollback(deps, projectId, name, null);
    throw new Error('Failed to create the task');
  }

  // Same reason as above: the job must land on the workspace holding the task.
  if (!deps.stillOnSameWorkspace()) {
    throw new Error('Workspace changed before the build could start');
  }

  let jobId: string | null;
  try {
    // An INLINE agent config, not a persistent agent: the coder is a property
    // of this build, and minting an `agent_entities` row per prompt would fill
    // the Agents page with one-off personas. The template id is what decides
    // which CLI is launched in the job's terminal — that is the whole
    // "coding-agent agnostic" promise, resolved right here.
    jobId = await deps.createJob({
      projectId,
      todoId: taskId,
      agentConfig: {
        name: buildCoderAgentName(request.coder),
        character: 'bot',
        template: request.coder,
      },
      // Sent explicitly rather than left for the server to read back from the
      // preference this same submit just saved: no write-then-read race.
    });
  } catch (err) {
    await rollback(deps, projectId, name, taskId);
    throw err instanceof Error ? err : new Error('Failed to start the build');
  }

  if (!jobId) {
    await rollback(deps, projectId, name, taskId);
    throw new Error('Failed to start the build');
  }

  return { projectId, taskId, jobId, folderName };
}

/**
 * Delete the just-created task and project — but only once we have established that no
 * job was written for it.
 *
 * The failure we are handed is ambiguous: the transport turns a 403 and a
 * connection that died after the server committed into the same "no job id".
 * Deleting on the second one is destructive in a way the first never is —
 * project deletion deliberately does not cascade, so it would strand a RUNNING
 * job pointing at a project that no longer exists. So we ask the server what
 * actually happened, and keep the project whenever the answer is yes or
 * unknown. An empty project the user can delete beats a coding agent working
 * inside a deleted one.
 *
 * `jobExistsForProject` must distinguish "the project has no jobs" from "the
 * question was not answered" — asking twice was a hedge against a listing call
 * that reported a transient non-2xx as an empty array, and hedging was never
 * sound because two back-to-back requests on one sick connection fail together.
 * The transport now raises on a failed request instead, so one answer is
 * authoritative and a raise means unknown.
 */
async function rollback(deps: LaunchBuildDeps, projectId: string, name: string, taskId: string | null): Promise<void> {
  // The workspace may have moved while the job request was in flight; a delete
  // issued down the new connection cannot undo the old one's write.
  if (!deps.stillOnSameWorkspace()) return;
  try {
    if (await deps.jobExistsForProject(projectId)) return;
  } catch {
    // Can't tell — treat it as "might have landed" and keep the project.
    return;
  }
  if (!deps.stillOnSameWorkspace()) return;
  // The task first: it names the project, and a task left pointing at a
  // deleted project would sit on no list the user can reach to clear it.
  if (taskId) await Promise.resolve(deps.deleteTask(taskId)).catch(() => {});
  await deps.deleteProject(projectId, name).catch(() => {});
}
