/**
 * Community edition stand-in for `@/components/byod/ByodOfflineNotice` (client/build-config/edition.ts).
 * A BYOD machine is reached through RunHQ cloud's tunnels.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type { ByodHostOs } from '@/pages/machineOfflineRefusal';

interface ByodOfflineNoticeProps {
  serverId: string;
  serverName: string;
  isOwner: boolean;
  neverConnected: boolean;
  containerName: string | null;
  hostOs: ByodHostOs | null;
  onBackOnline: () => void;
}

export function ByodOfflineNotice(_props: ByodOfflineNoticeProps) {
  return <></>;
}
