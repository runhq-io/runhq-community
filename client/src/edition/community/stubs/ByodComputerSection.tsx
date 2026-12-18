/**
 * Community edition stand-in for `@/components/byod/ByodComputerSection` (client/build-config/edition.ts).
 * A BYOD machine is reached through RunHQ cloud's tunnels.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
export function ByodComputerSection(_props: { serverId: string }) {
  return <></>;
}
