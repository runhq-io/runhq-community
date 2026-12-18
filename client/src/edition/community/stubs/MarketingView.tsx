/**
 * Community edition stand-in for `@/components/marketing/MarketingView` (client/build-config/edition.ts).
 * Marketing is a paid RunHQ cloud module.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';

interface MarketingViewProps {
  projectId: string;
  serverId?: string;
}

export const MarketingView: React.FC<MarketingViewProps> = () => <></>;
export default MarketingView;
