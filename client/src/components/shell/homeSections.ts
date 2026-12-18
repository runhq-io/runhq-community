/**
 * The Home hub's sections as the shell presents them — label + icon for each
 * `ServerHomeSection`. One table, read by both the hub's nav pane (its rows)
 * and the top bar (its heading), so the row you clicked and the header you
 * land under can never disagree.
 *
 * The three cross-server pages carry product names; the account sections
 * reuse the `settings` i18n namespace and icons the standalone Settings page
 * already shows, via `accountSettingsSections`.
 */
import type { LucideIcon } from 'lucide-react';
import { GitPullRequest, LayoutDashboard, Megaphone } from 'lucide-react';
import { isOfferedTool, type ToolId } from '@runhq/server-protocol';
import { ACCOUNT_SETTINGS_SECTION_META } from '../../pages/accountSettingsSections';
import { serverHomeSettingsSection, type ServerHomeSection } from '../../pages/serverPath';

export interface HomeSectionMeta {
  label: string;
  icon: LucideIcon;
}

type HomePageSection = { section: ServerHomeSection; tool?: ToolId } & HomeSectionMeta;

/**
 * Every cross-server page, in nav order. A page that is a tool's cross-server
 * face names that `tool`, so parking the tool takes its row out of the nav too.
 */
const HOME_PAGES: readonly HomePageSection[] = [
  { section: 'dashboard', label: 'Account Dashboard', icon: LayoutDashboard },
  { section: 'pulls', label: 'PR reviews', icon: GitPullRequest },
  { section: 'marketing', label: 'Marketing', icon: Megaphone, tool: 'marketing' },
];

/**
 * The cross-server pages the nav offers, in nav order — a parked tool's page
 * is left out. Like the tool itself, its URL still opens it.
 */
export const HOME_PAGE_SECTIONS: readonly HomePageSection[] = HOME_PAGES.filter(
  (page) => !page.tool || isOfferedTool(page.tool),
);

/** Whether the nav offers this cross-server page (account sections always are). */
export function isHomeSectionOffered(section: ServerHomeSection): boolean {
  const page = HOME_PAGES.find((p) => p.section === section);
  return !page?.tool || isOfferedTool(page.tool);
}

/** Label + icon for any hub section. `t` is the `settings` namespace translator. */
export function describeHomeSection(section: ServerHomeSection, t: (key: string) => string): HomeSectionMeta {
  const settings = serverHomeSettingsSection(section);
  if (settings) {
    const meta = ACCOUNT_SETTINGS_SECTION_META[settings];
    return { label: t(meta.labelKey), icon: meta.icon };
  }
  // Every page, offered or not: a parked tool's page still opens by URL and
  // still needs its heading.
  const page = HOME_PAGES.find((p) => p.section === section);
  // Every non-settings section is a page; the fallback only guards the type.
  return page ?? HOME_PAGES[0];
}
