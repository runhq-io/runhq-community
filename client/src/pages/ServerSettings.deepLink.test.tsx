// @vitest-environment jsdom
/**
 * Direct deep-link into /server/:id/settings — the page mounts BEFORE the
 * cloud-server list has loaded, so the "no server" guard branch renders first
 * and the real page appears only once the store populates.
 *
 * Regression coverage for two crashes on that path:
 *  1. React #310 ("Rendered more hooks than during the previous render"):
 *     a useEffect placed after the early-return guard meant the loading render
 *     mounted fewer hooks than the loaded render.
 *  2. ReferenceError on close: the direct-link branch of closeSettings calls
 *     buildServerHomePath, which must actually be imported.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from 'react-router-dom';
import { useServerStore, useConnectionStore } from '@runhq/ui';

// i18n: return the key so labels are stable & assertable.
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}));
// Section bodies / modals are irrelevant to mount-order semantics.
vi.mock('../components/BanModal', () => ({ BanModal: () => null }));
vi.mock('../components/DeleteServerModal', () => ({ DeleteServerModal: () => null }));
vi.mock('../components/RoleManagement', () => ({ RoleManagement: () => null }));
vi.mock('../components/MembersTable', () => ({ MembersTable: () => null }));
vi.mock('../components/Avatar', () => ({ Avatar: () => null }));
vi.mock('../components/ServerSecuritySection', () => ({ ServerSecuritySection: () => null }));
vi.mock('../components/settings/AdminMigrationsPanel', () => ({ AdminMigrationsPanel: () => null }));
vi.mock('./serverSettings/ServerSecretsSection', () => ({ ServerSecretsSection: () => null }));
// Stubbed as a marker: the deep-link test below only needs to know WHICH
// section body the page chose to render, not what that body looks like.
vi.mock('./serverSettings/ServerProjectsSection', () => ({
  ServerProjectsSection: () => <div data-testid="projects-section" />,
}));
vi.mock('../hooks/useIsMobile', () => ({ useIsMobile: () => false }));
// The Agents section renders the existing agents flow whole; a marker is all
// the section test needs.
vi.mock('./serverSettings/ServerAgentsSection', () => ({
  ServerAgentsSection: () => <div data-testid="agents-section" />,
}));

import { ServerSettings } from './ServerSettings';

const SERVER_ID = 'ws_test1';
const SETTINGS_PATH = `/server/${SERVER_ID}/settings`;

/** Exposes the live location so assertions can watch navigation. */
const LocationProbe: React.FC = () => {
  const location = useLocation();
  return <div data-testid="location">{location.pathname + location.search}</div>;
};

/**
 * A link INTO the page from something rendered beside it — the top bar stays
 * up over the settings page, so its project menu's Projects gear navigates
 * while the page is already mounted.
 */
const NavigateTo: React.FC<{ to: string }> = ({ to }) => {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(to)}>{`go:${to}`}</button>;
};

function renderAt(url: string, extra?: React.ReactNode) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/server/:serverId/settings" element={<ServerSettings />} />
        <Route path="*" element={null} />
      </Routes>
      <LocationProbe />
      {extra}
    </MemoryRouter>,
  );
}

beforeEach(() => {
  // Deep-link cold start: no server list loaded, no live connection yet.
  useServerStore.setState({ cloudServers: new Map(), currentServerId: null } as any);
  useConnectionStore.setState({ serverId: null, serverName: null, isLocalDev: false } as any);
});

afterEach(() => cleanup());

describe('server settings direct deep-link', () => {
  it('survives the server list loading after mount (loading → loaded render)', () => {
    renderAt(`${SETTINGS_PATH}?section=machine`);
    // Cold start: guard branch.
    expect(screen.getByText('noServerSelected')).toBeTruthy();

    // Server list arrives → the full page must render, not crash (React #310).
    act(() => {
      useServerStore.setState({
        cloudServers: new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]),
      } as any);
    });

    expect(screen.getByRole('tab', { name: 'sectionGeneral' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'sectionMachine' })).toBeTruthy();
  });

  it('opens the section named by ?section= (the picker\'s Projects gear link)', () => {
    useServerStore.setState({
      cloudServers: new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]),
    } as any);
    renderAt(`${SETTINGS_PATH}?section=projects`);
    // The Projects body is what renders — not the default General section.
    expect(screen.getByTestId('projects-section')).toBeTruthy();
    // ...and its nav entry is the highlighted one.
    const nav = screen.getByRole('tab', { name: 'sectionProjects' }).closest('button')!;
    expect(nav.getAttribute('aria-selected')).toBe('true');
  });

  it('opens the Agents section — where the retired Agents tab now lives', () => {
    useServerStore.setState({
      cloudServers: new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]),
    } as any);
    renderAt(`${SETTINGS_PATH}?section=agents`);
    expect(screen.getByTestId('agents-section')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'sectionAgents' }).closest('button')!.getAttribute('aria-selected')).toBe('true');
  });

  it('gives the Agents section the full-height main pane, not the auto-height centered column', () => {
    // The agent editor's Graph tab is a canvas that sizes to its container.
    // Nested in the centered form column (auto height), every `h-full` below
    // it resolved to nothing and the graph rendered 0px tall — only its
    // floating Menu / New node toolbar was visible.
    useServerStore.setState({
      cloudServers: new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]),
    } as any);
    renderAt(`${SETTINGS_PATH}?section=agents`);
    const section = screen.getByTestId('agents-section');
    expect(section.parentElement!.tagName).toBe('MAIN');
  });

  it('follows a ?section= change while already mounted — the top bar links into it from over the page', () => {
    useServerStore.setState({
      cloudServers: new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]),
    } as any);
    const target = `${SETTINGS_PATH}?section=projects`;
    renderAt(SETTINGS_PATH, <><NavigateTo to={target} /><NavigateTo to={SETTINGS_PATH} /></>);
    expect(screen.queryByTestId('projects-section')).toBeNull();
    expect(screen.getByRole('tab', { name: 'sectionGeneral' }).closest('button')!.getAttribute('aria-selected')).toBe('true');

    fireEvent.click(screen.getByText(`go:${target}`));
    expect(screen.getByTestId('location').textContent).toBe(target);
    expect(screen.getByTestId('projects-section')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'sectionProjects' }).closest('button')!.getAttribute('aria-selected')).toBe('true');

    // …and back to the default when the link names no section.
    fireEvent.click(screen.getByText(`go:${SETTINGS_PATH}`));
    expect(screen.queryByTestId('projects-section')).toBeNull();
    expect(screen.getByRole('tab', { name: 'sectionGeneral' }).closest('button')!.getAttribute('aria-selected')).toBe('true');
  });

  it('ignores an unknown ?section= and falls back to General', () => {
    useServerStore.setState({
      cloudServers: new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]),
    } as any);
    renderAt(`${SETTINGS_PATH}?section=not-a-section`);
    expect(screen.queryByTestId('projects-section')).toBeNull();
    expect(screen.getByRole('tab', { name: 'sectionGeneral' }).closest('button')!.getAttribute('aria-selected')).toBe('true');
  });

  it('Escape on a direct deep-link navigates to the server home landing', () => {
    renderAt(`${SETTINGS_PATH}?section=machine`);
    // location.key === 'default' on the first history entry → the deep-link
    // fallback branch of closeSettings (buildServerHomePath) must work.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('location').textContent).toBe(`/server/${SERVER_ID}/home`);
  });

  it('the X in the top-right corner closes settings', () => {
    useServerStore.setState({
      cloudServers: new Map([[SERVER_ID, { id: SERVER_ID, name: 'Test Server' } as any]]),
    } as any);
    renderAt(`${SETTINGS_PATH}?section=machine`);
    // One way out: the X, not a back arrow beside the title too.
    const closes = screen.getAllByRole('button', { name: 'close' });
    expect(closes).toHaveLength(1);
    expect(closes[0].className).toContain('absolute');
    expect(closes[0].className).toContain('right-');
    fireEvent.click(closes[0]);
    expect(screen.getByTestId('location').textContent).toBe(`/server/${SERVER_ID}/home`);
  });
});
