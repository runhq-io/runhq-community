// @vitest-environment jsdom
/**
 * Dictating into a room's composer (the chat dock's agent chats, and every
 * other channel): the mic beside send fills the composer the way the job
 * chat's does, and what is sent is what is on screen.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { FakeRecognition, installFakeSpeechRecognition, uninstallFakeSpeechRecognition } from '../test/fakeSpeechRecognition';
import enChannels from '../../../packages/ui/src/i18n/locales/en/channels.json';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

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
  // How the composer joins spoken words to typed ones — real, by path, as above.
  ...(await vi.importActual<Record<string, unknown>>('../../../packages/ui/src/lib/dictation/types')),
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

beforeEach(() => {
  // The composer's text is the room's draft and outlives a mount.
  window.sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  installFakeSpeechRecognition();
  h.send.mockClear();
});
afterEach(() => {
  cleanup();
  uninstallFakeSpeechRecognition();
});

function renderPanel() {
  render(<ChatPanel channelId="c1" channelName="general" />);
  return {
    composer: screen.getByPlaceholderText(/Message/) as HTMLTextAreaElement,
    mic: screen.getByRole('button', { name: 'Dictate' }),
  };
}

describe('ChatPanel — dictating a message', () => {
  it('writes the spoken words after what was typed and revises the interim tail', () => {
    const { composer, mic } = renderPanel();
    fireEvent.change(composer, { target: { value: 'Deploy' } });
    fireEvent.click(mic);
    expect(mic.getAttribute('aria-pressed')).toBe('true');
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'to', final: false }]));
    expect(composer.value).toBe('Deploy to');
    act(() => rec.results([{ text: 'to staging', final: true }]));
    expect(composer.value).toBe('Deploy to staging');
    // Focus goes back to the composer, so Enter still sends.
    expect(document.activeElement).toBe(composer);
  });

  it('keeps listening while the user corrects the dictation, and adds what is said next', () => {
    const { composer, mic } = renderPanel();
    fireEvent.click(mic);
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'invite like this', final: true }]));
    fireEvent.change(composer, { target: { value: 'invite links like this' } });
    expect(rec.abort).not.toHaveBeenCalled();
    expect(mic.getAttribute('aria-pressed')).toBe('true');
    act(() => rec.results([{ text: 'invite like this', final: true }, { text: 'please', final: false }]));
    expect(composer.value).toBe('invite links like this please');
  });

  it('sending mid-dictation stops it first, then sends everything that was said', async () => {
    const { composer, mic } = renderPanel();
    fireEvent.click(mic);
    const rec = FakeRecognition.instances[0];
    act(() => rec.results([{ text: 'what changed', final: false }]));
    await act(async () => {
      fireEvent.keyDown(composer, { key: 'Enter' });
    });
    // Stopped as the mic button stops it — the words in flight still land.
    expect(rec.stop).toHaveBeenCalled();
    expect(rec.abort).not.toHaveBeenCalled();
    expect(h.send).not.toHaveBeenCalled();
    // The press registered: Send spins while the last words land.
    const sendButton = screen.getByRole('button', { name: /send/i });
    expect(sendButton.querySelector('.animate-spin')).toBeTruthy();
    await act(async () => {
      rec.results([{ text: 'what changed today', final: true }]);
      rec.end();
    });
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledWith('c1', 'what changed today', expect.anything());
    expect(composer.value).toBe('');
    expect(sendButton.querySelector('.animate-spin')).toBeNull();
  });

  it('Send is offered while dictating, before any words show', async () => {
    const { mic } = renderPanel();
    const send = screen.getByRole('button', { name: /send/i }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.click(mic);
    expect(send.disabled).toBe(false);
  });

  it('reports a blocked microphone under the composer', () => {
    const { mic } = renderPanel();
    fireEvent.click(mic);
    const rec = FakeRecognition.instances[0];
    act(() => { rec.error('not-allowed'); rec.end(); });
    expect(screen.getByRole('alert').textContent).toContain('Microphone access is blocked');
  });
});
