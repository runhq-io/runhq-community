// @vitest-environment jsdom
//
// The shell inside the RunHQ app: the app's drawer is
// the server and project navigation, so the web's server rail, channel pane and
// drawer go; the project's top bar (with its tools strip) stays — the only bar,
// as the app hides its own — its menu button opens the APP's drawer, and the
// account menu hands Settings and Sign out to the app.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { HOST_GLOBAL, parseEmbedToHost, useAppStore } from '@runhq/ui';

let mobile = true;
vi.mock('../hooks/useIsMobile', () => ({ useIsMobile: () => mobile }));

// The shell's columns, stubbed to markers: this test is about WHICH of them
// the shell mounts, not what they draw.
vi.mock('./shell/ServerRail', () => ({ ServerRail: () => <div data-testid="server-rail" /> }));
vi.mock('./shell/useServerActivity', () => ({ useServerActivity: () => new Map() }));
vi.mock('./shell/ChannelPane', () => ({ ChannelPane: () => <div data-testid="channel-pane" /> }));
vi.mock('./shell/HomeNavPane', () => ({ HomeNavPane: () => <div data-testid="home-nav-pane" /> }));
vi.mock('./ServerSwitcherMenu', () => ({ ServerSwitcherMenu: () => <div data-testid="server-switcher" /> }));
vi.mock('./shell/ProjectSwitcherMenu', () => ({ ProjectSwitcherMenu: () => <div data-testid="project-switcher" /> }));
vi.mock('./chat/dock/ChatDock', () => ({ ChatDock: () => null }));
vi.mock('./chat/dock/ChatDockButton', () => ({ ChatDockButton: () => <button type="button" data-testid="help-button">Help</button> }));

import { Layout } from './Layout';
import { installAppHost, type AppHost } from '../lib/appHost';

const NONCE = 'n'.repeat(32);
const posted: string[] = [];
let host: AppHost | null = null;

beforeAll(async () => {
  const { configurePlatform } = await import('@runhq/ui');
  const mem = new Map<string, string>();
  const storage = {
    get: async (k: string) => mem.get(k) ?? null,
    set: async (k: string, v: string) => { mem.set(k, v); },
    remove: async (k: string) => { mem.delete(k); },
  };
  try {
    configurePlatform({
      storage,
      secureStorage: { ...storage, isSecure: true },
      env: { apiUrl: '', consoleUrl: '', isDev: true },
      navigator: { open: async () => {}, currentUrl: () => '', origin: () => '' },
      timing: { now: () => 0, scheduleFrame: () => ({ cancel: () => {} }) },
    } as never);
  } catch {
    // Already configured by an earlier import in this module graph.
  }
});

function embed(): void {
  Object.defineProperty(window, HOST_GLOBAL, {
    value: { protocol: 1, nonce: NONCE, platform: 'ios' }, configurable: true,
  });
  (window as unknown as { ReactNativeWebView: unknown }).ReactNativeWebView = { postMessage: (m: string) => { posted.push(m); } };
  host = installAppHost();
}

function sent() {
  return posted.map((m) => parseEmbedToHost(m, NONCE));
}

function renderShell() {
  return render(
    <MemoryRouter initialEntries={['/server/s1/project/p1/jobs']}>
      <Routes>
        <Route path="/server/:serverId/*" element={<Layout><div data-testid="tool-content" /></Layout>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  posted.length = 0;
  mobile = true;
  useAppStore.setState({ mobileDrawerOpen: false });
});

afterEach(() => {
  cleanup();
  host?.dispose();
  host = null;
  delete (window as unknown as Record<string, unknown>)[HOST_GLOBAL];
  delete (window as unknown as Record<string, unknown>).ReactNativeWebView;
});

describe('Layout — in an ordinary browser', () => {
  it('phone: mounts the drawer (with the server switcher) and the drawer toggle', () => {
    renderShell();
    expect(screen.getByTestId('server-switcher')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open navigation' })).toBeTruthy();
    expect(screen.queryByTestId('navbar-open-app-drawer')).toBeNull();
  });

  it('desktop: mounts the server rail and the channel pane', () => {
    mobile = false;
    renderShell();
    expect(screen.getByTestId('server-rail')).toBeTruthy();
    expect(screen.getByTestId('channel-pane')).toBeTruthy();
  });
});

describe('Layout — the inbox and Help', () => {
  it('both sit in the bar beside the account badge', () => {
    mobile = false;
    renderShell();
    const help = screen.getByTestId('help-button');
    const bell = screen.getByRole('button', { name: /^Notifications/ });
    expect(screen.getAllByTestId('help-button')).toHaveLength(1);
    const row = screen.getByTestId('navbar-identity-row');
    expect(row.contains(help)).toBe(true);
    expect(row.contains(bell)).toBe(true);
  });

  it('the bell opens the inbox downward from the bar', () => {
    mobile = false;
    // The inbox is placed against the bell (useAnchoredPopover), in a portal:
    // the bar's controls 8–40px from the top, the inbox 300px tall.
    const BAR_BOTTOM = 40;
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const height = this.getAttribute('role') === 'dialog' ? 300 : BAR_BOTTOM - 8;
      return { top: 8, bottom: 8 + height, left: 900, right: 932, width: 32, height, x: 900, y: 8, toJSON: () => ({}) } as DOMRect;
    });
    try {
      renderShell();
      fireEvent.click(screen.getByRole('button', { name: /^Notifications/ }));
      const inbox = screen.getByRole('dialog', { name: 'Notifications' });
      expect(inbox.style.visibility).not.toBe('hidden');
      expect(parseFloat(inbox.style.top)).toBeGreaterThanOrEqual(BAR_BOTTOM);
    } finally {
      rect.mockRestore();
    }
  });
});

describe('Layout — inside the RunHQ app', () => {
  it('phone: no drawer, no server switcher, no drawer toggle; the bar and the tool content stay', () => {
    embed();
    renderShell();
    expect(screen.queryByTestId('server-switcher')).toBeNull();
    expect(screen.queryByTestId('channel-pane')).toBeNull();
    expect(document.querySelector('.mobile-drawer')).toBeNull();
    // The one "Open navigation" control is the app's drawer's.
    expect(screen.getAllByRole('button', { name: 'Open navigation' })).toHaveLength(1);
    expect(screen.getByTestId('navbar-open-app-drawer')).toBeTruthy();
    expect(screen.getByTestId('navbar-identity-row')).toBeTruthy();
    expect(screen.getByTestId('tool-content')).toBeTruthy();
  });

  it('desktop width (a tablet): no server rail, no channel pane', () => {
    mobile = false;
    embed();
    renderShell();
    expect(screen.queryByTestId('server-rail')).toBeNull();
    expect(screen.queryByTestId('channel-pane')).toBeNull();
    expect(screen.queryByTestId('home-nav-pane')).toBeNull();
    expect(screen.getByTestId('tool-content')).toBeTruthy();
  });

  it("the bar's menu button opens the APP's drawer (`drawer.open`), not the web's", () => {
    embed();
    renderShell();
    fireEvent.click(screen.getByTestId('navbar-open-app-drawer'));
    expect(sent()).toEqual([{ type: 'drawer.open' }]);
    expect(useAppStore.getState().mobileDrawerOpen).toBe(false);
  });

  it('desktop width: the same menu button leads the bar', () => {
    mobile = false;
    embed();
    renderShell();
    fireEvent.click(screen.getByTestId('navbar-open-app-drawer'));
    expect(sent()).toEqual([{ type: 'drawer.open' }]);
  });

  it('the account menu hands Settings to the app, and offers no server-level places', async () => {
    embed();
    renderShell();
    // The account badge's trigger: the titled button that is not the inbox bell.
    const trigger = screen.getByTestId('navbar-identity-row').querySelector('button[title]:not([data-testid]):not([aria-label^="Notifications"])') as HTMLButtonElement;
    fireEvent.click(trigger);
    // (No i18n init here: the menu renders its keys.)
    expect(screen.getByText('signOut')).toBeTruthy();
    expect(screen.queryByText('myServers')).toBeNull();
    expect(screen.queryByText('Marketing')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText('settings')); });
    expect(sent()).toEqual([{ type: 'navigate', path: '/settings' }]);
  });
});
