import type {
  PreviewSetupSuggestion,
  ProgressionProposal,
} from '@runhq/server-protocol';
import { AI_SIGN_IN_REQUIRED_CODE, useServerStatusStore, workspaceConnection } from '@runhq/ui';

/**
 * The wand REST surface of the workspace server — everything that reads the
 * project's CODE and proposes something from it.
 *
 * Plain module functions (no React) mirroring {@link githubApi}: each asks the
 * server to investigate the project and return a suggestion for a screen to
 * pre-fill. Nothing is persisted server-side by any of them; what the user
 * keeps is saved through whichever API owns it (the project PATCH for Preview
 * and Deploy, the BE's funnel API for a progression).
 */

/**
 * POST one wand route of the connected workspace and unwrap its suggestion.
 * Exported for an edition's own wands (the SDK's stack detection), which share
 * the transport and the sign-in recheck.
 */
export async function postWand<T>(suffix: string, body?: unknown): Promise<T> {
  const c = workspaceConnection();
  if (!c) throw new Error('Not connected to a workspace server');
  const res = await fetch(c.buildUrl(suffix), {
    method: 'POST',
    headers: c.getHeaders(body !== undefined ? 'application/json' : undefined),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.success === false) {
    // No model to answer with: re-read the server's AI state, so the sign-in row shows.
    if (data?.code === AI_SIGN_IN_REQUIRED_CODE) void useServerStatusStore.getState().recheckServerInfo();
    throw new Error(data?.error ?? `Request failed: ${res.status}`);
  }
  return data.data as T;
}

/** Ask the server how this project runs locally for preview. */
export const analyzePreviewSetup = (projectId: string): Promise<PreviewSetupSuggestion> =>
  postWand<PreviewSetupSuggestion>(`/api/projects/${projectId}/setup/analyze-preview`);

/**
 * Ask the server how this project is deployed. Shared with the app's Deploy
 * settings (`@runhq/ui`), which reach the server through the same pinned helper.
 */
export { analyzeDeploySetup } from '@runhq/ui';

/**
 * Ask the server to propose the milestones a user passes through in this
 * product, for the Analytics tab's funnel.
 *
 * `knownEventNames` is what the product ALREADY sends, read from the BE by the
 * caller and passed down: the workspace server has no access to that telemetry
 * and should not learn to reach it, and without the list the analyzer invents a
 * second vocabulary for milestones the code already reports.
 */
export const analyzeProgression = (
  projectId: string,
  input: {
    knownEventNames?: string[];
    /** Feedback on a revision: what to change about the steps on screen. */
    instructions?: string | null;
    /** The steps on screen, so feedback REVISES them instead of starting over. */
    currentSteps?: Array<{ label: string; eventName: string }>;
  } = {},
): Promise<ProgressionProposal> =>
  postWand<ProgressionProposal>(`/api/projects/${projectId}/analytics/propose-progression`, input);
