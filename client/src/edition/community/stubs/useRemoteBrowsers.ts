/**
 * Community edition stand-in for `@/hooks/useRemoteBrowsers` (client/build-config/edition.ts).
 * A member's own browser — through a remote-browser extension, or RunHQ Browser in RunHQ desktop — is
 * connected through RunHQ cloud (server/src/ee/): a Community member has none,
 * so a job never offers "Use my browser".
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
export function useHasOwnBrowser(): boolean {
  return false;
}
