/**
 * Community edition stand-in for `@/components/analytics/AnalyticsView` (client/build-config/edition.ts).
 * Analytics is a paid RunHQ cloud module.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';

interface AnalyticsViewProps {
  projectId: string;
  serverId?: string;
}

export const AnalyticsView: React.FC<AnalyticsViewProps> = () => <></>;
export default AnalyticsView;
