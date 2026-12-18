/**
 * Community edition stand-in for `@/components/server/MigrateHostModal` (client/build-config/edition.ts).
 * Host migration moves RunHQ cloud machines.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
export function MigrateHostModal(_props: {
  serverId: string;
  onClose: () => void;
  onMigrationStarted: () => void;
}) {
  return <></>;
}
