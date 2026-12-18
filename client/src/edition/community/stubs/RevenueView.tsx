/**
 * Community edition stand-in for `@/components/revenue/RevenueView` (client/build-config/edition.ts).
 * Revenue is a paid RunHQ cloud module.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';

interface RevenueViewProps {
  projectId: string;
  serverId: string | null | undefined;
}

export const RevenueView: React.FC<RevenueViewProps> = () => <></>;
export default RevenueView;
