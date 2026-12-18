// @vitest-environment jsdom
/**
 * RunHQ desktop: a server opened for the first time loads beneath the one on
 * screen (apps/desktop src/main/serverViews.ts). Driven through the real rail
 * and its click hook against a fake desktop bridge: the click asks the desktop
 * to show the server (no in-place navigation), the rail marks the server while
 * it loads, and a click back on the current server drops that load.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { BrowserRouter } from 'react-router-dom';
import { ServerRail } from '@/components/shell/ServerRail';
import { useRailServerSelect } from '@/components/shell/useRailServerSelect';
import { usePendingServerView } from './serverViews';

let emitPending: (serverId: string | null) => void = () => {};
const show = vi.fn(async () => {});

beforeAll(() => {
  // @ts-ignore
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  (window as unknown as { runhqDesktop: unknown }).runhqDesktop = {
    kind: 'electron',
    servers: {
      show,
      isForeground: async () => true,
      onForegroundChange: () => () => {},
      onCycle: () => () => {},
      closeOthers: async () => {},
      shellReady: async () => {},
      onPending: (h: (id: string | null) => void) => { emitPending = h; return () => {}; },
    },
  };
});

const SERVERS = [
  { id: 'ws_a', name: 'Alpha', status: 'running', memberCount: 1, iconUrl: null, role: 'owner' },
  { id: 'ws_b', name: 'Beta', status: 'running', memberCount: 1, iconUrl: null, role: 'owner' },
];
const noop = () => {};

function Shell({ unseenCounts = new Map<string, number>() }: { unseenCounts?: ReadonlyMap<string, number> }) {
  const onSelectServer = useRailServerSelect({ connectedServerId: 'ws_a', homeNav: undefined });
  const pendingServerId = usePendingServerView();
  return (
    <ServerRail
      servers={SERVERS}
      activeServerId="ws_a"
      pendingServerId={pendingServerId}
      unseenCounts={unseenCounts}
      activity={new Map()}
      isAdmin
      isOwner
      restartingServerId={null}
      homeHref="/server/ws_a/home"
      isHomeActive={false}
      onGoHome={noop}
      onSelectServer={onSelectServer}
      onCreateServer={noop}
      onInvite={noop}
      onRestart={noop}
      onLeave={noop}
      onReorder={noop}
    />
  );
}

const at = '/server/ws_a/project/p_a/jobs';
beforeEach(() => {
  show.mockClear();
  window.history.replaceState({}, '', at);
});
afterEach(() => {
  act(() => emitPending(null));
  cleanup();
});

describe('a server\'s unread count on the rail', () => {
  it('REPRO: is no button of its own — clicking it opens that server, like the square', () => {
    render(<BrowserRouter><Shell unseenCounts={new Map([['ws_b', 9]])} /></BrowserRouter>);
    expect(screen.queryByRole('button', { name: /unread/ })).toBeNull();
    fireEvent.click(screen.getByLabelText('9 unread'));
    expect(show).toHaveBeenCalledWith('ws_b');
  });
});

describe('switching servers in RunHQ desktop', () => {
  it('asks the desktop to show the server instead of loading it in place', () => {
    render(<BrowserRouter><Shell /></BrowserRouter>);
    fireEvent.click(screen.getByRole('link', { name: /Beta/ }));
    expect(show).toHaveBeenCalledWith('ws_b');
    expect(window.location.pathname).toBe(at);
  });

  it('marks the server loading beneath on the rail, until it is shown', () => {
    render(<BrowserRouter><Shell /></BrowserRouter>);
    expect(screen.queryByTestId('rail-server-loading')).toBeNull();
    act(() => emitPending('ws_b'));
    const mark = screen.getByTestId('rail-server-loading');
    expect(mark.closest('a')?.getAttribute('aria-label')).toBe('Beta');
    act(() => emitPending(null));
    expect(screen.queryByTestId('rail-server-loading')).toBeNull();
  });

  it('a click on the current server while another loads keeps the current one (drops the load)', () => {
    render(<BrowserRouter><Shell /></BrowserRouter>);
    fireEvent.click(screen.getByRole('link', { name: /Alpha/ }));
    expect(show).not.toHaveBeenCalled();
    act(() => emitPending('ws_b'));
    fireEvent.click(screen.getByRole('link', { name: /Alpha/ }));
    expect(show).toHaveBeenCalledWith('ws_a');
    expect(window.location.pathname).toBe(at);
  });
});
