// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => `settings.${key}` }),
}));
// The footer is the existing, self-contained ProfileFooter, stubbed and
// asserted for placement only — exactly as ChannelPane.test does.
vi.mock('../ProfileFooter', () => ({
  ProfileFooter: (props: { variant?: string }) => (
    <div data-testid="profile-footer" data-variant={props.variant ?? 'footer'} />
  ),
}));

import { HomeNavPane, type HomeNavPaneProps } from './HomeNavPane';
import { describeHomeSection, isHomeSectionOffered } from './homeSections';
import { ACCOUNT_SETTINGS_SECTION_META, OFFERED_ACCOUNT_SETTINGS_SECTIONS } from '../../pages/accountSettingsSections';
import { buildServerHomePath } from '../../pages/serverPath';

function renderPane(overrides: Partial<HomeNavPaneProps> = {}) {
  const props: HomeNavPaneProps = {
    serverId: 's1',
    section: 'dashboard',
    onSelect: vi.fn(),
    ...overrides,
  };
  return { props, ...render(<HomeNavPane {...props} />) };
}

describe('HomeNavPane', () => {
  it('lists the offered cross-server pages, then every offered account-settings section under Settings', () => {
    renderPane();
    expect(screen.getByText('Account Dashboard')).toBeTruthy();
    expect(screen.getByText('PR reviews')).toBeTruthy();
    // Marketing's page is the Marketing tool's cross-server face: parked with it.
    expect(screen.queryByText('Marketing')).toBeNull();
    expect(screen.getByText('Settings')).toBeTruthy();
    for (const id of OFFERED_ACCOUNT_SETTINGS_SECTIONS) {
      expect(screen.getByText(`settings.${ACCOUNT_SETTINGS_SECTION_META[id].labelKey}`)).toBeTruthy();
    }
    // Order: the pages first, the account group after them.
    const labels = screen.getAllByRole('link').map((a) => a.textContent);
    expect(labels.slice(0, 2)).toEqual(['Account Dashboard', 'PR reviews']);
    expect(labels[2]).toBe('settings.account');
    expect(labels).toHaveLength(2 + OFFERED_ACCOUNT_SETTINGS_SECTIONS.length);
  });

  it('parks the Marketing page wherever it is linked from (the account menu too), as it parks the tool', () => {
    expect(isHomeSectionOffered('marketing')).toBe(false);
    // Like the tool, its URL still opens it, under its own heading.
    expect(describeHomeSection('marketing', (k) => k).label).toBe('Marketing');
  });

  it('renders every row as a real link to its hub URL', () => {
    renderPane();
    expect(screen.getByRole('link', { name: 'Account Dashboard' }).getAttribute('href')).toBe(buildServerHomePath('s1', 'dashboard'));
    expect(screen.getByRole('link', { name: 'PR reviews' }).getAttribute('href')).toBe(buildServerHomePath('s1', 'pulls'));
    expect(screen.getByRole('link', { name: 'settings.appearance' }).getAttribute('href')).toBe(
      buildServerHomePath('s1', 'settings/appearance'),
    );
  });

  it('marks the current section with aria-current and nothing else', () => {
    renderPane({ section: 'settings/appearance' });
    const current = screen.getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'true');
    expect(current.map((a) => a.textContent)).toEqual(['settings.appearance']);
  });

  it('a plain click selects in place; a modified click is left to the browser', () => {
    const { props } = renderPane();
    const pulls = screen.getByRole('link', { name: 'PR reviews' });
    fireEvent.click(pulls);
    expect(props.onSelect).toHaveBeenCalledWith('pulls');
    (props.onSelect as ReturnType<typeof vi.fn>).mockClear();
    fireEvent.click(pulls, { metaKey: true });
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it('degrades rows to buttons when there is no server to hang the URL off', () => {
    const { props } = renderPane({ serverId: null });
    expect(screen.queryAllByRole('link')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'PR reviews' }));
    expect(props.onSelect).toHaveBeenCalledWith('pulls');
  });

  // The row used to carry a red "newly ready to merge" pill. Every count
  // pill in the shell is gone; the queue is read by opening the page.
  it('carries no count on the PR reviews row', () => {
    renderPane();
    expect(screen.getByRole('link', { name: 'PR reviews' }).textContent).toBe('PR reviews');
  });

  // The account menu is the top bar's, not this pane's — see ChannelPane's
  // test of the same rule. Both panes must agree, or the hub would show a
  // second one.
  it('carries no account menu of its own', () => {
    renderPane();
    expect(screen.queryByTestId('profile-footer')).toBeNull();
  });

  it('offers "Hide sidebar" in the header when the host can hide the pane, and not otherwise', () => {
    const onCollapse = vi.fn();
    const { unmount } = renderPane({ onCollapse });
    fireEvent.click(screen.getByRole('button', { name: 'Hide sidebar' }));
    expect(onCollapse).toHaveBeenCalledTimes(1);
    unmount();
    renderPane();
    expect(screen.queryByRole('button', { name: 'Hide sidebar' })).toBeNull();
  });
});
