/**
 * Community edition stand-in for `@/pages/projectSettings/autoMergeAppUsers` (client/build-config/edition.ts).
 * App users are the widget's (paid): a Community project has no widget, so
 * there is no app user to name or add.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
export interface AutoMergeAppUser {
  id: string;
  name: string;
  detail: string;
}

export async function readAppUsers(_serverId: string, _projectId: string, _ids: readonly string[], _signal: AbortSignal): Promise<AutoMergeAppUser[]> {
  return [];
}

export async function searchAppUsers(
  _serverId: string,
  _projectId: string,
  _typed: string | undefined,
  _limit: number,
  _signal: AbortSignal,
): Promise<AutoMergeAppUser[] | null> {
  return null;
}
