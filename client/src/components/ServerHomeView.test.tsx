// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation, useParams } from 'react-router-dom';

// The section pages pull in heavy stores/canvas; this test only covers the
// hub shell (URL → section page, height variants).
vi.mock('@/pages/home/dashboard/DashboardPage', () => ({ DashboardPage: () => <div data-testid="dashboard-page" /> }));
vi.mock('@/pages/home/PullRequestsPage', () => ({ PullRequestsPage: () => <div data-testid="pulls-page" /> }));
vi.mock('@/pages/home/MarketingPortfolioPage', () => ({ MarketingPortfolioPage: () => <div data-testid="marketing-page" /> }));
vi.mock('@/pages/Settings', () => ({
  Settings: (props: { section?: string; embedded?: boolean }) => (
    <div data-testid="settings-page" data-section={props.section} data-embedded={String(!!props.embedded)} />
  ),
}));

import { ServerHomeView } from './ServerHomeView';
import { parseServerHomeSection } from '@/pages/serverPath';

/** Renders the view the way ServerPage does: section parsed from the URL. */
function RoutedView(props: Record<string, unknown>) {
  const { serverId } = useParams<{ serverId: string }>();
  const section = parseServerHomeSection(serverId!, useLocation().pathname) ?? 'dashboard';
  return <ServerHomeView section={section} {...props} />;
}

function renderView(initialPath = '/server/s1/home', props: Record<string, unknown> = {}) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/server/:serverId/home/*" element={<RoutedView {...props} />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ServerHomeView', () => {
  it('lands on the Dashboard at the bare /home path', () => {
    renderView('/server/s1/home');
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();
    expect(screen.queryByTestId('pulls-page')).toBeNull();
  });

  // The sections other than the Dashboard are their own chunks (lazyPages), so
  // they appear once loaded: findBy, not getBy.
  it('renders the PR reviews cockpit at /home/pulls and the portfolio at /home/marketing', async () => {
    const { unmount } = renderView('/server/s1/home/pulls');
    expect(await screen.findByTestId('pulls-page')).toBeTruthy();
    unmount();
    renderView('/server/s1/home/marketing');
    expect(await screen.findByTestId('marketing-page')).toBeTruthy();
  });

  // The old server roster is the Dashboard's cards now; its URL lands there.
  it('renders the Dashboard for the legacy /home/servers URL', () => {
    renderView('/server/s1/home/servers');
    expect(screen.getByTestId('dashboard-page')).toBeTruthy();
  });

  it('renders the account Settings page, one controlled section at a time, for /home/settings/*', async () => {
    const { unmount } = renderView('/server/s1/home/settings/usage');
    let settings = await screen.findByTestId('settings-page');
    expect(settings.getAttribute('data-section')).toBe('usage');
    expect(settings.getAttribute('data-embedded')).toBe('true');
    unmount();
    renderView('/server/s1/home/settings');
    settings = await screen.findByTestId('settings-page');
    expect(settings.getAttribute('data-section')).toBe('account');
  });

  // The retired hub Billing page is the Billing account section now.
  it('renders the Billing account section for the legacy /home/billing URL', async () => {
    renderView('/server/s1/home/billing');
    expect((await screen.findByTestId('settings-page')).getAttribute('data-section')).toBe('billing');
  });

  // Navigation is the shell's (Layout's HomeNavPane), not this view's.
  it('renders the section content full-width, without a sidebar of its own', () => {
    renderView('/server/s1/home');
    expect(document.querySelector('aside')).toBeNull();
    expect(document.querySelector('nav')).toBeNull();
  });

  it('fills its parent (Layout\'s content area), never the viewport', () => {
    const { container } = renderView('/server/s1/home');
    const shell = container.firstElementChild as HTMLElement;
    expect(shell.className).toContain('h-full');
    expect(shell.className).not.toContain('h-viewport');
  });
});
