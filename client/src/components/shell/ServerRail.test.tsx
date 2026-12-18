// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, createEvent, within } from '@testing-library/react';
import { ServerRail, type ServerRailProps } from './ServerRail';
import type { ServerActivity } from '../../api/serverActivityApi';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';

const servers = [
  { id: 's1', name: 'Alpha', status: 'running', memberCount: 3, iconUrl: null, role: 'owner' },
  { id: 's2', name: 'Beta', status: 'stopped', memberCount: 1, iconUrl: '🚀', role: 'member' },
];
const noop = () => {};
const base: ServerRailProps = {
  servers,
  activeServerId: 's1',
  unseenCounts: new Map<string, number>(),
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

describe('ServerRail', () => {
  it('renders one square per server and marks the active one', () => {
    render(<ServerRail {...base} />);
    expect(screen.getByRole('link', { name: /Alpha/ }).getAttribute('aria-current')).toBe('true');
    expect(screen.getByRole('link', { name: /Beta/ }).getAttribute('aria-current')).toBeNull();
  });

  it('falls back to a monogram, and renders an emoji icon as text', () => {
    render(<ServerRail {...base} />);
    expect(screen.getByRole('link', { name: /Alpha/ }).textContent).toContain('A');
    expect(screen.getByRole('link', { name: /Beta/ }).textContent).toContain('🚀');
  });

  it('carries data-ws-id — the drag handler resolves drop targets through it', () => {
    const { container } = render(<ServerRail {...base} />);
    expect(container.querySelector('[data-ws-id="s1"]')).toBeTruthy();
    expect(container.querySelector('[data-ws-id="s2"]')).toBeTruthy();
  });

  it('every square is a real link to its server, so the browser owns modified clicks', () => {
    render(<ServerRail {...base} />);
    expect(screen.getByRole('link', { name: /Beta/ }).getAttribute('href')).toBe('/server/s2');
    expect(screen.getByRole('link', { name: /Alpha/ }).getAttribute('href')).toBe('/server/s1');
  });

  it('cmd-click is left to the browser (a new tab) — this tab neither selects nor prevents it', () => {
    const onSelectServer = vi.fn();
    render(<ServerRail {...base} onSelectServer={onSelectServer} />);
    const link = screen.getByRole('link', { name: /Beta/ });
    const click = createEvent.click(link, { bubbles: true, cancelable: true, metaKey: true });
    fireEvent(link, click);
    expect(click.defaultPrevented).toBe(false);
    expect(onSelectServer).not.toHaveBeenCalled();
  });

  it('cmd-click on the CONNECTED server, while its workspace is on screen, still opens a new tab', () => {
    // The no-op guard must not swallow a modified click: "open my server in
    // another tab" is a real request even when this tab is already there.
    const onSelectServer = vi.fn();
    render(<ServerRail {...base} onSelectServer={onSelectServer} />);
    const link = screen.getByRole('link', { name: /Alpha/ });
    const click = createEvent.click(link, { bubbles: true, cancelable: true, ctrlKey: true });
    fireEvent(link, click);
    expect(click.defaultPrevented).toBe(false);
    expect(onSelectServer).not.toHaveBeenCalled();
  });

  it('plain-clicks navigate in place — never a document load', () => {
    const onSelectServer = vi.fn();
    render(<ServerRail {...base} onSelectServer={onSelectServer} />);
    const link = screen.getByRole('link', { name: /Beta/ });
    const click = createEvent.click(link, { bubbles: true, cancelable: true });
    fireEvent(link, click);
    expect(click.defaultPrevented).toBe(true);
    expect(onSelectServer).toHaveBeenCalledWith('s2');
  });

  it('does not re-select the server already active while its workspace is on screen', () => {
    const onSelectServer = vi.fn();
    render(<ServerRail {...base} onSelectServer={onSelectServer} />);
    fireEvent.click(screen.getByRole('link', { name: /Alpha/ }));
    expect(onSelectServer).not.toHaveBeenCalled();
  });

  it('REPRO: clicking the connected server while Home is on screen takes you back to it', () => {
    // On the Home hub the connected server is still `activeServerId` (the
    // ring), but its workspace is NOT what is on screen — so its square is
    // the natural way back and must not be a dead click.
    const onSelectServer = vi.fn();
    render(<ServerRail {...base} isHomeActive onSelectServer={onSelectServer} />);
    fireEvent.click(screen.getByRole('link', { name: /Alpha/ }));
    expect(onSelectServer).toHaveBeenCalledWith('s1');
  });

  it('shows an unseen badge only where the count is positive', () => {
    render(<ServerRail {...base} unseenCounts={new Map([['s2', 4]])} />);
    expect(screen.getByText('4')).toBeTruthy();
    expect(screen.queryByText('0')).toBeNull();
  });

  it('caps a large unseen count at 99+', () => {
    render(<ServerRail {...base} unseenCounts={new Map([['s2', 250]])} />);
    expect(screen.getByText('99+')).toBeTruthy();
  });

  describe('status badges', () => {
    const square = (name: RegExp) => screen.getByRole('link', { name });
    const live = (over: Partial<ServerActivity> & { serverId: string }) =>
      ({ online: true, machineState: 'running', deploys: 0, jobs: 0, ...over });

    it('marks an online machine with the bottom-right dot, from the listed status before the first poll', () => {
      render(<ServerRail {...base} />);
      expect(within(square(/Alpha/)).queryByLabelText('Online')).toBeTruthy();
      expect(within(square(/Beta/)).queryByLabelText('Online')).toBeNull();
    });

    it('the live machine state wins over the listed status', () => {
      const activity = new Map([
        ['s1', live({ serverId: 's1', online: false, machineState: 'suspended' })],
        ['s2', live({ serverId: 's2' })],
      ]);
      render(<ServerRail {...base} activity={activity} />);
      expect(within(square(/Alpha/)).queryByLabelText('Online')).toBeNull();
      expect(within(square(/Beta/)).queryByLabelText('Online')).toBeTruthy();
      fireEvent.mouseEnter(square(/Alpha/));
      expect(screen.getByText('Suspended')).toBeTruthy();
    });

    it('stacks a rocket (deploying) then a jobs icon at the top right, only for what is running', () => {
      const activity = new Map([
        ['s1', live({ serverId: 's1', deploys: 1, jobs: 2 })],
        ['s2', live({ serverId: 's2', jobs: 1 })],
      ]);
      render(<ServerRail {...base} activity={activity} />);
      const alpha = within(square(/Alpha/)).getByTestId('rail-activity');
      expect([...alpha.children].map((c) => c.getAttribute('aria-label'))).toEqual(['Deploying', 'Jobs running']);
      const beta = within(square(/Beta/)).getByTestId('rail-activity');
      expect([...beta.children].map((c) => c.getAttribute('aria-label'))).toEqual(['Jobs running']);
    });

    it('shows no activity stack on an idle server', () => {
      render(<ServerRail {...base} activity={new Map([['s1', live({ serverId: 's1' })]])} />);
      expect(within(square(/Alpha/)).queryByTestId('rail-activity')).toBeNull();
    });

    it('names the rail count in the tooltip — it is unread notifications', () => {
      render(<ServerRail {...base} unseenCounts={new Map([['s1', 5]])} />);
      fireEvent.mouseEnter(square(/Alpha/));
      expect(screen.getByText('5 unread notifications')).toBeTruthy();
    });

    it('names the running work in the tooltip', () => {
      render(<ServerRail {...base} activity={new Map([['s1', live({ serverId: 's1', deploys: 1, jobs: 3 })]])} />);
      fireEvent.mouseEnter(square(/Alpha/));
      expect(screen.getByText('Deploying')).toBeTruthy();
      expect(screen.getByText('3 jobs running')).toBeTruthy();
    });
  });

  // More servers are RunHQ cloud's (ServerRail.cloud.test.tsx: create one):
  // Community's "Add a server" is the upgrade link, and creates nothing here.
  it.runIf(IS_COMMUNITY)('offers more servers as RunHQ cloud, in a new tab, creating nothing here', () => {
    const onCreateServer = vi.fn();
    render(<ServerRail {...base} onCreateServer={onCreateServer} />);
    const add = screen.getByRole('link', { name: /add a server/i });
    expect(add.getAttribute('data-upgrade-entry')).toBe('add_server');
    expect(add.getAttribute('target')).toBe('_blank');
    fireEvent.click(add);
    expect(onCreateServer).not.toHaveBeenCalled();
  });

  // The tooltip block was left behind in Layout.tsx with `setWsTooltip` never
  // called — dead since 8c9f6be01. These two cases are what make it reachable
  // again, and they are the only proof the ported content still renders.
  it('shows a hover tooltip with the name, a status label and the member count', () => {
    render(<ServerRail {...base} />);
    fireEvent.mouseEnter(screen.getByRole('link', { name: /Alpha/ }));
    expect(screen.getByText('Alpha')).toBeTruthy();
    expect(screen.getByText('Online')).toBeTruthy();
    expect(screen.getByText('3')).toBeTruthy();
  });

  it('marks a server the user was invited to, and drops the tooltip on mouse leave', () => {
    render(<ServerRail {...base} />);
    const beta = screen.getByRole('link', { name: /Beta/ });
    fireEvent.mouseEnter(beta);
    expect(screen.getByText('Stopped')).toBeTruthy();
    expect(screen.getByText('Invited')).toBeTruthy();
    fireEvent.mouseLeave(beta);
    expect(screen.queryByText('Stopped')).toBeNull();
  });

  it('opens the server context menu on right-click', () => {
    render(<ServerRail {...base} />);
    fireEvent.contextMenu(screen.getByRole('link', { name: /Beta/ }));
    expect(screen.getByRole('button', { name: /Invite Members/i })).toBeTruthy();
    // role 'member' on a server that is not the active one ⇒ not the owner,
    // so the leave action is offered.
    expect(screen.getByRole('button', { name: /Leave Server/i })).toBeTruthy();
  });

  it('routes the context menu actions to the callbacks', () => {
    const onLeave = vi.fn();
    render(<ServerRail {...base} onLeave={onLeave} />);
    fireEvent.contextMenu(screen.getByRole('link', { name: /Beta/ }));
    fireEvent.click(screen.getByRole('button', { name: /Leave Server/i }));
    expect(onLeave).toHaveBeenCalledWith('s2');
  });

  // Home is cloud-wide, so the rail — not one server's dropdown — is where it
  // belongs, and it leads every server square.
  describe('the global Home square', () => {
    it('is the first entry in the rail, above every server', () => {
      const { container } = render(<ServerRail {...base} />);
      const squares = Array.from(container.querySelectorAll('a,button'))
        .filter((el) => el.getAttribute('aria-label'));
      expect(squares[0]!.getAttribute('aria-label')).toBe('Home');
      expect(squares[1]!.getAttribute('aria-label')).toBe('Alpha');
    });

    it('is a real link to the hub, so cmd-click can open it in a new tab', () => {
      const onGoHome = vi.fn();
      render(<ServerRail {...base} onGoHome={onGoHome} />);
      const home = screen.getByRole('link', { name: 'Home' });
      expect(home.getAttribute('href')).toBe('/server/s1/home');
      fireEvent.click(home, { metaKey: true });
      expect(onGoHome).not.toHaveBeenCalled();
    });

    it('navigates in-app on a plain click — never a document load', () => {
      const onGoHome = vi.fn();
      render(<ServerRail {...base} onGoHome={onGoHome} />);
      const home = screen.getByRole('link', { name: 'Home' });
      const click = createEvent.click(home, { bubbles: true, cancelable: true });
      fireEvent(home, click);
      expect(click.defaultPrevented).toBe(true);
      expect(onGoHome).toHaveBeenCalled();
    });

    it('goes inert with no server to hang the hub URL off', () => {
      render(<ServerRail {...base} homeHref={null} />);
      const home = screen.getByRole('button', { name: 'Home' });
      expect(home.hasAttribute('href')).toBe(false);
      expect((home as HTMLButtonElement).disabled).toBe(true);
    });

    it('takes the selection marker from the server while the hub is on screen', () => {
      const { container, rerender } = render(<ServerRail {...base} />);
      // The pill is the "you are here" marker: on the active server normally...
      const pillOf = (label: string) =>
        container.querySelector(`[aria-label="${label}"]`)!.parentElement!.firstElementChild!;
      expect(pillOf('Alpha').className).toContain('h-10');
      expect(pillOf('Home').className).not.toContain('h-10');

      // ...and on Home once the hub is the view, so the rail never shows two.
      rerender(<ServerRail {...base} isHomeActive />);
      expect(pillOf('Home').className).toContain('h-10');
      expect(pillOf('Alpha').className).not.toContain('h-10');
      // The connected server keeps its ring — that is a different fact.
      expect(container.querySelector('[aria-label="Alpha"]')!.className).toContain('ring-blue-300');
    });

    it('announces itself as current to assistive tech while the hub is on screen', () => {
      render(<ServerRail {...base} isHomeActive />);
      expect(screen.getByRole('link', { name: 'Home' }).getAttribute('aria-current')).toBe('true');
    });

    it('shows a hover tooltip naming the hub as cross-server', () => {
      render(<ServerRail {...base} />);
      fireEvent.mouseEnter(screen.getByRole('link', { name: 'Home' }));
      expect(screen.getByText('Across all servers')).toBeTruthy();
    });
  });
});

describe('ServerRail — a workspace on the user\'s own machine', () => {
  it('offers no Restart for it: RunHQ cannot restart someone else\'s machine', () => {
    const withByod = [
      { id: 's1', name: 'Alpha', status: 'running', memberCount: 1, iconUrl: null, role: 'owner', deploymentType: 'remote' },
      { id: 's3', name: 'My box', status: 'online', memberCount: 1, iconUrl: null, role: 'owner', deploymentType: 'byod' },
    ];
    render(<ServerRail {...base} servers={withByod} activeServerId="s3" />);
    fireEvent.contextMenu(screen.getByRole('link', { name: /My box/ }));
    expect(screen.getByText('Invite Members')).toBeTruthy();
    expect(screen.queryByText('Restart')).toBeNull();
  });

  it('still offers Restart for a workspace RunHQ runs', () => {
    const withRemote = [
      { id: 's1', name: 'Alpha', status: 'running', memberCount: 1, iconUrl: null, role: 'owner', deploymentType: 'remote' },
    ];
    render(<ServerRail {...base} servers={withRemote} />);
    fireEvent.contextMenu(screen.getByRole('link', { name: /Alpha/ }));
    expect(screen.getByText('Restart')).toBeTruthy();
  });
});

describe('ServerRail drag-to-reorder', () => {
  const four = ['s1', 's2', 's3', 's4'].map((id, i) => ({
    id, name: `Server ${i + 1}`, status: 'running', memberCount: 1, iconUrl: null, role: 'owner',
  }));

  /** Lay the rail out like the browser does: 40px squares, 8px gaps, rail 72px wide. */
  function layOut(container: HTMLElement) {
    const rail = container.firstElementChild as HTMLElement;
    rail.getBoundingClientRect = () => ({ left: 0, right: 72, top: 0, bottom: 400 } as DOMRect);
    container.querySelectorAll<HTMLElement>('[data-ws-id]').forEach((el, i) => {
      const top = 60 + i * 48;
      el.getBoundingClientRect = () => ({ left: 0, right: 72, top, bottom: top + 40 } as DOMRect);
    });
  }

  // jsdom has no pointer capture; the browser's is a no-op to the test.
  beforeEach(() => {
    HTMLElement.prototype.setPointerCapture = vi.fn();
    HTMLElement.prototype.releasePointerCapture = vi.fn();
    HTMLElement.prototype.hasPointerCapture = vi.fn(() => false);
  });

  /** A held primary-button mouse pointer. */
  const held = { pointerId: 1, pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1 };
  const move = (clientY: number, clientX = 36) => fireEvent.pointerMove(document, { ...held, clientX, clientY });
  const release = () => fireEvent.pointerUp(document, { ...held, buttons: 0 });
  const preview = () => document.querySelector('.fixed.z-50');

  function startDrag(name: string) {
    vi.useFakeTimers();
    fireEvent.pointerDown(screen.getByRole('link', { name }), { ...held, clientX: 36, clientY: 80 });
    vi.advanceTimersByTime(200);
    vi.useRealTimers();
  }

  const lineTop = () => {
    const line = screen.queryByTestId('rail-drop-line');
    return line ? line.style.top : null;
  };

  it('the gap between two squares is ONE position with ONE line, from either side of it', () => {
    const { container } = render(<ServerRail {...base} servers={four} />);
    layOut(container);
    startDrag('Server 1');
    // Squares: s2 108–148, s3 156–196. Lower half of s2, the gap, upper half of s3.
    const tops = [140, 152, 160].map((clientY) => {
      move(clientY);
      return lineTop();
    });
    expect(tops).toEqual(['151px', '151px', '151px']);
    release();
  });

  it('dropping in that gap moves the square there', () => {
    const onReorder = vi.fn();
    const { container } = render(<ServerRail {...base} servers={four} onReorder={onReorder} />);
    layOut(container);
    startDrag('Server 1');
    move(160);
    release();
    expect(onReorder).toHaveBeenCalledWith(['s2', 's1', 's3', 's4']);
  });

  it('REPRO: after a drag the rail still draws the order it is given, never one of its own', () => {
    const order = (c: HTMLElement) => Array.from(c.querySelectorAll('[data-ws-id]')).map((e) => e.getAttribute('data-ws-id'));
    const { container, rerender } = render(<ServerRail {...base} servers={four} />);
    layOut(container);
    startDrag('Server 1');
    move(160);
    release();
    // The order changes again, e.g. dragged in another copy of the app.
    const byId = new Map(four.map((s) => [s.id, s]));
    rerender(<ServerRail {...base} servers={['s3', 's4', 's1', 's2'].map((id) => byId.get(id)!)} />);
    expect(order(container)).toEqual(['s3', 's4', 's1', 's2']);
  });

  it('the dragged square\'s own position offers no line and no drop', () => {
    const onReorder = vi.fn();
    const { container } = render(<ServerRail {...base} servers={four} onReorder={onReorder} />);
    layOut(container);
    startDrag('Server 2');
    move(112); // s2's own upper half
    expect(lineTop()).toBeNull();
    move(150); // s2|s3 gap
    expect(lineTop()).toBeNull();
    release();
    expect(onReorder).not.toHaveBeenCalled();
  });
  describe('REPRO: the square stays stuck to the cursor after the button is let go', () => {
    const withImage = four.map((s, i) => (i === 0 ? { ...s, iconUrl: 'data:image/png;base64,iVBORw0KGgo=' } : s));

    it('the browser never starts its own drag of an image icon (it swallows the release)', () => {
      const { container } = render(<ServerRail {...base} servers={withImage} />);
      const img = container.querySelector('a[aria-label="Server 1"] img')!;
      const dragStart = createEvent.dragStart(img);
      fireEvent(img, dragStart);
      expect(dragStart.defaultPrevented).toBe(true);
    });

    it('a cancelled press (the browser took the pointer) drops nothing and lets go of the square', () => {
      const onReorder = vi.fn();
      const { container } = render(<ServerRail {...base} servers={four} onReorder={onReorder} />);
      layOut(container);
      startDrag('Server 1');
      move(160);
      expect(preview()).not.toBeNull();
      fireEvent.pointerCancel(document, { ...held, buttons: 0 });
      expect(preview()).toBeNull();
      move(200);
      expect(preview()).toBeNull();
      expect(onReorder).not.toHaveBeenCalled();
    });

    it('a move with no button held ends the drag, even if the release never arrived', () => {
      const onReorder = vi.fn();
      const { container } = render(<ServerRail {...base} servers={four} onReorder={onReorder} />);
      layOut(container);
      startDrag('Server 1');
      move(160);
      expect(preview()).not.toBeNull();
      fireEvent.pointerMove(document, { ...held, buttons: 0, clientX: 36, clientY: 200 });
      expect(preview()).toBeNull();
      move(250);
      expect(preview()).toBeNull();
      expect(onReorder).not.toHaveBeenCalled();
    });

    it('the press is captured to the square, so its release is delivered wherever the cursor is', () => {
      render(<ServerRail {...base} servers={four} />);
      startDrag('Server 1');
      expect(HTMLElement.prototype.setPointerCapture).toHaveBeenCalledWith(1);
      release();
    });
  });
});
