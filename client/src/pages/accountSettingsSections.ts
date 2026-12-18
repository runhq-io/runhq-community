/**
 * The account-settings sections — ONE vocabulary for the two surfaces that
 * navigate them: the standalone `/settings` page (its own sidebar) and the
 * Home hub's ACCOUNT group (`/server/:id/home/settings/<section>`), which
 * renders the same page one section at a time. Adding a section here adds it
 * to both; neither keeps a private copy of the list.
 *
 * Icons, label keys, the one-line purpose under each page's title (when it has one) and the
 * rail group each sits in live here too, so the hub's nav rows and the
 * settings rail cannot drift apart. Keys are in the `settings` i18n namespace.
 * The ids (in rail order: a group's sections are adjacent) come from the
 * protocol (`accountSettings.ts`).
 */
import type { LucideIcon } from 'lucide-react';
import { BarChart3, Bell, CreditCard, Globe, HardDrive, Info, Keyboard, Mic, Palette, Shield, User } from 'lucide-react';
import { ACCOUNT_SETTINGS_SECTIONS, type AccountSettingsSection } from '@runhq/server-protocol';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';

// The ids are the protocol's, so the assistant's `navigate` targets name the same pages.
export { ACCOUNT_SETTINGS_SECTIONS, type AccountSettingsSection };

/** Narrow an untrusted value (a URL segment or query param) to a known section. */
export function isAccountSettingsSection(value: string | null | undefined): value is AccountSettingsSection {
  return !!value && (ACCOUNT_SETTINGS_SECTIONS as readonly string[]).includes(value);
}

/** The rail's groups, in order; each label is a `settings` key. */
export const ACCOUNT_SETTINGS_GROUPS = [
  { id: 'you', labelKey: 'groupYou' },
  { id: 'billing', labelKey: 'groupBilling' },
  { id: 'app', labelKey: 'groupApp' },
] as const;

export type AccountSettingsGroup = (typeof ACCOUNT_SETTINGS_GROUPS)[number]['id'];

export const ACCOUNT_SETTINGS_SECTION_META: Record<
  AccountSettingsSection,
  // `purposeKey`: the line under the page's title; absent where the page says it all itself.
  { labelKey: string; purposeKey?: string; group: AccountSettingsGroup; icon: LucideIcon }
> = {
  account: { labelKey: 'account', purposeKey: 'accountDesc', group: 'you', icon: User },
  appearance: { labelKey: 'appearance', purposeKey: 'appearanceDesc', group: 'you', icon: Palette },
  voice: { labelKey: 'voice', purposeKey: 'voiceDesc', group: 'you', icon: Mic },
  security: { labelKey: 'security', purposeKey: 'securityDesc', group: 'you', icon: Shield },
  notifications: { labelKey: 'notifications', purposeKey: 'notificationsDesc', group: 'you', icon: Bell },
  // Personal: your own browsers, connected to the workspace you are in. The id stays.
  'remote-browser': { labelKey: 'browser', purposeKey: 'browserDesc', group: 'you', icon: Globe },
  // Personal in v1: the member's own computers, which host the workspaces they create there.
  computers: { labelKey: 'computers', group: 'you', icon: HardDrive },
  billing: { labelKey: 'billing', purposeKey: 'billingDesc', group: 'billing', icon: CreditCard },
  usage: { labelKey: 'usage', purposeKey: 'usageDesc', group: 'billing', icon: BarChart3 },
  shortcuts: { labelKey: 'shortcuts', purposeKey: 'shortcutsDesc', group: 'app', icon: Keyboard },
  about: { labelKey: 'about', purposeKey: 'aboutDesc', group: 'app', icon: Info },
};

/**
 * The account sections this edition's account settings page has, in rail
 * order — what a nav lists. The cloud's are every section. Community's account
 * is a local account on the one server (edition/community/LocalAccountSettings):
 * no billing, usage, computers, voice engines, push or personal browsers, so it
 * offers its own pages only. Every id stays a valid URL either way.
 */
export const COMMUNITY_ACCOUNT_SETTINGS_SECTIONS: readonly AccountSettingsSection[] = ['account', 'security', 'appearance', 'about'];

export const OFFERED_ACCOUNT_SETTINGS_SECTIONS: readonly AccountSettingsSection[] = IS_COMMUNITY
  ? COMMUNITY_ACCOUNT_SETTINGS_SECTIONS
  : ACCOUNT_SETTINGS_SECTIONS;

/**
 * The account settings page's props — what both editions' pages take (the
 * cloud's pages/Settings.tsx, Community's edition/community/
 * LocalAccountSettings.tsx), so the hosts that render it compile against
 * either. They let the same component serve three homes:
 *  - in the server shell (default): the back-arrow / ESC return to the shell's
 *    internal "home" page via the app store.
 *  - at the standalone `/settings` route (reached from the profile menu): pass
 *    `onBack` so the back-arrow / ESC use router navigation instead.
 *  - inside the Home hub, one section at a time: pass `section`. The hub's own
 *    nav pane lists the sections, so this page renders NO sidebar, header or
 *    back control of its own — just that section's content — and the section
 *    is controlled by the URL rather than by internal state.
 *  - `embedded` fills its container instead of the full screen, and `only` can
 *    narrow the visible sections to a subset.
 */
export interface AccountSettingsPageProps {
  embedded?: boolean;
  only?: AccountSettingsSection[];
  /** Overrides the default back/ESC behavior (used by the standalone route). */
  onBack?: () => void;
  /**
   * Controlled mode: render exactly this section, with no navigation chrome.
   * The host owns section navigation (and the URL).
   */
  section?: AccountSettingsSection;
}
