/**
 * Community edition stand-in for `@/components/MfaEnforcementBanner` (client/build-config/edition.ts).
 * A server's two-factor requirement is RunHQ cloud's account policy: a
 * Community server's local accounts have none to enforce.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
export function MfaEnforcementBanner() {
  return <></>;
}
