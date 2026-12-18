// @vitest-environment jsdom
/**
 * The chat panel: the floating launcher in the top-right corner shows/hides
 * it; "‹ Chats" in its header opens the list of every chat (grouped by
 * project) and its header names the chat over the page the sidebar is sitting beside, led by the chat's own
 * project, which is also the control that changes it (server-wide or one
 * project — prefilled from the project on screen for a new chat, movable for
 * an agent chat); a room
 * renders the SAME ChatPanel the channel view always used and is marked
 * read while shown; channel management sits behind `manage_channel`.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, within, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useAuthStore, useChannelStore, useChatActivityStore, useChatDockStore, useConnectionStore, useProjectStore, useUnreadStore, useJobStore } from '@runhq/ui';

vi.mock('../../ChannelView', () => ({
  ChatPanel: (props: { channelId: string; channelName: string; autoFocus?: boolean; compact?: boolean; focusSignal?: number; coderSignIn?: React.ReactNode }) => (
    <div data-testid="chat-panel" data-channel-id={props.channelId} data-autofocus={String(!!props.autoFocus)} data-compact={String(!!props.compact)} data-focus-signal={String(props.focusSignal)}>
      {props.channelName}
      <div data-testid="chat-panel-composer">{props.coderSignIn}</div>
    </div>
  ),
}));
vi.mock('./NewChatPane', () => ({
  NewChatPane: (p: { projectId: string | null; focusSignal?: number; coderSignIn?: React.ReactNode }) => (
    <div data-testid="new-chat-pane" data-project-id={p.projectId ?? ''} data-focus-signal={String(p.focusSignal)}>
      NEW CHAT
      <div data-testid="new-chat-composer">{p.coderSignIn}</div>
    </div>
  ),
}));
vi.mock('../../../hooks/useIsMobile', () => ({ useIsMobile: () => false }));

// What a chat is WAITING FOR comes from the workspace server; the dock's part
// is asking for it, counting it in the header and opening the panel over the
// messages. The transport itself is pinned in chatAutomationsApi.test.ts.
const listChatAutomations = vi.fn();
vi.mock('../../../api/chatAutomationsApi', () => ({
  listChatAutomations: (...a: unknown[]) => listChatAutomations(...a),
  createChatAutomation: vi.fn(async () => null),
  updateChatAutomation: vi.fn(async () => null),
  deleteChatAutomation: vi.fn(async () => null),
}));

import { ChatDock } from './ChatDock';
import { ChatDockButton } from './ChatDockButton';
import { ChatDockHeader } from './ChatDockHeader';

const automation = (id: string, over: Record<string, unknown> = {}) => ({
  id, serverId: 'srv_1', channelId: 'a1', kind: 'schedule', instruction: 'Post the digest',
  createdBy: 'u_me', createdByName: 'Kai', enabled: true, trigger: null,
  schedule: { cron: '0 9 * * *', timezone: 'UTC' },
  lastFiredAt: null, fireCount: 0, lastError: null, createdAt: 1, updatedAt: null, ...over,
}) as any;

const channel = (id: string, name: string, projectId: string, extra: Record<string, unknown> = {}) =>
  ({ id, name, type: 'chat', projectId, sortOrder: 0, enabledFeatures: ['chat'], isPrivate: false, ...extra }) as any;

beforeEach(() => {
  useChatDockStore.getState().clearAll();
  useChatActivityStore.getState().clearAll();
  // The dock always hangs off a connected server (its rooms' links need it).
  useConnectionStore.setState({ serverName: 'Acme', serverId: 'srv_1' } as any);
  useAuthStore.setState({ user: { id: 'u_me' } } as any);
  useProjectStore.setState({
    projects: new Map([
      ['p1', { id: 'p1', name: 'Webapp', sortOrder: 0 } as any],
      ['p2', { id: 'p2', name: 'Widget', sortOrder: 1 } as any],
    ]),
    selectedProjectId: 'p1',
  } as any);
  useChannelStore.setState({
    channels: new Map([
      ['c1', channel('c1', 'general', 'p1')],
      ['c2', channel('c2', 'design', 'p2', { isPrivate: true })],
      ['todo1', channel('todo1', 'Todo', 'p1', { type: 'todo' })],
      ['s1', channel('s1', 'create-a-project', null as never, { enabledFeatures: ['chat', 'assistant'], createdBy: 'u_me' })],
      ['a1', channel('a1', 'deploy-staging', 'p1', { enabledFeatures: ['chat', 'assistant'], createdBy: 'u_other' })],
    ]),
    selectedChannelId: null,
    hasMoreHistory: new Map(),
    loadChatHistory: vi.fn(),
    moveAgentChat: vi.fn(async () => {}),
  } as any);
  (window as unknown as { server: unknown }).server = {
    assistant: {
      listAgents: vi.fn(async () => [
        { id: 'ag_helper', name: 'Helper', character: 'witch', engine: 'api', model: null, available: true, isDefault: true },
        { id: 'ag_claude', name: 'Claude coder', character: 'bot', engine: 'claude', model: 'claude-opus-4-1', available: true, isDefault: false },
      ]),
    },
  };
  useJobStore.setState({ jobs: new Map() } as any);
  // Pending by default: a list that has not answered yet updates nothing, so
  // a test that is not ABOUT automations neither waits for one nor renders a
  // state it never asked for. The tests below that care resolve it themselves.
  listChatAutomations.mockReset().mockReturnValue(new Promise(() => {}));
  useUnreadStore.setState({ serverCounts: new Map([['c1', 5], ['c2', 2], ['s1', 1]]), lastSeenCounts: new Map([['c1', 2], ['c2', 2], ['s1', 0]]) });
});
afterEach(() => cleanup());

/**
 * The dock reads the URL to say what the user is VIEWING beside the chat
 * (`useViewingContext`), so every render needs a router. `path` is the page
 * the sidebar is sitting next to.
 */
function renderShell(props: Partial<React.ComponentProps<typeof ChatDock>> = {}, path = '/server/srv_1/project/p1/jobs') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ChatDockButton />
      <ChatDock projectOnScreen="p1" canManageChannels={false} {...props} />
    </MemoryRouter>,
  );
}

/**
 * The chat's project leads line 1 of the header, and IS the control that
 * changes it — one click, no menu in front of it. It is a <button> only where
 * the viewer may change it; elsewhere it is the same words as plain text.
 */
function projectLine(): HTMLElement {
  return screen.getByTestId('chat-dock-scope');
}

/** Whether the project shown in line 1 can be changed from there. */
function projectSwitchable(): boolean {
  return projectLine().tagName === 'BUTTON';
}

/** Open a chat's ⋯ menu (or hand back the one already up). */
function roomMenu(chatName: string): HTMLElement {
  if (!screen.queryByRole('menu', { name: `${chatName} actions` })) {
    fireEvent.click(screen.getByRole('button', { name: `Actions for ${chatName}` }));
  }
  return screen.getByRole('menu', { name: `${chatName} actions` });
}

describe('ChatDockButton', () => {
  it('shows the unread total across every chat and shows/hides the sidebar', () => {
    renderShell();
    const button = screen.getByTestId('chat-dock-button');
    expect(button.getAttribute('aria-pressed')).toBe('false');
    // 3 unread in #general + 1 in the server-wide chat.
    expect(screen.getByTestId('chat-dock-unread').textContent).toBe('4');
    expect(screen.queryByTestId('chat-dock')).toBeNull();
    fireEvent.click(button);
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByTestId('chat-dock')).toBeTruthy();
    fireEvent.click(button);
    expect(screen.queryByTestId('chat-dock')).toBeNull();
  });

  /**
   * The ACTIVE count: chats with a turn running or automations armed, from
   * the workspace's own activity news. Idle and finished chats are not
   * counted, and neither is a chat the viewer does not have.
   */
  it('counts the active chats — working or armed — and pulses only while one is working', () => {
    const activity = useChatActivityStore.getState();
    activity.apply('a1', { working: false, armed: 2 });
    activity.apply('s1', { working: false, armed: 1 });
    activity.apply('not-mine', { working: true, armed: 0 });
    renderShell();
    const badge = screen.getByTestId('chat-dock-active');
    expect(badge.textContent).toBe('2');
    expect(badge.getAttribute('data-working')).toBeNull();
    expect(screen.getByTestId('chat-dock-button').getAttribute('aria-label')).toBe('Help — 2 active chats, 4 unread');

    act(() => useChatActivityStore.getState().apply('c1', { working: true, armed: 0 }));
    expect(screen.getByTestId('chat-dock-active').textContent).toBe('3');
    expect(screen.getByTestId('chat-dock-active').getAttribute('data-working')).toBe('true');
    expect(screen.getByTestId('chat-dock-button').getAttribute('aria-label')).toBe('Help — 3 active chats (1 working), 4 unread');

    // Every chat done or idle: no badge at all.
    act(() => {
      for (const id of ['a1', 's1', 'c1']) useChatActivityStore.getState().apply(id, { working: false, armed: 0 });
    });
    expect(screen.queryByTestId('chat-dock-active')).toBeNull();
  });

  it('names the keyboard way in, which does more than the button does', () => {
    renderShell();
    // The tooltip carries the shortcut so it is discoverable from the button it
    // mirrors; the accessible name stays the unread state, not the chord.
    expect(screen.getByTestId('chat-dock-button').getAttribute('title')).toBe('Help — 4 unread (Ctrl+Shift+L)');
    expect(screen.getByTestId('chat-dock-button').getAttribute('aria-label')).toBe('Help — 4 unread');
  });

  /**
   * The launcher is a NAMED item of the top bar (mounted in its right slot by
   * `Layout`, left of the account badge), not a round glyph floating over the
   * workspace's corner on top of whatever the page drew there. So: the words
   * are in the button, it is in the flow of its row, and it is a quiet bar button.
   */
  it('is a labelled button in the bar, not a floating glyph', () => {
    renderShell();
    const button = screen.getByTestId('chat-dock-button');
    expect(button.textContent).toContain('Help');
    expect(button.className).not.toContain('absolute');
    expect(button.className).not.toContain('rounded-full');
    expect(button.className).not.toContain('bg-blue-300');
  });

  /**
   * The launcher does NOT become a second ×. The panel carries its own close
   * in its header, and a launcher that flipped to an × put two of them on
   * screen at once — one directly above the other.
   */
  it('stays a launcher while the panel is open, so there is one close control', () => {
    renderShell();
    const button = screen.getByTestId('chat-dock-button');
    fireEvent.click(button);
    expect(screen.getByTestId('chat-dock')).toBeTruthy();
    // One × on screen, and it belongs to the panel.
    const closes = screen.getAllByRole('button', { name: /^(hide chat|close)$/i });
    expect(closes).toHaveLength(1);
    expect(screen.getByTestId('chat-dock').contains(closes[0])).toBe(true);
  });

  it('offers to close while the panel is open, and keeps counting the rest', () => {
    renderShell();
    const button = screen.getByTestId('chat-dock-button');
    fireEvent.click(button);
    expect(button.getAttribute('aria-label')).toBe('Hide Help — 4 unread');
    // The count is a fact about the CHATS, not about this button: an unread
    // message in another room is exactly what is worth knowing while the panel
    // is open, so it does not vanish with the state change.
    expect(screen.getByTestId('chat-dock-unread').textContent).toBe('4');
    fireEvent.click(button);
    expect(button.getAttribute('aria-label')).toBe('Help — 4 unread');
  });
});

describe('ChatDock', () => {
  // Ctrl+Shift+L is an engage key: it shows the sidebar AND asks for the cursor.
  // The dock's only part in that is handing the request to whichever view is on
  // screen — the composers own the focusing.
  it('passes the engage request to whichever view is shown', () => {
    renderShell();
    act(() => { useChatDockStore.getState().engage(); });
    const before = Number(screen.getByTestId('new-chat-pane').getAttribute('data-focus-signal'));
    expect(before).toBeGreaterThan(0);

    // A second press on the shown sidebar is still a request: the number moves,
    // so a mounted composer hears it.
    act(() => { useChatDockStore.getState().engage(); });
    expect(Number(screen.getByTestId('new-chat-pane').getAttribute('data-focus-signal'))).toBe(before + 1);

    // A room gets it the same way — engaging keeps the view, it does not reset
    // the user to a blank new chat.
    act(() => { useChatDockStore.getState().showChannel('a1'); });
    act(() => { useChatDockStore.getState().engage(); });
    expect(Number(screen.getByTestId('chat-panel').getAttribute('data-focus-signal'))).toBe(before + 2);
  });

  /**
   * The panel is a FULL-HEIGHT column down the right of the workspace — the
   * top bar's identity row to the bottom of the window, flush against the
   * right edge. It is not a corner card: 70vh started it two thirds of the
   * way down the screen, so a conversation opened with its first message
   * already scrolled away and the space above it was window the chat could
   * have been using.
   *
   * It is positioned in the workspace COLUMN, which starts at the top of the
   * bar, and drops by exactly one identity row — the shared
   * `--runhq-navbar-identity-h` that the row itself is sized from. So it
   * COVERS the bar's TOOLS row and stops under the account badge and the
   * chat launcher, the one band that must stay reachable while a chat is
   * open (it is what closes the chat).
   *
   * Against that column rather than the window (`fixed`): the bar is not
   * always the same distance from the top of the screen — the MFA banner
   * sits above it — so no offset from the WINDOW could be right.
   *
   * The WIDTH still comes from the window (`40vw`, nothing clamping it):
   * percentages would resolve against that same column — everything right of
   * the server rail, the channel pane and the jobs list — and drew a panel
   * 31% of the screen wide.
   */
  it('runs from under the top bar\'s identity row to the bottom, over the tools row, and opens on a new chat for the project on screen', () => {
    const { rerender } = renderShell();
    act(() => { useChatDockStore.getState().show(); });
    const dock = screen.getByTestId('chat-dock');
    // Positioned in the workspace column (which starts at the top of the
    // bar), not against the window — the bar's distance from the top of the
    // screen is not fixed.
    expect(dock.className).toContain('absolute');
    expect(dock.className).not.toContain('fixed');
    // One identity row down — the same variable that row's height comes from,
    // never a number copied from it — to the bottom, flush to the right edge.
    expect(dock.className).toContain('top-[var(--runhq-navbar-identity-h)]');
    expect(dock.className).toContain('bottom-0');
    // NOT pinned to the top of the column: that would bury the account badge
    // and the chat launcher under the panel.
    expect(dock.className).not.toContain('inset-y-0');
    expect(dock.className).not.toContain('top-0');
    expect(dock.className).toContain('right-0');
    // Width still measured against the window, and nothing clamps it.
    expect(dock.className).toContain('w-[40vw]');
    expect(dock.className).not.toMatch(/\b(w|h)-\[\d+%\]/);
    expect(dock.className).not.toMatch(/\b(min|max)-[wh]-/);
    // No fraction of the window's height, and no corner card to round off.
    expect(dock.className).not.toMatch(/\bh-\[[^\]]*vh[^\]]*\]/);
    expect(dock.className).not.toContain('rounded');
    // It takes no part in the row's flex layout at all.
    expect(dock.className).not.toContain('shrink-0');
    expect(screen.getByTestId('chat-dock-title').textContent).toBe('New chat');
    expect(screen.getByTestId('new-chat-pane').getAttribute('data-project-id')).toBe('p1');
    // The project the chat will be created in is prefilled from the project
    // on screen — named, and changed, at the head of line 1.
    const select = () => projectLine();
    expect(select().getAttribute('data-project-id')).toBe('p1');
    expect(select().textContent).toBe('Webapp');
    expect(projectSwitchable()).toBe(true);
    // …and follows it until the user picks. What is ON SCREEN, not what the
    // store remembers: the Server Dashboard (no project) means server-wide,
    // even though `selectedProjectId` still names the last project.
    const shell = (projectOnScreen: string | null) => (
      <MemoryRouter initialEntries={['/server/srv_1/project/p1/jobs']}>
        <ChatDockButton /><ChatDock projectOnScreen={projectOnScreen} canManageChannels={false} />
      </MemoryRouter>
    );
    rerender(shell('p2'));
    expect(select().textContent).toBe('Widget');
    expect(screen.getByTestId('new-chat-pane').getAttribute('data-project-id')).toBe('p2');
    rerender(shell(null));
    expect(select().textContent).toBe('Server-wide');
    expect(screen.getByTestId('new-chat-pane').getAttribute('data-project-id')).toBe('');
    rerender(shell('p2'));
    // Our own menu, not a native <select> (whose option list is the browser's light theme).
    fireEvent.click(select());
    const menu = screen.getByRole('menu', { name: 'Project' });
    expect(within(menu).getAllByRole('menuitemradio').map((o) => o.textContent)).toEqual(['Server-wide', 'Webapp', 'Widget']);
    expect(within(menu).getByRole('menuitemradio', { name: 'Widget' }).getAttribute('aria-checked')).toBe('true');
    fireEvent.click(within(menu).getByRole('menuitemradio', { name: 'Server-wide' }));
    expect(screen.queryByRole('menu', { name: 'Project' })).toBeNull();
    expect(select().textContent).toBe('Server-wide');
    expect(screen.getByTestId('new-chat-pane').getAttribute('data-project-id')).toBe('');
    rerender(shell('p1'));
    expect(select().textContent).toBe('Server-wide');
  });

  it('"‹ Chats" lists every chat by project (server-wide first) with unread counts, and opens one', () => {
    renderShell();
    act(() => { useChatDockStore.getState().show(); });
    // The way back is named, and counts what is unread elsewhere.
    fireEvent.click(screen.getByRole('button', { name: 'All chats, 4 unread' }));
    const list = screen.getByRole('navigation', { name: 'Chats' });
    const groups = within(list).getAllByRole('region').map((g) => g.getAttribute('aria-label'));
    expect(groups).toEqual(['Server-wide', 'Webapp', 'Widget']);
    // Seeded tool channels (Todo) are not chats.
    expect(within(list).queryByText('Todo')).toBeNull();
    expect(within(list).getByTestId('dock-unread-c1').textContent).toBe('3');
    expect(screen.queryByTestId('new-chat-pane')).toBeNull();
    fireEvent.click(within(list).getByRole('button', { name: /design/ }));
    const panel = screen.getByTestId('chat-panel');
    expect(panel.getAttribute('data-channel-id')).toBe('c2');
    expect(panel.getAttribute('data-autofocus')).toBe('true');
    expect(panel.getAttribute('data-compact')).toBe('true');
    expect(screen.getByTestId('chat-dock-title').textContent).toBe('design');
    expect(screen.getByTestId('chat-dock-scope').textContent).toBe('Widget');
    expect(projectLine().getAttribute('data-project-id')).toBe('p2');
  });

  it('starts a new chat from the chats list', () => {
    renderShell();
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    fireEvent.click(screen.getByTestId('chat-dock-all-chats'));
    fireEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.getByTestId('new-chat-pane')).toBeTruthy();
  });

  it('lets the starter (or a channel manager) move an agent chat between projects; other rooms are read-only', () => {
    renderShell();
    // My own agent chat: movable.
    act(() => { useChatDockStore.getState().showChannel('s1'); });
    expect(projectLine().textContent).toBe('Server-wide');
    expect(projectSwitchable()).toBe(true);
    fireEvent.click(projectLine());
    fireEvent.click(within(screen.getByRole('menu', { name: 'Project' })).getByRole('menuitemradio', { name: 'Widget' }));
    expect(useChannelStore.getState().moveAgentChat).toHaveBeenCalledWith('s1', 'p2');
    // Someone else's agent chat: not mine to move, but still named.
    act(() => { useChatDockStore.getState().showChannel('a1'); });
    expect(projectLine().textContent).toBe('Webapp');
    expect(projectSwitchable()).toBe(false);
    // …unless I manage channels.
    cleanup();
    renderShell({ canManageChannels: true });
    act(() => { useChatDockStore.getState().showChannel('a1'); });
    expect(projectSwitchable()).toBe(true);
    // An ordinary room is never moved from here.
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    expect(projectSwitchable()).toBe(false);
  });

  // Nobody chooses the agent here: a chat runs on the room's own agent, else
  // the server's default. All that shows in the composer is the sign-in of that
  // agent's coder while it is logged out.
  it('offers no agent to pick, only the sign-in of the coder the shown chat runs on', async () => {
    const listAgents = vi.fn(async () => [
      { id: 'ag_helper', name: 'Helper', character: 'witch', engine: 'api', model: null, available: true, isDefault: true },
      { id: 'ag_claude', name: 'Claude coder', character: 'bot', engine: 'claude', model: null, available: false, unavailableReason: 'not_logged_in', isDefault: false },
    ]);
    (window as unknown as { server: { assistant: unknown } }).server.assistant = { listAgents };
    const channels = new Map(useChannelStore.getState().channels);
    channels.set('s1', { ...channels.get('s1'), assistantAgentId: 'ag_claude' });
    act(() => { useChannelStore.setState({ channels } as any); });
    renderShell();
    act(() => { useChatDockStore.getState().show(); });
    await waitFor(() => expect(listAgents).toHaveBeenCalled());
    // A new chat runs on the default, an API agent: nothing to sign in to.
    await act(async () => {});
    expect(screen.queryByTestId('chat-dock-coder-sign-in')).toBeNull();
    expect(screen.queryByRole('menu', { name: 'Agent' })).toBeNull();
    // A room with its own logged-out coder offers that coder's sign-in, in the composer.
    act(() => { useChatDockStore.getState().showChannel('s1'); });
    const signIn = await screen.findByTestId('chat-dock-coder-sign-in');
    expect(signIn.textContent).toBe('Sign in to Claude');
    expect(screen.getByTestId('chat-panel-composer').contains(signIn)).toBe(true);
  });

  it('marks the shown room read (badge counts the rest) and loads its history', () => {
    renderShell();
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    expect(screen.getByTestId('chat-dock-unread').textContent).toBe('1');
    expect(useUnreadStore.getState().lastSeenCounts.get('c1')).toBe(5);
    expect(useChannelStore.getState().loadChatHistory).toHaveBeenCalledWith('c1');
  });

  it('falls back to a new chat when the shown room disappears', () => {
    renderShell();
    act(() => { useChatDockStore.getState().showChannel('c2'); });
    expect(screen.getByTestId('chat-panel').getAttribute('data-channel-id')).toBe('c2');
    const channels = new Map(useChannelStore.getState().channels);
    channels.delete('c2');
    act(() => { useChannelStore.setState({ channels } as any); });
    expect(screen.getByTestId('new-chat-pane')).toBeTruthy();
    expect(useChatDockStore.getState().view).toEqual({ kind: 'new' });
  });

  it("offers a room's delete only with manage_channel, settings always; a new chat has no ⋯ at all", () => {
    const onDeleteChannel = vi.fn();
    const onOpenChannelSettings = vi.fn();
    const { unmount } = renderShell({ canManageChannels: false, onDeleteChannel, onOpenChannelSettings });
    act(() => { useChatDockStore.getState().show(); });
    // A chat that does not exist yet has no link to share and no channel to
    // settle or delete, and its project is chosen in line 1 — so there is
    // nothing left for a ⋯ to hold, and it is not shown.
    expect(screen.queryByRole('button', { name: 'Actions for New chat' })).toBeNull();
    expect(projectLine().textContent).toBe('Webapp');
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    fireEvent.click(screen.getByRole('button', { name: 'Actions for general' }));
    expect(screen.queryByRole('menuitem', { name: /Delete channel/ })).toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: /Channel settings/ }));
    expect(onOpenChannelSettings).toHaveBeenCalledWith('c1');
    unmount();

    renderShell({ canManageChannels: true, onDeleteChannel, onOpenChannelSettings });
    act(() => { useChatDockStore.getState().showChannel('c2'); });
    fireEvent.click(screen.getByRole('button', { name: 'Actions for design' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /Delete channel/ }));
    expect(onDeleteChannel).toHaveBeenCalledWith('c2');
  });

  it('heads with what the chat is for and which chat, then what the page is showing', () => {
    renderShell();
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    const dock = screen.getByTestId('chat-dock');
    const rows = [...dock.querySelectorAll('[data-testid="chat-dock-viewing"], [data-testid="chat-dock-scope"], [data-testid="chat-dock-title"]')]
      .map((el) => el.getAttribute('data-testid'));
    // Line 1 is one heading of two parts, the scope first; the page the
    // sidebar sits beside follows it.
    expect(rows).toEqual(['chat-dock-scope', 'chat-dock-title', 'chat-dock-viewing']);
    const scope = screen.getByTestId('chat-dock-scope');
    expect(scope.textContent).toBe('Webapp');
    expect(scope.getAttribute('data-project-id')).toBe('p1');
    // The chat's name is its name, not a control; the way to other chats
    // leads the line.
    expect(screen.getByTestId('chat-dock-title').closest('button')).toBeNull();
    const back = screen.getByTestId('chat-dock-all-chats');
    expect(back.compareDocumentPosition(scope) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The chat's project is still not a row of its own — it shares line 1 —
    // and it is no longer duplicated inside the ⋯ menu.
    expect(screen.queryByTestId('chat-dock-project')).toBeNull();
    // Hiding the sidebar is the sidebar's own control: it stays at the top
    // right, on the chat's own row, beside the room's ⋯.
    const hide = screen.getByRole('button', { name: 'Hide chat' });
    expect(hide.closest('div')!.contains(screen.getByTestId('chat-dock-title'))).toBe(true);
    const actions = screen.getByRole('button', { name: 'Actions for general' });
    expect(actions.closest('div')!.contains(screen.getByTestId('chat-dock-title'))).toBe(true);
  });

  /**
   * The shell's transient prompts live in the bottom-right corner this panel
   * covers (the update indicator, the pending-build launcher, the
   * notification-permission prompt) and they draw ABOVE it, so an open chat
   * had them sitting on its composer. Neither side imports the other: the
   * panel publishes the strip of the right edge it takes, and a corner toast
   * offsets itself by `--runhq-corner-right`.
   *
   * SIDEWAYS, not upwards: the panel now runs the full height of the window,
   * so there is no height left to lift a toast clear of it — the only way
   * past a full-height column is around it.
   */
  it('reserves the right edge it occupies while it is open, and gives it back when closed', () => {
    const read = () => document.documentElement.style.getPropertyValue('--runhq-corner-right');
    const { unmount } = renderShell();
    expect(read()).toBe('');
    act(() => { useChatDockStore.getState().show(); });
    expect(read()).toBe('calc(40vw + 1rem)');
    // Nothing is reserved at the bottom any more — a full-height panel cannot
    // be cleared by moving a toast up.
    expect(document.documentElement.style.getPropertyValue('--runhq-corner-bottom')).toBe('');
    act(() => { useChatDockStore.getState().close(); });
    expect(read()).toBe('');
    // And a panel that goes away with the page leaves nothing reserved.
    act(() => { useChatDockStore.getState().show(); });
    expect(read()).toBe('calc(40vw + 1rem)');
    unmount();
    expect(read()).toBe('');
  });

  /**
   * Line 1 already reads "Webapp › # general", so repeating "Webapp" at the
   * head of line 2 is the same word twice. It drops off the VISIBLE line —
   * and stays on the tooltip, which is what the wire carries, so the two can
   * never drift apart unnoticed.
   */
  it('says what the page beside it is showing, without the project the line above already names', () => {
    useJobStore.setState({ jobs: new Map([['j1', { id: 'j1', name: 'fix login' } as any]]) } as any);
    renderShell({}, '/server/srv_1/project/p1/jobs/j1');
    // #general belongs to p1, and the page is p1's.
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    const line = screen.getByTestId('chat-dock-viewing');
    expect(line.textContent).toBe('ViewingJobs › fix login');
    // The agent is still told the whole breadcrumb, project and all.
    expect(line.getAttribute('title')).toBe(
      'Webapp › Jobs › fix login — the agent is told this with every message you send',
    );
  });

  it("keeps the PAGE's project when it is not the chat's — the only case line 1 does not cover", () => {
    useJobStore.setState({ jobs: new Map([['j1', { id: 'j1', name: 'fix login' } as any]]) } as any);
    // The chat is #design, which belongs to p2; the page is p1's.
    renderShell({}, '/server/srv_1/project/p1/jobs/j1');
    act(() => { useChatDockStore.getState().showChannel('c2'); });
    expect(screen.getByTestId('chat-dock-viewing').textContent).toBe('ViewingWebapp › Jobs › fix login');
    // …and a server-wide chat, which belongs to no project at all.
    act(() => { useChatDockStore.getState().showChannel('s1'); });
    expect(screen.getByTestId('chat-dock-viewing').textContent).toBe('ViewingWebapp › Jobs › fix login');
  });

  it('keeps a page with no project of its own whole — there is no crumb to drop', () => {
    renderShell({}, '/server/srv_1/settings?section=team');
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    expect(screen.getByTestId('chat-dock-viewing').textContent).toBe('ViewingServer settings › Team');
  });

  it('shows no viewing line on a page it cannot name — and sends nothing either', () => {
    // A bare project URL has not settled on a tool yet; naming one would name
    // the wrong one, so the line is absent here exactly as it is on the wire.
    renderShell({}, '/server/srv_1/project/p1');
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    expect(screen.queryByTestId('chat-dock-viewing')).toBeNull();
  });

  it("copies a room's link from its ⋯ menu — every room, whatever the viewer may manage", async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    useConnectionStore.setState({ serverId: 'srv_1' } as any);
    renderShell({ canManageChannels: false });
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    fireEvent.click(screen.getByRole('button', { name: 'Actions for general' }));
    const item = screen.getByRole('menuitem', { name: 'Share link' });
    fireEvent.click(item);
    // The room's deep link, on this origin: the project room opens through
    // its project…
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(`${window.location.origin}/server/srv_1/project/p1/chat/c1`));
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Link copied' })).toBeTruthy());
    // The menu closes by itself once the outcome has been shown.
    await waitFor(() => expect(screen.queryByRole('menu', { name: 'general actions' })).toBeNull(), { timeout: 3000 });

    // …and a server-wide room through the channel route.
    act(() => { useChatDockStore.getState().showChannel('s1'); });
    fireEvent.click(screen.getByRole('button', { name: 'Actions for create-a-project' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Share link' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith(`${window.location.origin}/server/srv_1/channel/s1`));
  });

  it('says so when the clipboard refuses the link', async () => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => { throw new Error('denied'); }) } });
    useConnectionStore.setState({ serverId: 'srv_1' } as any);
    renderShell();
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    fireEvent.click(screen.getByRole('button', { name: 'Actions for general' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Share link' }));
    await waitFor(() => expect(screen.getByRole('menuitem', { name: "Couldn't copy" })).toBeTruthy());
  });

  it('hides from its header and keeps the view for next time', () => {
    renderShell();
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    fireEvent.click(screen.getByRole('button', { name: 'Hide chat' }));
    expect(screen.queryByTestId('chat-dock')).toBeNull();
    expect(useChatDockStore.getState()).toMatchObject({ open: false, view: { kind: 'channel', channelId: 'c1' } });
  });
});

/**
 * A chat can be WAITING FOR things — triggers it was given in conversation and
 * schedules armed from the panel. A per-chat property, so an item of the ⋯
 * menu (see ChatDockHeader's header comment), not a new header row.
 */
describe('ChatDock automations', () => {
  it('asks only an AGENT chat what it is waiting for, and counts what is armed', async () => {
    listChatAutomations.mockResolvedValue([automation('au_1'), automation('au_2', { enabled: false })]);
    renderShell();
    act(() => { useChatDockStore.getState().showChannel('a1'); });
    await waitFor(() => expect(listChatAutomations).toHaveBeenCalledWith('a1'));
    // Only what is ENABLED is waiting for anything, so only that is counted.
    await waitFor(() => expect(within(roomMenu('deploy-staging')).getByTestId('chat-dock-automation-count').textContent).toBe('1'));

    // An ordinary room has no automations and is never asked.
    listChatAutomations.mockClear();
    act(() => { useChatDockStore.getState().showChannel('c1'); });
    expect(within(roomMenu('general')).queryByTestId('chat-dock-automations')).toBeNull();
    expect(listChatAutomations).not.toHaveBeenCalled();
  });

  it('opens the panel over the messages, leaving the conversation mounted underneath', async () => {
    listChatAutomations.mockResolvedValue([automation('au_1')]);
    renderShell();
    act(() => { useChatDockStore.getState().showChannel('a1'); });
    fireEvent.click(within(roomMenu('deploy-staging')).getByTestId('chat-dock-automations'));
    const panel = await screen.findByTestId('chat-automations-panel');
    expect(panel.getAttribute('aria-label')).toBe('Automations for deploy-staging');
    await waitFor(() => expect(screen.getByTestId('automation-au_1')).toBeTruthy());
    // The chat is still there, behind it — closing the panel returns to it
    // exactly where it was.
    expect(screen.getByTestId('chat-panel').getAttribute('data-channel-id')).toBe('a1');
    fireEvent.click(screen.getByRole('button', { name: 'Close automations' }));
    expect(screen.queryByTestId('chat-automations-panel')).toBeNull();

    // The panel belongs to the chat it was opened over: another chat's
    // automations are not this one's.
    fireEvent.click(within(roomMenu('deploy-staging')).getByTestId('chat-dock-automations'));
    expect(screen.getByTestId('chat-automations-panel')).toBeTruthy();
    act(() => { useChatDockStore.getState().showChannel('s1'); });
    expect(screen.queryByTestId('chat-automations-panel')).toBeNull();
  });
});

/**
 * Automations is OPTIONAL to the header: a surface that has nothing to open
 * must not show a dead line.
 */
describe('ChatDockHeader without the new props', () => {
  const room = channel('a1', 'deploy-staging', 'p1', { enabledFeatures: ['chat', 'assistant'] });

  it('hides automations when the prop is absent', () => {
    render(
      <MemoryRouter>
        <ChatDockHeader
          view={{ kind: 'channel', channelId: 'a1' }}
          room={room}
          serverId="srv_1"
          otherUnread={0}
          projects={[]}
          projectId="p1"
          canChangeProject={false}
          onChangeProject={() => {}}
          viewing={null}
          canManageChannels={false}
          onClose={() => {}}
        />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Actions for deploy-staging' }));
    expect(screen.queryByTestId('chat-dock-automations')).toBeNull();
    // Share link still stands: it needs nothing but the room.
    expect(screen.getByRole('menuitem', { name: 'Share link' })).toBeTruthy();
  });

  it('shows Automations with no count until something is armed', () => {
    const onOpenAutomations = vi.fn();
    const header = (automationCount: number) => (
      <MemoryRouter>
        <ChatDockHeader
          view={{ kind: 'channel', channelId: 'a1' }}
          room={room}
          serverId="srv_1"
          otherUnread={0}
          projects={[]}
          projectId="p1"
          canChangeProject={false}
          onChangeProject={() => {}}
          viewing={null}
          canManageChannels={false}
          onOpenAutomations={onOpenAutomations}
          automationCount={automationCount}
          onClose={() => {}}
        />
      </MemoryRouter>
    );
    const { rerender } = render(header(0));
    fireEvent.click(screen.getByRole('button', { name: 'Actions for deploy-staging' }));
    expect(screen.getByTestId('chat-dock-automations').textContent).toBe('Automations…');
    expect(screen.queryByTestId('chat-dock-automation-count')).toBeNull();
    rerender(header(3));
    expect(screen.getByTestId('chat-dock-automation-count').textContent).toBe('3');
    fireEvent.click(screen.getByTestId('chat-dock-automations'));
    expect(onOpenAutomations).toHaveBeenCalledTimes(1);
  });
});
