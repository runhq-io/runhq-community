/**
 * Which kinds of workspace the app shows, and how to tell them apart.
 *
 *   remote — a machine RunHQ provisions and runs (Fly).
 *   byod   — the user's own machine running the workspace image; RunHQ only
 *            routes to it. It cannot be woken, resized, moved or rebuilt.
 *   local  — legacy self-registered servers; hidden (they still count against
 *            the plan's limit, see CreateServerModal's "hidden servers" note).
 */
type WithDeploymentType = { deploymentType?: string | null } | null | undefined;

export function isUserFacingServer(server: WithDeploymentType): boolean {
  return server?.deploymentType === 'remote' || server?.deploymentType === 'byod';
}

export function isByodServer(server: WithDeploymentType): boolean {
  return server?.deploymentType === 'byod';
}
