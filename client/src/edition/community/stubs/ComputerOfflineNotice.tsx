/**
 * Community edition stand-in for `@/components/computers/ComputerOfflineNotice` (client/build-config/edition.ts).
 * Computers are reached through RunHQ cloud's tunnels.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type { EditionWire } from '@runhq/ui';

interface ComputerOfflineNoticeProps {
  serverId: string;
  computer: EditionWire<'serverComputer'>;
  isOwner: boolean;
  onBackOnline: () => void;
}

export function ComputerOfflineNotice(_props: ComputerOfflineNoticeProps) {
  return <></>;
}
