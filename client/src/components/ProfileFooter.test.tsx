// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
vi.mock('./notifications/NotificationBell', () => ({ NotificationBell: () => <div data-testid="bell" /> }));

import { ProfileFooter } from './ProfileFooter';
import { onUpdateCheckRequested } from '../desktop/updater';

const USER = { name: 'Admin', email: 'admin@example.com' };

function openMenu() {
  fireEvent.click(screen.getByTitle('Admin'));
}

describe('ProfileFooter', () => {
  it('shows the My Servers item when onOpenServers is provided, and invokes it', () => {
    const onOpenServers = vi.fn();
    render(
      <ProfileFooter
        user={USER}
        onOpenSettings={() => {}}
        onSignOut={() => {}}
        onOpenServers={onOpenServers}
        variant="navbar"
      />,
    );
    openMenu();
    fireEvent.click(screen.getByText('myServers'));
    expect(onOpenServers).toHaveBeenCalledTimes(1);
    // Selecting an item closes the popover.
    expect(screen.queryByText('signOut')).toBeNull();
  });

  it('orders the menu My Servers → Settings → Sign Out', () => {
    render(
      <ProfileFooter
        user={USER}
        onOpenSettings={() => {}}
        onSignOut={() => {}}
        onOpenServers={() => {}}
        variant="navbar"
      />,
    );
    openMenu();
    const labels = ['myServers', 'settings', 'signOut'].map((l) => screen.getByText(l));
    expect(labels[0].compareDocumentPosition(labels[1]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(labels[1].compareDocumentPosition(labels[2]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('omits the My Servers item when no handler is given', () => {
    render(<ProfileFooter user={USER} onOpenSettings={() => {}} onSignOut={() => {}} variant="navbar" />);
    openMenu();
    expect(screen.getByText('settings')).toBeTruthy();
    expect(screen.queryByText('myServers')).toBeNull();
  });

  describe('Check for updates', () => {
    afterEach(() => { delete (window as { runhqDesktop?: unknown }).runhqDesktop; });
    const renderMenu = () => {
      render(<ProfileFooter user={USER} onOpenSettings={() => {}} onSignOut={() => {}} variant="navbar" />);
      openMenu();
    };

    it('asks the updater in RunHQ desktop', () => {
      (window as { runhqDesktop?: unknown }).runhqDesktop = {
        kind: 'electron',
        updater: { onCheckRequested: () => () => {} },
      };
      const asked = vi.fn();
      const off = onUpdateCheckRequested(asked);
      renderMenu();
      fireEvent.click(screen.getByText('appUpdate:checkForUpdates'));
      off();
      expect(asked).toHaveBeenCalledTimes(1);
    });

    it('is not offered in the Mac App Store build, which the App Store updates', () => {
      (window as { runhqDesktop?: unknown }).runhqDesktop = { kind: 'electron' };
      renderMenu();
      expect(screen.queryByText('appUpdate:checkForUpdates')).toBeNull();
    });

    it('is not offered on the web', () => {
      renderMenu();
      expect(screen.queryByText('appUpdate:checkForUpdates')).toBeNull();
    });
  });
});
