/**
 * Community edition stand-in for `@/components/server/CapacityBlockedPanel` (client/build-config/edition.ts).
 * A host out of capacity, and the host migration that clears it, are RunHQ
 * cloud's machines: a Community server runs on its owner's own host.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
interface CapacityBlockedPanelProps {
  reason?: string | null;
  lastFailure?: { at: string; error: string | null } | null;
  onMigrate: () => void;
  className?: string;
}

export function CapacityBlockedPanel(_props: CapacityBlockedPanelProps) {
  return <></>;
}
