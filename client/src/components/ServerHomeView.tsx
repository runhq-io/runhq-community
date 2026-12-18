/**
 * ServerHomeView — the Home hub's content, rendered INSIDE the connected
 * server shell (ServerPage stays mounted, so the WS stays up). Every section
 * is cloud-only — Dashboard, PR reviews, Marketing and the account-settings
 * sections — so none of them needs a server bridge.
 *
 * The hub's navigation is the shell's job: on a hub URL, `Layout` swaps the
 * project channel pane for `HomeNavPane` and names the section in the top bar.
 * This component only picks the page for the section the URL names.
 *
 * It renders below the top navbar, like tab content, and fills its parent.
 */
import { DashboardPage } from '@/pages/home/dashboard/DashboardPage';
// The Dashboard is the hub's landing section; the others load when opened.
import { MarketingPortfolioPage, PullRequestsPage, Settings } from '@/pages/lazyPages';
import { serverHomeSettingsSection, type ServerHomeSection } from '@/pages/serverPath';

export interface ServerHomeViewProps {
  /** The hub section the URL points at. */
  section: ServerHomeSection;
}

export function ServerHomeView({ section }: ServerHomeViewProps) {
  const settingsSection = serverHomeSettingsSection(section);
  // The cloud section pages are plain documents that scroll in the main pane.
  // Settings is the same page the standalone /settings route renders, in
  // controlled mode: the hub's nav pane owns the section, so it draws none.
  const main = settingsSection ? (
    <Settings embedded section={settingsSection} />
  ) : section === 'marketing' ? (
    <MarketingPortfolioPage />
  ) : section === 'pulls' ? (
    <PullRequestsPage />
  ) : (
    <DashboardPage />
  );

  return (
    <div className="h-full bg-slate-900 flex overflow-hidden">
      <main className="flex-1 min-w-0 overflow-y-auto">
        {main}
      </main>
    </div>
  );
}
