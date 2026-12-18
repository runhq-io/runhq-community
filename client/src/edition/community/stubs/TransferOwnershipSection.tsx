/**
 * Community edition stand-in for `@/pages/serverSettings/TransferOwnershipSection` (client/build-config/edition.ts).
 * Ownership transfers move a server between RunHQ cloud accounts.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';

interface TransferOwnershipSectionProps {
  serverId: string;
}

export const TransferOwnershipSection: React.FC<TransferOwnershipSectionProps> = () => <></>;
