/**
 * useBuildLaunch — run a build prompt against the connected workspace and open
 * the resulting job.
 *
 * The store wiring for `launchBuild` (which is deliberately store-free so its
 * rollback is testable) plus the one thing every call site wants afterwards:
 * land the user on the job, watching their idea get built. Shared by the
 * pending-build launcher and the in-app "build something new" modal so those
 * two entry points can never drift into behaving differently.
 *
 * Every store and transport it reaches for is a MUTABLE GLOBAL bound to the
 * live connection, so the launch pins the workspace it started on and refuses
 * to finish anywhere else — see `stillOnSameWorkspace`.
 */
import { useCallback, useRef, useState } from 'react';
import { useConnectionStore, useJobStore, useProjectStore, useTabStore, useTodoStore } from '@runhq/ui';
import { launchBuild, type LaunchBuildResult } from '@/lib/build/launchBuild';
import { folderSlugOf } from '@/lib/build/deriveProjectName';
import type { BuildIntent } from '@/lib/build/buildIntent';

export interface LaunchOptions {
  /**
   * Asked just before navigating. A caller that let the user walk away from
   * this build mid-flight answers false: the project and job are already
   * written and cannot be recalled, but yanking the user into them after they
   * asked to forget the idea would make the dismissal a lie.
   */
  shouldReveal?: () => boolean;
}

export interface UseBuildLaunch {
  launch: (intent: BuildIntent, options?: LaunchOptions) => Promise<LaunchBuildResult | null>;
  launching: boolean;
  error: string | null;
  clearError: () => void;
  /**
   * Disown whatever is in flight and clear its visible state.
   *
   * A generation is only superseded when a NEW launch starts, so a caller that
   * stops displaying a launch without starting another — the launcher moving to
   * a workspace that is not ready yet — would otherwise still be showing the
   * old one's spinner, and would surface its failure as if it belonged to the
   * new workspace.
   */
  reset: () => void;
}

/** Every folder slug the workspace's projects already occupy. */
function takenFolderSlugs(): string[] {
  return Array.from(useProjectStore.getState().projects.values())
    .map((p) => folderSlugOf(p.startingFolder))
    .filter(Boolean);
}

/**
 * Open the new job the way the New Job dialog does — select the project, put it
 * on its Jobs tab, select the job — and let the tab-routing layer sync the URL.
 * Building the URL here would duplicate (and eventually contradict) that layer.
 */
export function revealJob(projectId: string, jobId: string): void {
  useProjectStore.getState().selectProject(projectId);
  useTabStore.getState().selectTab(projectId, 'jobs');
  useJobStore.getState().selectJob(jobId);
  // Whether the coder opens in chat or terminal is the person's own coder-pane
  // preference, snapshotted by the server when the job was created (Chat is
  // the default for a Claude Code coder) — nothing per-job to set here.
}

/** Open the project's Deploy tool: where a person deploys what was merged. */
export function revealDeploy(projectId: string): void {
  useProjectStore.getState().selectProject(projectId);
  useTabStore.getState().selectTab(projectId, 'deploy');
}

export function useBuildLaunch(): UseBuildLaunch {
  const [launching, setLaunching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Which launch owns the visible spinner and error. A caller can start a
  // second launch (a workspace switch hands the launcher a different pending
  // build) while the first is still running; the first must not then publish
  // its failure over the second's progress, which would offer Retry for a
  // build that is not the one in flight.
  const generationRef = useRef(0);

  const launch = useCallback(async (
    intent: BuildIntent,
    options?: LaunchOptions,
  ): Promise<LaunchBuildResult | null> => {
    // Pinned once, up front. Everything below is routed by the connection
    // store's CURRENT workspace, so a switch mid-flight would otherwise send
    // the job to a different machine than the project it names.
    const startedOn = useConnectionStore.getState().serverId;
    const stillOnSameWorkspace = () => useConnectionStore.getState().serverId === startedOn;

    const generation = ++generationRef.current;
    const isCurrent = () => generationRef.current === generation;
    setLaunching(true);
    setError(null);
    try {
      const result = await launchBuild(
        {
          createProject: (data) => useProjectStore.getState().createProject(data),
          createTask: (data) => useTodoStore.getState().createTodo(data),
          deleteTask: (taskId) => useTodoStore.getState().deleteTodo(taskId),
          createJob: (data) => useJobStore.getState().createJob(data),
          deleteProject: (id, confirmName) => useProjectStore.getState().deleteProject(id, confirmName),
          jobExistsForProject: async (projectId) => {
            // Asking the wrong workspace would answer about a project it has
            // never heard of — a confident "no" that is really "not here".
            if (!stillOnSameWorkspace()) throw new Error('Workspace changed');
            // `listOrThrow`, not `list`: the latter reports a 503 as an empty
            // array, and an empty array is exactly the answer that authorises
            // deleting the project. A failed request must raise, so the caller
            // can treat it as "unknown" and keep the project.
            const jobs = await window.server.jobs.listOrThrow({ projectId });
            return Array.isArray(jobs) && jobs.length > 0;
          },
          takenFolderSlugs,
          stillOnSameWorkspace,
        },
        intent,
      );
      // Navigating is only correct for the workspace the user is actually
      // looking at; a late-landing success must not yank them out of another.
      const wanted = options?.shouldReveal?.() ?? true;
      if (wanted && stillOnSameWorkspace()) revealJob(result.projectId, result.jobId);
      return result;
    } catch (err) {
      if (isCurrent()) setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      if (isCurrent()) setLaunching(false);
    }
  }, []);

  const reset = useCallback(() => {
    generationRef.current++;
    setLaunching(false);
    setError(null);
  }, []);

  return { launch, launching, error, clearError: useCallback(() => setError(null), []), reset };
}
