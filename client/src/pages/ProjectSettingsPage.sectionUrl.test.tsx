// @vitest-environment jsdom
/**
 * Settings-section ↔ URL persistence — the selected sidebar section (e.g.
 * "CRM", and the CRM's tab) must survive a page refresh. The URL-addressed
 * host (the Settings tab) mirrors them into `?section=&tab=`; on mount the
 * page seeds itself back from those params — retired ids (`?section=widget`,
 * old bookmarks) included, which land on their CRM tab.
 *
 * Also gates the negative space: the store-driven overlay host (no
 * `syncSectionToUrl`) must neither read nor write the params, and an invalid
 * param degrades to General.
 */
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, render, screen, fireEvent, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import type { Project } from '@runhq/server-protocol';

// i18n: return the key so labels are stable & assertable.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
// Section bodies are irrelevant here — mark the ones we route to. Deploy is
// the shared tabbed section: the stub shows the tab it was handed and can
// pick another, like the real strip. (The cloud's own sections — CRM, SDK,
// widget — are ProjectSettingsPage.sectionUrl.cloud.test.tsx.)
vi.mock('./projectSettings/DeploySection', () => ({
  DeploySection: ({ tab, onTabChange }: { tab?: string; onTabChange?: (tab: string) => void }) => (
    <div data-testid="deploy-section" data-tab={tab ?? ''}>
      <button type="button" onClick={() => onTabChange?.('audits')}>pick-audits</button>
    </div>
  ),
}));
vi.mock('./projectSettings/PreviewItemsEditor', () => ({
  PreviewItemsEditor: () => <div data-testid="tabs-editor">TABS_EDITOR</div>,
}));
vi.mock('../components/PermissionOverrides', () => ({
  PermissionOverrides: () => <div>PERMS</div>,
}));
vi.mock('./projectSettings/SandboxSection', () => ({
  SandboxSection: () => <div>SANDBOX</div>,
}));
vi.mock('./projectSettings/useSandboxState', () => ({
  useSandboxState: () => ({ state: null, loading: false, error: null, refresh: async () => {} }),
}));
vi.mock('../hooks/useIsMobile', () => ({ useIsMobile: () => false }));

import { useAppStore } from '@runhq/ui';
import { ProjectSettingsPage } from './ProjectSettingsPage';

const project: Project = {
  id: 'p1', serverId: 's1', name: 'P', icon: null, color: null,
  startingFolder: '/x', tabs: [{ id: 'folder', type: 'folder' }] as any,
  sortOrder: 0, createdAt: 0, updatedAt: 0,
};

const SETTINGS_PATH = '/server/s1/project/p1/settings';

/** Exposes the live location so assertions can watch `?section=` writes. */
const LocationProbe: React.FC = () => {
  const location = useLocation();
  return <div data-testid="location">{location.pathname + location.search}</div>;
};

function renderAt(url: string, props: { syncSectionToUrl?: boolean } = { syncSectionToUrl: true }) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <ProjectSettingsPage project={project} {...props} />
      <LocationProbe />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  useAppStore.setState({ projectSettingsSection: null, projectSettingsTab: null });
});

describe('settings section ↔ URL persistence', () => {
  it('restores the section and its tab from ?section=&tab= on mount (the refresh case)', () => {
    renderAt(`${SETTINGS_PATH}?section=deploy&tab=tests`);
    expect(screen.getByTestId('deploy-section').dataset.tab).toBe('tests');
  });

  it('writes the selected section to ?section=, and a tabbed section\'s tab to &tab=', () => {
    renderAt(SETTINGS_PATH);
    fireEvent.click(screen.getByText('sectionSecrets'));
    expect(screen.getByTestId('location').textContent).toBe(`${SETTINGS_PATH}?section=secrets`);
    fireEvent.click(screen.getByText('Deploy'));
    expect(screen.getByTestId('location').textContent).toBe(`${SETTINGS_PATH}?section=deploy`);
    fireEvent.click(screen.getByText('pick-audits'));
    expect(screen.getByTestId('location').textContent).toBe(`${SETTINGS_PATH}?section=deploy&tab=audits`);
  });

  it('returning to General clears the params — the default keeps a bare URL', () => {
    renderAt(`${SETTINGS_PATH}?section=deploy&tab=audits`);
    fireEvent.click(screen.getByText('sectionGeneral'));
    expect(screen.getByTestId('location').textContent).toBe(SETTINGS_PATH);
  });

  it('drops &tab= when leaving a tabbed section', () => {
    renderAt(`${SETTINGS_PATH}?section=deploy&tab=audits`);
    fireEvent.click(screen.getByText('sectionSandbox'));
    expect(screen.getByTestId('location').textContent).toBe(`${SETTINGS_PATH}?section=sandbox`);
  });

  /**
   * The other half of the deep link: a remedy button elsewhere in the app
   * parks its place in the store and then selects the Settings tab. The page
   * must MOUNT on that place — dropping the signal is what silently lands the
   * reader on General, with nothing to say they were sent anywhere.
   */
  it('mounts on the place a deep link parked in the store', () => {
    useAppStore.getState().setProjectSettingsSection('deploy', 'audits');
    renderAt(SETTINGS_PATH);
    expect(screen.getByTestId('deploy-section').dataset.tab).toBe('audits');
    // ...and it is consumed, so a later manual click is not yanked back.
    expect(useAppStore.getState().projectSettingsSection).toBeNull();
    expect(useAppStore.getState().projectSettingsTab).toBeNull();
  });

  it('a store deep link wins over a stale ?section= a refresh left behind', () => {
    useAppStore.getState().setProjectSettingsSection('deploy', 'tests');
    renderAt(`${SETTINGS_PATH}?section=sandbox`);
    expect(screen.getByTestId('deploy-section').dataset.tab).toBe('tests');
    expect(screen.queryByText('SANDBOX')).toBeNull();
  });

  it('follows a deep link raised while the page is already open', () => {
    renderAt(SETTINGS_PATH);
    act(() => useAppStore.getState().setProjectSettingsSection('deploy', 'audits'));
    expect(screen.getByTestId('deploy-section').dataset.tab).toBe('audits');
    expect(screen.getByTestId('location').textContent).toBe(`${SETTINGS_PATH}?section=deploy&tab=audits`);
    act(() => useAppStore.getState().setProjectSettingsSection('sandbox'));
    expect(screen.getByText('SANDBOX')).toBeTruthy();
    expect(screen.getByTestId('location').textContent).toBe(`${SETTINGS_PATH}?section=sandbox`);
  });


  it('an invalid ?section= degrades to General', () => {
    renderAt(`${SETTINGS_PATH}?section=nonsense`);
    expect(screen.getByRole('heading', { name: 'sectionGeneral' })).toBeTruthy();
    expect(screen.queryByTestId('deploy-section')).toBeNull();
  });

  it('overlay host (no syncSectionToUrl) neither reads nor writes the params', () => {
    // Overlay rendered over some other page whose URL happens to carry the
    // param — it must be ignored, and section clicks must not touch the URL.
    renderAt(`${SETTINGS_PATH}?section=deploy&tab=audits`, {});
    expect(screen.queryByTestId('deploy-section')).toBeNull();
    fireEvent.click(screen.getByText('sectionSandbox'));
    expect(screen.getByTestId('location').textContent).toBe(`${SETTINGS_PATH}?section=deploy&tab=audits`);
  });
});
