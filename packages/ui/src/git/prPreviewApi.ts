import type { PrPreviewStatePayload } from '@runhq/server-protocol';
import { githubCall } from './githubApi';

/**
 * REST surface for the workspace's single PR preview. `githubCall` is the
 * generic authed-JSON helper (despite the name) — same conn + error handling
 * as the rest of the per-project API modules.
 */
export const fetchPrPreviewState = (projectId: string) =>
  githubCall<PrPreviewStatePayload | null>('GET', `/api/projects/${projectId}/pr-preview`);

export const startPrPreview = (projectId: string, branch: string) =>
  githubCall<PrPreviewStatePayload>('POST', `/api/projects/${projectId}/pr-preview/start`, { branch });

/** What the stop endpoint reports back. */
export interface StopPrPreviewResult {
  /** False when the slot was no longer held by the branch the caller named. */
  stopped: boolean;
  /**
   * The live slot when `stopped` is false — the caller's view was stale, so
   * this lets it correct itself and say who actually holds the slot.
   */
  state: PrPreviewStatePayload | null;
}

/**
 * Stop the workspace's PR preview.
 *
 * `branch` scopes the stop to the preview the user is acting on. The slot is
 * shared workspace-wide, so without it a teammate who took the slot between
 * render and click would have their preview killed instead.
 *
 * `force` stops whatever holds the slot regardless. It exists so a refused stop
 * is never a dead end — the UI offers it only after a scoped stop came back
 * `stopped: false`, making a takeover an explicit second decision.
 */
export const stopPrPreview = (projectId: string, branch: string, opts?: { force?: boolean }) =>
  githubCall<StopPrPreviewResult | null>('POST', `/api/projects/${projectId}/pr-preview/stop`, {
    branch,
    ...(opts?.force ? { force: true } : {}),
  });

/** State of the caller's "notify me when the slot is free" watch. */
export interface PrPreviewWatchState {
  watching: boolean;
  /** Set by POST when there was nothing to wait for — no watch was parked. */
  alreadyFree?: boolean;
}

export const fetchPrPreviewWatch = (projectId: string) =>
  githubCall<PrPreviewWatchState>('GET', `/api/projects/${projectId}/pr-preview/watch`);

/**
 * Ask to be notified when the worktree-preview slot frees. `jobId` records
 * where the user asked from — the eventual notification deep-links back to it.
 */
export const watchPrPreview = (projectId: string, jobId: string | null) =>
  githubCall<PrPreviewWatchState>('POST', `/api/projects/${projectId}/pr-preview/watch`, {
    ...(jobId ? { jobId } : {}),
  });

export const unwatchPrPreview = (projectId: string) =>
  githubCall<PrPreviewWatchState>('DELETE', `/api/projects/${projectId}/pr-preview/watch`);
