/**
 * Community edition stand-in for `@/components/users/CrmView` (client/build-config/edition.ts).
 * Sales & Support (the CRM) is a paid RunHQ cloud module.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';
import type { Channel } from '@runhq/server-protocol';

interface CrmViewProps {
  projectId: string;
  serverId: string;
  todoChannels: Channel[];
}

export const CrmView: React.FC<CrmViewProps> = () => <></>;
export default CrmView;
