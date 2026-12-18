/**
 * Community edition stand-in for `@/lib/softphone/callInProgress` (client/build-config/edition.ts).
 * Phone calls are Sales & Support's (paid): a Community app never has one up.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
export function callInProgress(): boolean {
  return false;
}
