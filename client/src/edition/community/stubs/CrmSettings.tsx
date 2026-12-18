/**
 * Community edition stand-in for `@/components/crm-settings/CrmSettings` (client/build-config/edition.ts).
 * Sales & Support settings (email, phone, Stripe, pipelines) are a paid RunHQ cloud module.
 * Same exports and props as the original (stubs.contract.test.ts holds them
 * to it); renders nothing, and none of the original's code is in a Community
 * bundle.
 */
import type React from 'react';
import type { SettingsTabOf } from '@runhq/ui';

type CrmSettingsTab = SettingsTabOf<'crm'>;

interface CrmSettingsProps {
  serverId: string;
  projectId: string;
  tab?: CrmSettingsTab;
  onTabChange?: (tab: CrmSettingsTab) => void;
  embedded?: boolean;
  onActiveTabChange?: (tab: CrmSettingsTab) => void;
  resetKey?: number;
}

export const CrmSettings: React.FC<CrmSettingsProps> = () => <></>;
export default CrmSettings;
