/**
 * What each of the Deploy section's tabs is called.
 *
 * Its own module (not DeploySection.tsx) because two places name them: the
 * section's tab strip, and the settings search, which lists each tab.
 */
import type { DeploySettingsTab } from '@runhq/ui';

export const DEPLOY_TAB_LABEL: Record<DeploySettingsTab, string> = {
  environments: 'Environments',
  audits: 'Audits',
  automation: 'Automation',
  tests: 'Tests',
};
