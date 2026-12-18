// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import { useAppStore } from '@runhq/ui';
import { ServerHeaderMenu } from './ServerHeaderMenu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../sidebar/SystemMetricMini', () => ({ SystemMetricMini: () => <span data-testid="metrics" /> }));

let currentPath = '';
function LocationProbe() {
  const location = useLocation();
  currentPath = location.pathname + location.search;
  return null;
}

function renderMenu(props: Partial<React.ComponentProps<typeof ServerHeaderMenu>> = {}) {
  return render(
    <MemoryRouter initialEntries={['/server/s1/project/a/jobs']}>
      <LocationProbe />
      <Routes>
        <Route
          path="*"
          element={<ServerHeaderMenu serverId="s1" serverName="RunHQ" isAdmin {...props} />}
        />
      </Routes>
    </MemoryRouter>,
  );
}

const open = () => fireEvent.click(screen.getByText('RunHQ'));

beforeEach(() => {
  currentPath = '';
  useAppStore.setState({ serverSettingsTab: null, mobileDrawerOpen: false });
});

describe('ServerHeaderMenu', () => {
  it('shows the server name and the live metrics as its trigger', () => {
    renderMenu();
    expect(screen.getByText('RunHQ')).toBeTruthy();
    expect(screen.getByTestId('metrics')).toBeTruthy();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('offers only server-level actions — no Dashboard or Projects row (the pane lists both), no Home, no server switcher', () => {
    renderMenu();
    open();
    const items = screen.getAllByRole('menuitem').map((el) => el.textContent);
    expect(items).toEqual(['newProject', 'Server settings', 'Invite member', 'Leave server']);
    expect(screen.queryByText('Home')).toBeNull();
    expect(screen.queryByText(/change/)).toBeNull();
  });

  it('hides the admin-only rows from a non-admin', () => {
    renderMenu({ isAdmin: false });
    open();
    const items = screen.getAllByRole('menuitem').map((el) => el.textContent);
    expect(items).toEqual(['Invite member', 'Leave server']);
  });

  it('Server settings opens the settings page, clearing the stale in-memory tab', () => {
    useAppStore.setState({ serverSettingsTab: 'machine' });
    renderMenu();
    open();
    fireEvent.click(screen.getByText('Server settings'));
    expect(currentPath).toBe('/server/s1/settings');
    expect(useAppStore.getState().serverSettingsTab).toBeNull();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('dispatches the window events Layout has always handled for the modal actions', () => {
    const seen: string[] = [];
    const listen = (name: string) =>
      window.addEventListener(name, (e) => seen.push(`${name}${JSON.stringify((e as CustomEvent).detail ?? null)}`));
    listen('runhq:create-project');
    listen('runhq:invite-member');
    listen('runhq:leave-server');
    renderMenu();
    open();
    fireEvent.click(screen.getByText('newProject'));
    open();
    fireEvent.click(screen.getByText('Invite member'));
    open();
    fireEvent.click(screen.getByText('Leave server'));
    // New project opens the consolidated modal on its prompt-first mode.
    expect(seen).toEqual(['runhq:create-project{"mode":"build"}', 'runhq:invite-membernull', 'runhq:leave-servernull']);
  });

  describe("as the mobile drawer's header", () => {
    beforeEach(() => useAppStore.setState({ mobileDrawerOpen: true }));

    it('closes the drawer when a row is picked', () => {
      renderMenu();
      open();
      fireEvent.click(screen.getByText('Server settings'));
      expect(useAppStore.getState().mobileDrawerOpen).toBe(false);
    });

    it('does NOT close the drawer on Escape — that only dismisses the menu', () => {
      renderMenu();
      open();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('menu')).toBeNull();
      expect(useAppStore.getState().mobileDrawerOpen).toBe(true);
    });
  });

  it('opens on hover and closes on mouse leave unless pinned by a click', () => {
    renderMenu();
    const container = screen.getByText('RunHQ').closest('div.relative') as HTMLElement;
    fireEvent.mouseEnter(container);
    expect(screen.getByRole('menu')).toBeTruthy();
    fireEvent.mouseLeave(container);
    expect(screen.queryByRole('menu')).toBeNull();
    open(); // pins
    fireEvent.mouseLeave(container);
    expect(screen.getByRole('menu')).toBeTruthy();
    open(); // unpins + closes
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
