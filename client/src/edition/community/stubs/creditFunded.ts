/**
 * Community edition stand-in for `@/components/billing/creditFunded` (client/build-config/edition.ts).
 * RunHQ AI credit is billed by RunHQ cloud: a Community account has none to
 * fund, so it never is.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
export async function creditFundedAfterSync(): Promise<boolean> {
  return false;
}
