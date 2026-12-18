/**
 * Community edition stand-in for `@/components/dashboard/ServerSpendCard` (client/build-config/edition.ts).
 * A server's spend is RunHQ cloud's billing: a Community server bills nothing,
 * so its dashboard has no spend card.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
export function ServerSpendCard(_props: { serverId: string; onOpenUsage: () => void }) {
  return <></>;
}
