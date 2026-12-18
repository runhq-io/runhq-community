/**
 * Community edition stand-in for `@/components/crm-settings/crmSettingsTabs` (client/build-config/edition.ts).
 * The Sales & Support settings' pages are the paid module's: a Community
 * project's settings list none.
 * Same exports and types as the original (stubs.contract.test.ts holds them
 * to it); none of its code is in a Community bundle.
 */
import type { SettingsTabOf } from '@runhq/ui';

type CrmSettingsTab = SettingsTabOf<'crm'>;

export interface CrmSettingsTabMeta {
  id: CrmSettingsTab;
  label: string;
  purpose: string;
}

export const CRM_SETTINGS_GROUPS: readonly { label: string; tabs: readonly CrmSettingsTabMeta[] }[] = [];

export const CRM_SETTINGS_TAB_META: readonly CrmSettingsTabMeta[] = [];
