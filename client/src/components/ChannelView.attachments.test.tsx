// @vitest-environment jsdom
/**
 * The chat composer's attachment handling.
 *
 * Before this, the composer held exactly ONE image: paste `break`ed after the
 * first clipboard image, the file picker read `files[0]`, there was no drop
 * target at all, and every limit was the server's alone — an oversized or
 * unsupported file was uploaded, 400'd, and reported as a `console.error` the
 * user never saw.
 *
 * The test that matters most is the last one: a failed upload used to be
 * swallowed, and the message went out WITHOUT its images. Losing what someone
 * typed plus their attachments to a transient network blip is the worst failure
 * this surface can have, so it is pinned explicitly.
 *
 * Translations are the real `en/channels.json`, not `t: (k) => k`: asserting on
 * user-visible English is what proves the keys are actually wired up.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import enChannels from '../../../packages/ui/src/i18n/locales/en/channels.json';
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from './chat/pendingAttachments';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

const h = vi.hoisted(() => {
  const upload = vi.fn();
  const send = vi.fn();
  // Hoisted with the mocks: vi.mock factories run before the module body, so a
  // plain top-level const would still be in its temporal dead zone.
  const selectorHook = <S,>(state: S) =>
    Object.assign((sel: (s: S) => unknown) => sel(state), { getState: () => state });
  return { upload, send, selectorHook };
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
  useAgentEntityStore: h.selectorHook({ entities: new Map() }),
  useAppStore: h.selectorHook({ setMobileDrawerOpen: vi.fn(), setCurrentPage: vi.fn() }),
  useAuthStore: h.selectorHook({ user: { id: 'user_me' } }),
  useConnectionStore: h.selectorHook({ serverUrl: 'http://ws.test', wsUserId: 'user_me', serverId: 'ws1' }),
  usePresenceStore: h.selectorHook({ users: [] }),
  useIsAdmin: () => false,
  useChatMessages: () => [],
  useHasMoreHistory: () => false,
  useIsLoadingHistory: () => false,
  useTypingAgents: () => new Set<string>(),
}));

// Peripheral to the composer; each drags in its own large module graph.
vi.mock('./ModalityServer', () => ({ ModalityServer: () => null }));
vi.mock('./PreviewPanel', () => ({ PreviewPanel: () => null }));
vi.mock('./OpenClawPanel', () => ({ OpenClawPanel: () => null }));
vi.mock('./AgentSprite', () => ({ AgentSprite: () => null }));
vi.mock('./UserContextMenu', () => ({
  UserContextMenu: () => null,
  useCanShowContextMenu: () => () => false,
}));

import { ChatPanel } from './ChannelView';

const file = (name: string, type: string, size: number): File =>
  Object.defineProperty(new File(['x'], name, { type }), 'size', { value: size });

const pngFile = (name: string) => file(name, 'image/png', 1024);

const imageItem = (name: string) => {
  const f = pngFile(name);
  return { kind: 'file', type: 'image/png', getAsFile: () => f };
};

const renderChannel = () => render(<ChatPanel channelId="c1" channelName="general" />);

const dropzone = () => screen.getByTestId('chat-dropzone');
const textarea = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const sendButton = () => screen.getByRole('button', { name: /send/i });
const previews = () => screen.queryAllByTestId(/^attachment-preview/);

const paste = (items: ReturnType<typeof imageItem>[]) =>
  fireEvent.paste(textarea(), { clipboardData: { items, files: [] } });

const drop = (files: File[]) =>
  fireEvent.drop(dropzone(), { dataTransfer: { files, items: [] } });

const type = (value: string) => fireEvent.change(textarea(), { target: { value } });

/**
 * Waits for n attachments that have finished READING, not merely n reserved
 * slots: the preview renders a spinner until FileReader resolves, and Send is
 * deliberately disabled while anything is still loading.
 */
const waitForPreviews = (n: number) =>
  waitFor(() => {
    expect(previews()).toHaveLength(n);
    expect(document.querySelectorAll('[data-testid^="attachment-preview"] img')).toHaveLength(n);
  });

beforeEach(() => {
  // Drafts outlive a mount (that is the point), so each test starts with none.
  window.sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  // jsdom has no layout, so the composer's focus scroll would throw.
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  h.upload.mockReset().mockResolvedValue('ch/img.png');
  h.send.mockReset();
  (window as unknown as { server: unknown }).server = { chat: { uploadChatImage: h.upload } };
});

afterEach(() => cleanup());

describe('attaching images', () => {
  it('attaches several pasted images at once', async () => {
    renderChannel();
    paste([imageItem('a.png'), imageItem('b.png')]);
    await waitForPreviews(2);
  });

  it('attaches images dropped onto the channel, not just onto the composer', async () => {
    renderChannel();
    drop([pngFile('a.png'), pngFile('b.png')]);
    await waitForPreviews(2);
  });

  it('accepts every file the picker returns, not just the first', async () => {
    const { container } = renderChannel();
    const input = container.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.getAttribute('multiple')).not.toBeNull();
    fireEvent.change(input, { target: { files: [pngFile('a.png'), pngFile('b.png'), pngFile('c.png')] } });
    await waitForPreviews(3);
  });

  it('adds to what is already attached rather than replacing it', async () => {
    renderChannel();
    paste([imageItem('a.png')]);
    await waitForPreviews(1);
    drop([pngFile('b.png')]);
    await waitForPreviews(2);
  });

  it('removes a single attachment without clearing the rest', async () => {
    renderChannel();
    paste([imageItem('a.png'), imageItem('b.png')]);
    await waitForPreviews(2);
    fireEvent.click(screen.getAllByRole('button', { name: /remove/i })[0]);
    expect(previews()).toHaveLength(1);
  });
});

describe('the drop affordance', () => {
  it('shows a drop affordance while dragging files over', () => {
    renderChannel();
    fireEvent.dragOver(dropzone(), { dataTransfer: { types: ['Files'] } });
    expect(screen.getByText(/drop files to attach/i)).toBeTruthy();
  });

  it('stays visible while the cursor crosses child elements', () => {
    // A naive dragLeave handler flickers the overlay off the moment the cursor
    // moves from the message list onto the composer. The depth counter is why
    // this passes.
    renderChannel();
    fireEvent.dragEnter(dropzone(), { dataTransfer: { types: ['Files'] } });
    fireEvent.dragEnter(textarea(), { dataTransfer: { types: ['Files'] } });
    fireEvent.dragLeave(dropzone(), { dataTransfer: { types: ['Files'] } });
    expect(screen.queryByText(/drop files to attach/i)).toBeTruthy();
  });

  it('goes away once the drag has really left', () => {
    renderChannel();
    fireEvent.dragEnter(dropzone(), { dataTransfer: { types: ['Files'] } });
    fireEvent.dragLeave(dropzone(), { dataTransfer: { types: ['Files'] } });
    expect(screen.queryByText(/drop files to attach/i)).toBeNull();
  });

  it('goes away on drop', async () => {
    renderChannel();
    fireEvent.dragEnter(dropzone(), { dataTransfer: { types: ['Files'] } });
    drop([pngFile('a.png')]);
    await waitForPreviews(1);
    expect(screen.queryByText(/drop files to attach/i)).toBeNull();
  });

  it('ignores a drag that carries no files, such as selected text', () => {
    renderChannel();
    fireEvent.dragOver(dropzone(), { dataTransfer: { types: ['text/plain'] } });
    expect(screen.queryByText(/drop files to attach/i)).toBeNull();
  });
});

describe('rejections the user can actually see', () => {
  it('tells the user WHY a file was rejected instead of failing silently', async () => {
    renderChannel();
    drop([file('page.html', 'text/html', 10)]);
    await waitFor(() => expect(screen.getByText(/page\.html/)).toBeTruthy());
    expect(screen.getByText(/supported file/i)).toBeTruthy();
    expect(previews()).toHaveLength(0);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('rejects an oversized image before any upload happens', async () => {
    renderChannel();
    drop([file('huge.png', 'image/png', MAX_ATTACHMENT_BYTES + 1)]);
    await waitFor(() => expect(screen.getByText(/huge\.png is larger than the 10 MB limit/i)).toBeTruthy());
    expect(previews()).toHaveLength(0);
    expect(h.upload).not.toHaveBeenCalled();
  });

  it('keeps the good files from a mixed drop and reports only the bad one', async () => {
    renderChannel();
    drop([pngFile('good.png'), file('bad.exe', 'application/octet-stream', 10)]);
    await waitForPreviews(1);
    expect(screen.getByText(/bad\.exe/)).toBeTruthy();
  });

  it('caps a message at MAX_ATTACHMENTS and says so', async () => {
    renderChannel();
    drop(Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => pngFile(`f${i}.png`)));
    await waitForPreviews(MAX_ATTACHMENTS);
    expect(screen.getByText(new RegExp(`at most ${MAX_ATTACHMENTS} files`, 'i'))).toBeTruthy();
  });

  it('lets the user dismiss the notice', async () => {
    renderChannel();
    drop([file('page.html', 'text/html', 10)]);
    await waitFor(() => expect(screen.getByText(/page\.html/)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
    expect(screen.queryByText(/page\.html/)).toBeNull();
  });
});

describe('sending', () => {
  it('uploads every attachment and emits one marker each', async () => {
    h.upload.mockReset()
      .mockResolvedValueOnce('r1')
      .mockResolvedValueOnce('r2');
    renderChannel();
    paste([imageItem('a.png'), imageItem('b.png')]);
    await waitForPreviews(2);
    fireEvent.click(sendButton());
    await waitFor(() => expect(h.send).toHaveBeenCalled());
    expect(h.send.mock.calls[0][1]).toContain('[chat-image:r1]');
    expect(h.send.mock.calls[0][1]).toContain('[chat-image:r2]');
  });

  it('keeps the typed text alongside the markers', async () => {
    h.upload.mockReset().mockResolvedValue('r1');
    renderChannel();
    type('look at this');
    paste([imageItem('a.png')]);
    await waitForPreviews(1);
    fireEvent.click(sendButton());
    await waitFor(() => expect(h.send).toHaveBeenCalled());
    expect(h.send.mock.calls[0][1]).toBe('look at this\n[chat-image:r1]');
  });

  it('clears the composer on a successful send', async () => {
    renderChannel();
    type('bye');
    paste([imageItem('a.png')]);
    await waitForPreviews(1);
    fireEvent.click(sendButton());
    await waitFor(() => expect(h.send).toHaveBeenCalled());
    await waitFor(() => expect(previews()).toHaveLength(0));
    expect(textarea().value).toBe('');
  });

  it('does not clear the composer when an upload fails', async () => {
    // Losing a typed message plus the attachments to a transient upload error is
    // the worst possible failure here.
    h.upload.mockReset().mockRejectedValue(new Error('network'));
    renderChannel();
    type('important message');
    paste([imageItem('a.png')]);
    await waitForPreviews(1);
    fireEvent.click(sendButton());
    await waitFor(() => expect(screen.getByText(/couldn't upload/i)).toBeTruthy());
    expect(h.send).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('important message')).toBeTruthy();
    expect(previews()).toHaveLength(1);
  });

  it('treats a null upload result as a failure — serverApi returns null, it does not throw', async () => {
    // `uploadChatImage` catches its own errors and returns null (and returns
    // null on a 400 too), so a rejected promise is NOT the production failure
    // path. This one is.
    h.upload.mockReset().mockResolvedValue(null);
    renderChannel();
    type('important message');
    paste([imageItem('a.png')]);
    await waitForPreviews(1);
    fireEvent.click(sendButton());
    await waitFor(() => expect(screen.getByText(/couldn't upload/i)).toBeTruthy());
    expect(h.send).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue('important message')).toBeTruthy();
    expect(previews()).toHaveLength(1);
  });

  it('does not send a half-uploaded message when the second image fails', async () => {
    h.upload.mockReset()
      .mockResolvedValueOnce('r1')
      .mockResolvedValueOnce(null);
    renderChannel();
    paste([imageItem('a.png'), imageItem('b.png')]);
    await waitForPreviews(2);
    fireEvent.click(sendButton());
    await waitFor(() => expect(screen.getByText(/couldn't upload/i)).toBeTruthy());
    expect(h.send).not.toHaveBeenCalled();
    expect(previews()).toHaveLength(2);
  });

  it('can send an image with no text at all', async () => {
    h.upload.mockReset().mockResolvedValue('r9');
    renderChannel();
    paste([imageItem('a.png')]);
    await waitForPreviews(1);
    fireEvent.click(sendButton());
    await waitFor(() => expect(h.send).toHaveBeenCalledWith('c1', '[chat-image:r9]', { view: null, label: null, projectName: null, jobName: null, pathname: '/' }));
  });

  it('will not send an empty message', () => {
    renderChannel();
    expect(sendButton().hasAttribute('disabled')).toBe(true);
  });
});

// Closing the chat dock (or leaving the channel) unmounts the panel; what was
// typed and attached but not sent is there again when the room is reopened.
describe('the unsent draft', () => {
  it('comes back after the panel is closed and reopened, for that room only', async () => {
    const first = renderChannel();
    type('half a thought');
    paste([imageItem('a.png')]);
    await waitForPreviews(1);
    first.unmount();

    const reopened = renderChannel();
    expect(textarea().value).toBe('half a thought');
    await waitForPreviews(1);
    reopened.unmount();

    render(<ChatPanel channelId="c2" channelName="random" />);
    expect(textarea().value).toBe('');
    expect(previews()).toHaveLength(0);
  });

  it('is gone once sent', async () => {
    const first = renderChannel();
    type('ship it');
    fireEvent.click(sendButton());
    await waitFor(() => expect(h.send).toHaveBeenCalled());
    first.unmount();
    renderChannel();
    expect(textarea().value).toBe('');
  });
});

describe('ChatPanel agent picker slot', () => {
  it('renders the picker the chat dock hands it inside the composer box', () => {
    render(<ChatPanel channelId="c1" channelName="general" coderSignIn={<button type="button">Helper</button>} />);
    const box = screen.getByTestId('composer-box');
    expect(box.contains(screen.getByRole('button', { name: 'Helper' }))).toBe(true);
  });

  it('has no such row when no picker is handed to it (every other channel view)', () => {
    render(<ChatPanel channelId="c1" channelName="general" />);
    expect(screen.queryByRole('button', { name: 'Helper' })).toBeNull();
  });
});
