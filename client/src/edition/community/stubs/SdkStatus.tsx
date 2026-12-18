/**
 * Community edition stand-in for `@/components/dashboard/SdkStatus` (client/build-config/edition.ts).
 * The RunHQ SDK (the widget's script and the backend's secret) reports to
 * RunHQ cloud: a Community project has no SDK to show set up.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';
import type { ServerDashboardSdk } from '@/api/serverDashboardApi';
import type { DashboardDensity } from '@/components/dashboard/cardContext';

export interface SdkStatusProps {
  state: 'pending' | 'unavailable' | 'answered';
  sighting: ServerDashboardSdk | undefined;
  projectName: string;
  density: DashboardDensity;
  onOpenSettings: () => void;
}

export const SdkStatus: React.FC<SdkStatusProps> = () => <></>;
