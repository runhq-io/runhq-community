// @vitest-environment jsdom
/**
 * @mentions in the chat composer and the message list.
 *
 *  - Typing `@` opens a member picker; ↓/Enter picks; the composer shows the
 *    plain `@username`.
 *  - Sending encodes `@username` → `<@id>` (the wire format the server
 *    notifies from), and a typed name that matches a member works exactly
 *    like a pick.
 *  - A `<@id>` in a message renders as a pill with the member's CURRENT
 *    handle; a mention of the viewer is emphasised and the message accented.
 *  - An agent's reply in a room (`metadata.assistant`) renders AS the agent
 *    — its character avatar and name from the agent entity — with its
 *    action chips.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup, within } from '@testing-library/react';
import enChannels from '../../../packages/ui/src/i18n/locales/en/channels.json';

const h = vi.hoisted(() => {
  const send = vi.fn();
  const state = { messages: [] as unknown[] };
  const selectorHook = <S,>(s: S) => Object.assign((sel: (x: S) => unknown) => sel(s), { getState: () => s });
  return { send, state, selectorHook };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      const raw = (enChannels as Record<string, string>)[key];
      if (raw === undefined) throw new Error(`Missing i18n key in en/channels.json: ${key}`);
      return raw.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(vars?.[name] ?? `{{${name}}}`));
    },
  }),
}));

vi.mock('@runhq/ui', async () => ({
  // The pure Claude Code reducer/presenter the trace renders with — real,
  // pulled by path so the store graph behind the package stays out.
  ...(await vi.importActual<Record<string, unknown>>('../../../packages/ui/src/claudeCode/reducer')),
  ...(await vi.importActual<Record<string, unknown>>('../../../packages/ui/src/claudeCode/present')),
  ...(await vi.importActual<Record<string, unknown>>('../../../packages/ui/src/claudeCode/agentTurnTrace')),
  // The turn-trace store too (self-contained: React and the protocol's types).
  ...(await vi.importActual<Record<string, unknown>>('../../../packages/ui/src/stores/turnTraceStore')),
  useChannelStore: h.selectorHook({
    selectedChannelId: null,
    loadChatHistory: vi.fn(),
    sendChatMessage: h.send,
    editChatMessage: vi.fn(),
    deleteChatMessage: vi.fn(),
    channels: new Map([['c1', { id: 'c1', projectId: 'p1' }]]),
    channelAgents: new Map(),
    updateChannel: vi.fn(),
  }),
  useAgentStore: h.selectorHook({ updateAgent: vi.fn() }),
  useAgentEntityStore: h.selectorHook({
    entities: new Map([['ag_helper', { id: 'ag_helper', name: 'Helper', character: 'witch' }]]),
  }),
  useAppStore: h.selectorHook({ setMobileDrawerOpen: vi.fn(), setCurrentPage: vi.fn() }),
  useAuthStore: h.selectorHook({ user: { id: 'u_me' } }),
  useConnectionStore: h.selectorHook({ serverUrl: 'http://ws.test', wsUserId: 'u_me', serverId: 'ws1' }),
  usePresenceStore: h.selectorHook({ users: [] }),
  useIsAdmin: () => false,
  useChatMessages: () => h.state.messages,
  useHasMoreHistory: () => false,
  useIsLoadingHistory: () => false,
  useTypingAgents: () => new Map<string, string>(),
}));

vi.mock('./ModalityServer', () => ({ ModalityServer: () => null }));
vi.mock('./PreviewPanel', () => ({ PreviewPanel: () => null }));
vi.mock('./OpenClawPanel', () => ({ OpenClawPanel: () => null }));
vi.mock('./AgentSprite', () => ({
  AgentSprite: ({ character }: { character?: string | null }) => <span data-testid="agent-sprite" data-character={character ?? ''} />,
}));
vi.mock('./UserContextMenu', () => ({ UserContextMenu: () => null, useCanShowContextMenu: () => () => false }));

import { ChatPanel } from './ChannelView';

const members = [
  { user: { id: 'u_me', username: 'me', name: 'Me', avatarUrl: null }, role: 'member' },
  { user: { id: 'u_ada', username: 'ada', name: 'Ada Lovelace', avatarUrl: null }, role: 'member' },
  { user: { id: 'u_bob', username: 'bob', name: 'Bob', avatarUrl: null }, role: 'member' },
];

const message = (id: string, userId: string, content: string, extra: Record<string, unknown> = {}) => ({
  id, channelId: 'c1', userId, userName: userId, content, createdAt: new Date().toISOString(), ...extra,
});

const textarea = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const typeAt = (value: string, caret = value.length) => {
  const el = textarea();
  fireEvent.change(el, { target: { value } });
  el.setSelectionRange(caret, caret);
  fireEvent.change(el, { target: { value } });
};

beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  h.send.mockReset();
  h.state.messages = [];
  (window as unknown as { server: unknown }).server = {
    chat: { uploadChatImage: vi.fn() },
    cloud: { getServerMembers: vi.fn(async () => ({ success: true, members })) },
  };
});
afterEach(() => cleanup());

const renderPanel = async () => {
  const r = render(<ChatPanel channelId="c1" channelName="general" />);
  // Members load asynchronously; the picker needs them.
  await waitFor(() => expect((window as any).server.cloud.getServerMembers).toHaveBeenCalled());
  await new Promise((res) => setTimeout(res, 0));
  return r;
};

describe('composer mentions', () => {
  it('opens the picker on @, filters by the typed query, and inserts the handle on Enter', async () => {
    await renderPanel();
    typeAt('hey @a');
    const picker = await screen.findByTestId('mention-picker');
    expect(within(picker).getByText('@ada')).toBeTruthy();
    expect(within(picker).queryByText('@bob')).toBeNull();
    fireEvent.keyDown(textarea(), { key: 'Enter' });
    expect(textarea().value).toBe('hey @ada ');
    expect(screen.queryByTestId('mention-picker')).toBeNull();
    // The Enter that picked sent nothing (Send is async: let it settle first).
    await new Promise((res) => setTimeout(res, 0));
    expect(h.send).not.toHaveBeenCalled();
  });

  it('cycles candidates with the arrow keys and closes on Escape', async () => {
    await renderPanel();
    typeAt('@');
    const picker = await screen.findByTestId('mention-picker');
    const options = () => within(picker).getAllByRole('option');
    expect(options()[0].getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(textarea(), { key: 'ArrowDown' });
    expect(options()[1].getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(textarea(), { key: 'Escape' });
    expect(screen.queryByTestId('mention-picker')).toBeNull();
  });

  it('sends typed @usernames as <@id> tokens — typing a name works like picking it', async () => {
    await renderPanel();
    typeAt('ping @ada and @Bob, not @nobody');
    fireEvent.keyDown(textarea(), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    // Every send carries what the sender had on screen; a bare test URL
    // names no surface, so there is nothing for the agent to resolve from.
    // Send settles dictation first (it is async), then sends.
    await waitFor(() => expect(h.send).toHaveBeenCalledWith('c1', 'ping <@u_ada> and <@u_bob>, not @nobody', { view: null, label: null, projectName: null, jobName: null, pathname: '/' }));
  });

  it('does not treat an email address as a mention', async () => {
    await renderPanel();
    typeAt('mail ada@example.com');
    expect(screen.queryByTestId('mention-picker')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    await waitFor(() => expect(h.send).toHaveBeenCalledWith('c1', 'mail ada@example.com', { view: null, label: null, projectName: null, jobName: null, pathname: '/' }));
  });
});

describe('rendering mentions', () => {
  it('renders <@id> as a pill with the member\'s current handle, unknown ids as @user', async () => {
    h.state.messages = [message('m1', 'u_bob', 'cc <@u_ada> and <@u_gone>')];
    await renderPanel();
    expect(screen.getByTestId('mention-u_ada').textContent).toBe('@ada');
    expect(screen.getByTestId('mention-u_gone').textContent).toBe('@user');
    expect(screen.queryByText(/<@/)).toBeNull();
  });

  it('emphasises a mention of the viewer and accents the message', async () => {
    h.state.messages = [message('m1', 'u_bob', 'hey <@u_me> look')];
    await renderPanel();
    const pill = screen.getByTestId('mention-u_me');
    expect(pill.className).toContain('amber');
    expect(pill.closest('[data-mentions-viewer="true"]')).toBeTruthy();
  });

  // The reply is posted AS the agent (`userId` / `agentChannelId` = the
  // agent id); the avatar and name come from the agent entity, not from
  // what was stored with the message — a renamed agent reads as itself.
  it('renders an agent\'s room reply as the agent — its character, its current name — with its action chips', async () => {
    h.state.messages = [
      message('m1', 'ag_helper', 'Created the task and opened Todo.', {
        userName: 'Helper (as posted)',
        agentChannelId: 'ag_helper',
        metadata: { assistant: { turnId: 't1', agentId: 'ag_helper', actions: [
          { tool: 'create_task', summary: 'Created task "Fix login"', ok: true },
          { tool: 'deploy_project', summary: 'Triggering the deploy failed', ok: false, error: 'no environments' },
        ] } },
      }),
    ];
    await renderPanel();
    expect(screen.getByTestId('agent-sprite').getAttribute('data-character')).toBe('witch');
    expect(screen.getByText('Helper')).toBeTruthy();
    expect(screen.queryByText('Helper (as posted)')).toBeNull();
    expect(screen.getByText('Bot')).toBeTruthy();
    expect(screen.getByTestId('assistant-chat-message')).toBeTruthy();
    expect(screen.getByText('Created the task and opened Todo.')).toBeTruthy();
    const chips = within(screen.getByRole('list', { name: 'What the agent did' })).getAllByRole('listitem');
    expect(chips.map((c) => c.textContent)).toEqual(['Created task "Fix login"', 'Triggering the deploy failed']);
    expect(chips[1].getAttribute('title')).toContain('no environments');
  });

  // A reply from an agent the store no longer has (deleted, or one written
  // before replies carried the agent id) still reads as a reply: the stored
  // name, the default character, markdown and chips — keyed on the
  // metadata, never on a user id.
  it('renders a reply from an unknown agent with its stored name, still as a reply', async () => {
    h.state.messages = [
      message('m1', 'ag_gone', 'Done.', {
        userName: 'Old helper',
        agentChannelId: 'ag_gone',
        metadata: { assistant: { turnId: 't1', agentId: 'ag_gone', actions: [] } },
      }),
    ];
    await renderPanel();
    expect(screen.getByText('Old helper')).toBeTruthy();
    expect(screen.getByTestId('agent-sprite').getAttribute('data-character')).toBe('bot');
    expect(screen.getByTestId('assistant-chat-message')).toBeTruthy();
    // Not a reply: an ordinary member message is not the markdown branch.
    h.state.messages = [message('m2', 'u_bob', 'plain text', { userName: 'Bob' })];
    cleanup();
    await renderPanel();
    expect(screen.queryByTestId('assistant-chat-message')).toBeNull();
  });
});
