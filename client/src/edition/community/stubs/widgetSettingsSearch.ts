/**
 * Community edition stand-in for `@/components/widget/widgetSettingsSearch` (client/build-config/edition.ts).
 * The widget's pages (the public page, SDK, Widget, Forum, Roles) are RunHQ
 * cloud's: no settings of theirs to find.
 * Same exports and types as the original (stubs.contract.test.ts holds them to it).
 */
import type { SettingsField } from '@/pages/projectSettings/settingsSearch';

export const PUBLIC_PAGE_SETTINGS_FIELDS: readonly SettingsField[] = [];
export const WIDGET_SETTINGS_FIELDS: readonly SettingsField[] = [];
