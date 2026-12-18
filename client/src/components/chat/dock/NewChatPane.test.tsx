// @vitest-environment jsdom
/**
 * A project's Agent Chat before it is a room: the first message creates the
 * room (named after it, an agent chat), moves the dock to it, and is sent
 * into it. A failed creation is said, and nothing is sent. The empty state
 * says what the chat is about and names no agent — nobody chooses one — and,
 * with no agents, says where to add one.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { FakeRecognition, installFakeSpeechRecognition, uninstallFakeSpeechRecognition } from '../../../test/fakeSpeechRecognition';
import type { AssistantAgentOption } from '@runhq/server-protocol';
import { useChannelStore, useChatDockStore, useConnectionStore, useProjectStore, useUnreadStore } from '@runhq/ui';
import enChannels from '../../../../../packages/ui/src/i18n/locales/en/channels.json';
import { NewChatPane } from './NewChatPane';
import { clearMemoryDrafts } from '../../../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

// The tray's wording, from the real English strings (no i18n runtime here).
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      ((enChannels as Record<string, string>)[key] ?? key).replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(vars?.[name] ?? '')),
  }),
}));

const composer = () => screen.getByRole('textbox', { name: 'Message the assistant' }) as HTMLTextAreaElement;

const options: AssistantAgentOption[] = [
  { id: 'ag_helper', name: 'Helper', character: 'witch', engine: 'api', model: null, available: true, isDefault: true },
  { id: 'ag_claude', name: 'Claude coder', character: 'bot', engine: 'claude', model: 'claude-opus-4-1', available: true, isDefault: false },
];
const agents = { options, loaded: true };

beforeEach(() => {
  // Drafts outlive a mount (that is the point), so each test starts with none.
  window.sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  useChatDockStore.getState().clearAll();
  // `serverId: null` explicitly: setState MERGES, so a test that connects to a
  // server would otherwise leave it connected for every test after it — and
  // the viewing context a message carries is resolved against it.
  useConnectionStore.setState({ connected: true, serverName: 'Acme', serverId: null } as any);
  useProjectStore.setState({ projects: new Map([['p1', { id: 'p1', name: 'Webapp', sortOrder: 0 } as any], ['p2', { id: 'p2', name: 'Widget', sortOrder: 1 } as any]]) } as any);
  const room = (id: string, name: string, projectId: string | null) =>
    ({ id, name, type: 'chat', projectId, sortOrder: 0, enabledFeatures: ['chat', 'assistant'], isPrivate: false }) as any;
  useChannelStore.setState({
    channels: new Map([['a1', room('a1', 'add-users', 'p1')], ['a2', room('a2', 'deploy-staging', 'p1')], ['b1', room('b1', 'widget-copy', 'p2')], ['s1', room('s1', 'new-project', null)]]),
    startAgentChat: vi.fn(async () => 'c_new'),
    sendChatMessage: vi.fn(),
  } as any);
  useUnreadStore.setState({ serverCounts: new Map([['a2', 3]]), lastSeenCounts: new Map([['a2', 0]]) });
  (window as unknown as { server: unknown }).server = {
    chat: {
      uploadChatImage: vi.fn(async () => 'c_new/img-1.png'),
      uploadChatFile: vi.fn(async (_c: string, _d: string, name: string) => `c_new/file-1-abcd-${name}`),
    },
  };
});
afterEach(() => cleanup());

describe('NewChatPane', () => {
  // The button brings the user to their conversations: the scope's open
  // chats, not a blank page — one click switches to any of them.
  it("lists the selected project's open chats with unread counts, and switches to one on click", () => {
    render(<NewChatPane projectId="p1" agents={agents} />);
    expect(screen.getByText('Chats', { selector: 'p' })).toBeTruthy();
    const list = screen.getByRole('list', { name: 'Chats' });
    expect([...list.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['add-users', 'deploy-staging3']);
    expect(screen.getByTestId('session-unread-a2').textContent).toBe('3');
    // Another project's chats, and the server-wide ones, are not listed.
    expect(screen.queryByText('widget-copy')).toBeNull();
    expect(screen.queryByText('new-project')).toBeNull();
    fireEvent.click(screen.getByTestId('session-a2'));
    expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'a2' } });
  });

  it('says when the scope has no chats yet and what it is about, naming no agent, and still starts one', () => {
    useChannelStore.setState({ channels: new Map() } as any);
    render(<NewChatPane projectId="p1" agents={agents} />);
    expect(screen.queryByRole('list', { name: 'Chats' })).toBeNull();
    expect(screen.getByText('Ask about this project')).toBeTruthy();
    expect(screen.queryByText(/Helper/)).toBeNull();
    expect(screen.getByText('Everyone here can see the chat.')).toBeTruthy();
    expect(composer().placeholder).toBe('Start a new chat about this project…');
  });

  it('has the server-wide copy off a project', () => {
    useChannelStore.setState({ channels: new Map() } as any);
    render(<NewChatPane projectId={null} agents={agents} />);
    expect(screen.getByText('Ask about this server')).toBeTruthy();
  });

  it('says where to add an agent when the server has none, and claims nothing before the list answers', () => {
    useChannelStore.setState({ channels: new Map() } as any);
    const { unmount } = render(<NewChatPane projectId="p1" agents={{ options: [], loaded: true }} />);
    expect(screen.getByText('No agents yet. Add one in Server settings › Agents.')).toBeTruthy();
    unmount();
    render(<NewChatPane projectId="p1" agents={{ options: [], loaded: false }} />);
    expect(screen.getByText('Everyone here can see the chat.')).toBeTruthy();
    expect(screen.queryByText(/No agents yet/)).toBeNull();
    expect(screen.queryByText(/^Ask /)).toBeNull();
  });

  it("is the server's own chat with no project: lists the server-wide chats, starts with no project", async () => {
    render(<NewChatPane projectId={null} agents={agents} />);
    expect(screen.getByText('Chats', { selector: 'p' })).toBeTruthy();
    expect(screen.getByTestId('session-s1').textContent).toBe('new-project');
    expect(screen.queryByText('add-users')).toBeNull();
    fireEvent.change(composer(), { target: { value: 'How do I add users?' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    await waitFor(() => expect(useChannelStore.getState().startAgentChat).toHaveBeenCalledWith(null, 'How do I add users?', null));
    await waitFor(() => {
      expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'c_new' } });
    });
  });

  it('sends what the sender had on screen with the first message', async () => {
    // The dock's header shows this same line; the agent is handed the ids.
    useConnectionStore.setState({ connected: true, serverName: 'Acme', serverId: 'srv_1' } as any);
    window.history.pushState({}, '', '/server/srv_1/project/p2/settings?section=github');
    render(<NewChatPane projectId="p1" agents={agents} />);
    fireEvent.change(composer(), { target: { value: 'Is the repo linked?' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    await waitFor(() => expect(useChannelStore.getState().sendChatMessage).toHaveBeenCalled());
    expect(useChannelStore.getState().sendChatMessage).toHaveBeenCalledWith('c_new', 'Is the repo linked?', {
      view: { kind: 'project_settings', projectId: 'p2', section: 'github' },
      // The github section is named as the Git tool it configures (1c5be5b80).
      label: 'Widget › Settings › Git',
      projectName: 'Widget',
      jobName: null,
      pathname: '/server/srv_1/project/p2/settings',
    });
    window.history.pushState({}, '', '/');
  });

  it('puts the coder sign-in the dock hands it inside the composer box', () => {
    render(<NewChatPane projectId="p1" agents={agents} coderSignIn={<button type="button">Sign in to Claude</button>} />);
    const box = screen.getByTestId('composer-box');
    expect(box.contains(screen.getByRole('button', { name: 'Sign in to Claude' }))).toBe(true);
    // The message box is the same box: the sign-in sits inside the field.
    expect(box.contains(screen.getByRole('textbox', { name: 'Message the assistant' }))).toBe(true);
  });

  it('the first message starts an agent chat from it, shows the room in the dock, and is sent into it', async () => {
    render(<NewChatPane projectId="p1" agents={agents} />);
    fireEvent.change(composer(), { target: { value: 'How do I add users to this project?' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    await waitFor(() => expect(useChannelStore.getState().startAgentChat).toHaveBeenCalledWith('p1', 'How do I add users to this project?', null));
    await waitFor(() => {
      expect(useChatDockStore.getState()).toMatchObject({ open: true, view: { kind: 'channel', channelId: 'c_new' } });
    });
    expect(useChannelStore.getState().sendChatMessage).toHaveBeenCalledWith('c_new', 'How do I add users to this project?', null);
  });

  // Files ride with the first message: the room is created, the files go to
  // it, then the message carries their markers — a document as a download
  // chip, an image inline.
  it('attaches a pasted image and a picked document, uploads them to the new room, and sends the markers', async () => {
    render(<NewChatPane projectId="p1" agents={agents} />);
    // The composer is a multi-line box from the start.
    expect(composer().rows).toBe(3);
    const png = new File(['x'], 'shot.png', { type: 'image/png' });
    fireEvent.paste(composer(), { clipboardData: { files: [png], items: [], types: ['Files'] } });
    const doc = new File(['hello'], 'notes.md', { type: '' });
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(picker, { target: { files: [doc] } });
    await waitFor(() => expect(document.querySelectorAll('[data-testid^="attachment-preview-"]')).toHaveLength(2));
    expect(document.querySelector('[data-kind="file"]')?.textContent).toContain('notes.md');
    fireEvent.change(composer(), { target: { value: 'Look at these' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(useChannelStore.getState().sendChatMessage).toHaveBeenCalled());
    const api = (window as any).server.chat;
    expect(api.uploadChatImage).toHaveBeenCalledWith('c_new', expect.stringMatching(/^data:image\/png;base64,/));
    expect(api.uploadChatFile).toHaveBeenCalledWith('c_new', expect.stringMatching(/^data:/), 'notes.md');
    expect(useChannelStore.getState().sendChatMessage).toHaveBeenCalledWith(
      'c_new',
      'Look at these\n[chat-image:c_new/img-1.png]\n[chat-file:c_new/file-1-abcd-notes.md]',
      null,
    );
    expect(document.querySelectorAll('[data-testid^="attachment-preview-"]')).toHaveLength(0);
  });

  it('keeps the message and the files when an upload fails, and reuses the room on retry', async () => {
    const api = { uploadChatImage: vi.fn(), uploadChatFile: vi.fn(async () => null) };
    (window as unknown as { server: unknown }).server = { chat: api };
    render(<NewChatPane projectId="p1" agents={agents} />);
    const picker = document.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(picker, { target: { files: [new File(['x'], 'a.txt', { type: 'text/plain' })] } });
    await waitFor(() => expect(document.querySelectorAll('[data-testid^="attachment-preview-"]')).toHaveLength(1));
    fireEvent.change(composer(), { target: { value: 'first' } });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/couldn't upload a\.txt/i));
    expect(useChannelStore.getState().sendChatMessage).not.toHaveBeenCalled();
    expect(composer().value).toBe('first');
    expect(useChatDockStore.getState().view).toEqual({ kind: 'new' });
    // Retry: the room made the first time is reused, not created again.
    api.uploadChatFile.mockResolvedValue('c_new/file-2-abcd-a.txt');
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(useChannelStore.getState().sendChatMessage).toHaveBeenCalledWith('c_new', 'first\n[chat-file:c_new/file-2-abcd-a.txt]', null));
    expect(useChannelStore.getState().startAgentChat).toHaveBeenCalledTimes(1);
  });

  // Documents arrive by DROP and by PASTE exactly like images — the payload
  // reader takes every file, and only the acceptance rules judge the type.
  it('takes a dropped document and a pasted document, not only picked ones', async () => {
    render(<NewChatPane projectId="p1" agents={agents} />);
    const pane = screen.getByTestId('new-chat-pane');
    const pdf = new File(['%PDF'], 'spec.pdf', { type: 'application/pdf' });
    fireEvent.dragEnter(pane, { dataTransfer: { types: ['Files'], files: [pdf], items: [] } });
    expect(screen.getByText('Drop files to attach')).toBeTruthy();
    fireEvent.drop(pane, { dataTransfer: { types: ['Files'], files: [pdf], items: [] } });
    const md = new File(['# notes'], 'notes.md', { type: '' });
    // A clipboard often carries files only as items.
    fireEvent.paste(composer(), { clipboardData: { files: [], items: [{ kind: 'file', getAsFile: () => md }], types: ['Files'] } });
    await waitFor(() => expect(document.querySelectorAll('[data-kind="file"]')).toHaveLength(2));
    const names = [...document.querySelectorAll('[data-kind="file"]')].map((el) => el.textContent);
    expect(names[0]).toContain('spec.pdf');
    expect(names[1]).toContain('notes.md');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  // Ctrl+Shift+L on an ALREADY-OPEN sidebar: the pane never unmounts, so the
  // mount-time focus cannot serve the press. Only the dock's changing signal can
  // bring the cursor back.
  it('takes the cursor back when the dock asks again, and never on mount alone', async () => {
    const { rerender } = render(<NewChatPane projectId="p1" agents={agents} focusSignal={4} />);
    await waitFor(() => expect(document.activeElement).toBe(composer()));

    // The cursor moves away — the user went back to the page (a terminal, an
    // editor) while the sidebar stayed open.
    composer().blur();
    expect(document.activeElement).not.toBe(composer());

    // A re-render that is NOT a new request must leave the cursor where it is.
    rerender(<NewChatPane projectId="p1" agents={agents} focusSignal={4} />);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(document.activeElement).not.toBe(composer());

    // The press itself.
    rerender(<NewChatPane projectId="p1" agents={agents} focusSignal={5} />);
    await waitFor(() => expect(document.activeElement).toBe(composer()));
  });

  // Closing the dock unmounts the pane; what was typed (and attached) but not
  // sent is there again when it opens — per server and project, not shared.
  it('keeps the unsent message and files across closing and reopening, per scope', async () => {
    useConnectionStore.setState({ serverId: 'srv_1' } as any);
    const first = render(<NewChatPane projectId="p1" agents={agents} />);
    fireEvent.change(composer(), { target: { value: 'half a thought' } });
    fireEvent.paste(composer(), { clipboardData: { files: [new File(['x'], 'shot.png', { type: 'image/png' })], items: [], types: ['Files'] } });
    await waitFor(() => expect(document.querySelector('[data-testid^="attachment-preview-"] img')?.getAttribute('src')).toMatch(/^data:image\/png/));
    first.unmount();

    const reopened = render(<NewChatPane projectId="p1" agents={agents} />);
    expect(composer().value).toBe('half a thought');
    expect(document.querySelectorAll('[data-testid^="attachment-preview-"]')).toHaveLength(1);
    reopened.unmount();

    // Another project's new chat, and the same project on another server, start empty.
    const other = render(<NewChatPane projectId="p2" agents={agents} />);
    expect(composer().value).toBe('');
    expect(document.querySelectorAll('[data-testid^="attachment-preview-"]')).toHaveLength(0);
    other.unmount();
    useConnectionStore.setState({ serverId: 'srv_2' } as any);
    const elsewhere = render(<NewChatPane projectId="p1" agents={agents} />);
    expect(composer().value).toBe('');
    elsewhere.unmount();
    useConnectionStore.setState({ serverId: 'srv_1' } as any);

    // Sending empties the draft: the next open starts blank.
    render(<NewChatPane projectId="p1" agents={agents} />);
    fireEvent.keyDown(composer(), { key: 'Enter' });
    await waitFor(() => expect(useChannelStore.getState().sendChatMessage).toHaveBeenCalled());
    cleanup();
    render(<NewChatPane projectId="p1" agents={agents} />);
    expect(composer().value).toBe('');
    expect(document.querySelectorAll('[data-testid^="attachment-preview-"]')).toHaveLength(0);
  });

  // A reload: the page's memory is gone, the tab's storage is not.
  it('keeps the unsent message and files through a page reload', async () => {
    useConnectionStore.setState({ serverId: 'srv_1' } as any);
    const first = render(<NewChatPane projectId="p1" agents={agents} />);
    fireEvent.change(composer(), { target: { value: 'before the reload' } });
    fireEvent.paste(composer(), { clipboardData: { files: [new File(['x'], 'shot.png', { type: 'image/png' })], items: [], types: ['Files'] } });
    await waitFor(() => expect(document.querySelector('[data-testid^="attachment-preview-"] img')?.getAttribute('src')).toMatch(/^data:image\/png/));
    first.unmount();
    // The file's write to IndexedDB is async; the reload comes after it lands.
    const { readDraftFiles } = await import('../../../utils/draftFileStore');
    await waitFor(async () => expect(await readDraftFiles('runhq:chatAttachments:srv_1:newChat:p1')).toContain('data:image/png'));

    clearMemoryDrafts();
    render(<NewChatPane projectId="p1" agents={agents} />);
    expect(composer().value).toBe('before the reload');
    await waitFor(() => expect(document.querySelectorAll('[data-testid^="attachment-preview-"] img')).toHaveLength(1));
  });

  // File contents stay out of sessionStorage: its quota is the whole origin's.
  it('never writes attached files to sessionStorage', async () => {
    useConnectionStore.setState({ serverId: 'srv_1' } as any);
    render(<NewChatPane projectId="p1" agents={agents} />);
    fireEvent.paste(composer(), { clipboardData: { files: [new File(['x'], 'shot.png', { type: 'image/png' })], items: [], types: ['Files'] } });
    await waitFor(() => expect(document.querySelector('[data-testid^="attachment-preview-"] img')?.getAttribute('src')).toMatch(/^data:image\/png/));
    expect(Object.keys(window.sessionStorage).some((k) => k.includes('chatAttachments'))).toBe(false);
  });

  // Typed before the connection names the server: kept, and filed under that
  // server once it does.
  it('keeps what was typed before the server was known, under that server once it is', () => {
    const first = render(<NewChatPane projectId="p1" agents={agents} />);
    fireEvent.change(composer(), { target: { value: 'before connecting' } });
    act(() => useConnectionStore.setState({ serverId: 'srv_1' } as any));
    expect(composer().value).toBe('before connecting');
    first.unmount();
    render(<NewChatPane projectId="p1" agents={agents} />);
    expect(composer().value).toBe('before connecting');
  });

  it('says why the chat could not be started and sends nothing', async () => {
    useChannelStore.setState({ startAgentChat: vi.fn(async () => { throw new Error('Permission denied'); }) } as any);
    render(<NewChatPane projectId="p1" agents={agents} />);
    fireEvent.change(composer(), { target: { value: 'hello' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    expect((await screen.findByRole('alert')).textContent).toBe('Permission denied');
    expect(useChannelStore.getState().sendChatMessage).not.toHaveBeenCalled();
    expect(useChatDockStore.getState().view).toEqual({ kind: 'new' });
    // The message is kept for a retry.
    expect(composer().value).toBe('hello');
  });
});

describe('NewChatPane — dictating the first message', () => {
  beforeEach(installFakeSpeechRecognition);
  afterEach(uninstallFakeSpeechRecognition);

  it('writes the spoken words into the composer; sending mid-dictation stops it first, then starts the chat with all of it', async () => {
    render(<NewChatPane projectId="p1" agents={agents} />);
    const mic = screen.getByRole('button', { name: 'Dictate' });
    fireEvent.click(mic);
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'add a users', final: false }]));
    expect(composer().value).toBe('add a users');
    expect(document.activeElement).toBe(composer());
    await act(async () => {
      fireEvent.keyDown(composer(), { key: 'Enter' });
    });
    expect(rec.stop).toHaveBeenCalled();
    expect(rec.abort).not.toHaveBeenCalled();
    expect(useChannelStore.getState().startAgentChat).not.toHaveBeenCalled();
    await act(async () => {
      rec.results([{ text: 'add a users page', final: true }]);
      rec.end();
    });
    await waitFor(() => expect(useChannelStore.getState().sendChatMessage).toHaveBeenCalledWith('c_new', 'add a users page', null));
  });

  // Typing with the mic on keeps it listening (3af4083af): what was typed
  // stays exactly, and what is heard after it follows it.
  it('keeps listening while the user types, keeping what was typed and adding what is said next', () => {
    render(<NewChatPane projectId="p1" agents={agents} />);
    const mic = screen.getByRole('button', { name: 'Dictate' });
    fireEvent.click(mic);
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'hello', final: false }]));
    fireEvent.change(composer(), { target: { value: 'hello there' } });
    expect(rec.abort).not.toHaveBeenCalled();
    expect(rec.stop).not.toHaveBeenCalled();
    expect(mic.getAttribute('aria-pressed')).toBe('true');
    act(() => rec.results([{ text: 'hello', final: true }, { text: 'world', final: false }]));
    expect(composer().value).toBe('hello there world');
  });
});
