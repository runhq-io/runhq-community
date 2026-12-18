// @vitest-environment jsdom
/**
 * The rail has no pinned "This computer" square any more:
 * a workspace on one of the member's computers is an ordinary square in the
 * reorderable list — also in RunHQ desktop — and its tooltip says which
 * computer it is on.
 */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@/i18n';
import i18n from 'i18next';
import { ServerRail, type ServerRailProps } from './ServerRail';

beforeAll(async () => {
  // @ts-ignore
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  await i18n.changeLanguage('en');
});
afterEach(() => {
  cleanup();
  delete window.runhqDesktop;
});

const servers = [
  { id: 's1', name: 'Alpha', status: 'running', memberCount: 1, iconUrl: null, role: 'owner' },
  { id: 'ws_mini', name: 'api', status: 'offline', memberCount: 1, iconUrl: null, role: 'owner', deploymentType: 'byod', computerName: 'Mac mini' },
  { id: 's2', name: 'Beta', status: 'running', memberCount: 1, iconUrl: null, role: 'owner' },
];
const noop = () => {};
const base: ServerRailProps = {
  servers,
  activeServerId: 's1',
  unseenCounts: new Map(),
  activity: new Map(),
  isAdmin: true,
  isOwner: true,
  restartingServerId: null,
  onSelectServer: noop,
  onCreateServer: noop,
  onInvite: noop,
  onRestart: noop,
  onLeave: noop,
  onReorder: noop,
  homeHref: '/server/s1/home',
  isHomeActive: false,
  onGoHome: noop,
};

const squares = () => Array.from(document.querySelectorAll<HTMLElement>('[data-ws-id]')).map((el) => el.dataset.wsId);

describe('the rail and computers', () => {
  it('draws a workspace on a computer as an ordinary, reorderable square in its listed place', () => {
    render(<ServerRail {...base} />);
    expect(squares()).toEqual(['s1', 'ws_mini', 's2']);
    expect(screen.queryByLabelText('This computer')).toBeNull();
  });

  it('has no pinned square in RunHQ desktop either, even with the computer bridge', () => {
    window.runhqDesktop = { kind: 'electron', computer: {} } as unknown as typeof window.runhqDesktop;
    render(<ServerRail {...base} />);
    expect(squares()).toEqual(['s1', 'ws_mini', 's2']);
    // Home, three servers, Add: nothing else.
    expect(document.querySelectorAll('[data-ws-id]').length).toBe(3);
  });

  it('says "On <computer>" in the tooltip of a workspace on a computer, and nothing of the kind for others', async () => {
    render(<ServerRail {...base} />);
    await act(async () => { fireEvent.mouseEnter(screen.getByRole('link', { name: 'api' })); });
    expect(screen.getByText('On Mac mini')).toBeTruthy();
    fireEvent.mouseLeave(screen.getByRole('link', { name: 'api' }));
    await act(async () => { fireEvent.mouseEnter(screen.getByRole('link', { name: 'Beta' })); });
    expect(screen.queryByText(/^On /)).toBeNull();
  });
});
