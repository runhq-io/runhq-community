import type { DeploySetupSuggestion } from '@runhq/server-protocol';
import { mutateJson } from '../git/repoApi';

/**
 * Deploy settings' Auto-detect: ask the workspace server to read the project's
 * code and propose how it deploys. Nothing is persisted server-side; what the
 * person keeps is saved with the project record (`deployConfig`).
 *
 * Goes through the repo transport's machine-pinned request helper (the same
 * one the Git surface uses), so the web and the app reach the same machine.
 * Throws on any failure, with the server's reason when it gave one.
 */
export async function analyzeDeploySetup(projectId: string): Promise<DeploySetupSuggestion> {
  const suggestion = await mutateJson<DeploySetupSuggestion>(
    `/api/projects/${encodeURIComponent(projectId)}/setup/analyze-deploy`,
    'POST',
    {},
  );
  if (!suggestion) throw new Error('Automatic setup returned nothing.');
  return suggestion;
}
