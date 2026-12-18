// @vitest-environment jsdom
/**
 * A reply shows its work in the room.
 *
 *  - While an agent's turn runs, its `assistant:trace` events for THIS
 *    channel draw a pending group authored by the agent — sprite, name,
 *    the trace so far, a working row — under the last message. Events for
 *    another room are ignored; a repeated `seq` is applied once. The group
 *    goes on `assistant:trace_end`, or when the reply carrying its turnId
 *    arrives, whichever this socket sees first.
 *  - A persisted reply (`metadata.assistant.turnId`) renders its trace
 *    above its text, fetched once through `assistant.getTrace`; a turn that
 *    left no trace shows just the text — no error, no second fetch.
 */
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, cleanup, act } from '@testing-library/react';
import enChannels from '../../../packages/ui/src/i18n/locales/en/channels.json';
import { __resetTurnTracesForTest } from '@runhq/ui';

const h = vi.hoisted(() => {
  const state = { messages: [] as unknown[] };
  // The message list as a store: `setMessages` re-renders a mounted panel
  // the way a message landing in the channel store would.
  const listeners = new Set<() => void>();
  const subscribe = (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); };
  const setMessages = (messages: unknown[]) => { state.messages = messages; listeners.forEach((fn) => fn()); };
  const selectorHook = <S,>(s: S) => Object.assign((sel: (x: S) => unknown) => sel(s), { getState: () => s });
  return { state, subscribe, setMessages, selectorHook };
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

vi.mock('@runhq/ui', async () => {
  const { useSyncExternalStore } = await vi.importActual<typeof import('react')>('react');
  return {
  useChatMessages: () => useSyncExternalStore(h.subscribe, () => h.state.messages),
  ...(await vi.importActual<Record<string, unknown>>('../../../packages/ui/src/claudeCode/reducer')),
  ...(await vi.importActual<Record<string, unknown>>('../../../packages/ui/src/claudeCode/present')),
  ...(await vi.importActual<Record<string, unknown>>('../../../packages/ui/src/claudeCode/agentTurnTrace')),
  ...(await vi.importActual<Record<string, unknown>>('../../../packages/ui/src/stores/turnTraceStore')),
  useChannelStore: h.selectorHook({
    selectedChannelId: null,
    loadChatHistory: vi.fn(),
    sendChatMessage: vi.fn(),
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
  useHasMoreHistory: () => false,
  useIsLoadingHistory: () => false,
  useTypingAgents: () => new Map<string, string>(),
  };
});

vi.mock('./ModalityServer', () => ({ ModalityServer: () => null }));
vi.mock('./PreviewPanel', () => ({ PreviewPanel: () => null }));
vi.mock('./OpenClawPanel', () => ({ OpenClawPanel: () => null }));
vi.mock('./AgentSprite', () => ({
  AgentSprite: ({ character }: { character?: string | null }) => <span data-testid="agent-sprite" data-character={character ?? ''} />,
}));
vi.mock('./UserContextMenu', () => ({ UserContextMenu: () => null, useCanShowContextMenu: () => () => false }));

import { ChatPanel } from './ChannelView';

const message = (id: string, userId: string, content: string, extra: Record<string, unknown> = {}) => ({
  id, channelId: 'c1', userId, userName: userId, content, createdAt: new Date().toISOString(), ...extra,
});

const reply = (id: string, turnId: string, content: string) =>
  message(id, 'ag_helper', content, { agentChannelId: 'ag_helper', metadata: { assistant: { turnId, agentId: 'ag_helper', actions: [] } } });

type TraceFrame = { channelId: string; turnId: string; agentId: string; seq: number; event: Record<string, unknown> };
let traceListeners: Array<(data: TraceFrame) => void>;
let endListeners: Array<(data: { channelId: string; turnId: string }) => void>;
let getTrace: ReturnType<typeof vi.fn>;

const emitTrace = async (frame: TraceFrame) => { await act(async () => { traceListeners.forEach((fn) => fn(frame)); }); };
const emitEnd = async (data: { channelId: string; turnId: string }) => { await act(async () => { endListeners.forEach((fn) => fn(data)); }); };

/** The turn as claude --output-format stream-json emits it. */
const turnEvents = (turnId: string, channelId = 'c1'): TraceFrame[] => [
  { channelId, turnId, agentId: 'ag_helper', seq: 1, event: { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'thinking', thinking: 'Check billing readiness.' }] } } },
  { channelId, turnId, agentId: 'ag_helper', seq: 2, event: { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/billing.ts' } }] } } },
  { channelId, turnId, agentId: 'ag_helper', seq: 3, event: { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'ok' }] } } },
];

beforeEach(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  __resetTurnTracesForTest();
  h.state.messages = [];
  traceListeners = [];
  endListeners = [];
  getTrace = vi.fn().mockRejectedValue(new Error('No trace for this turn'));
  (window as unknown as { server: unknown }).server = {
    chat: { uploadChatImage: vi.fn(), fetchUpload: vi.fn() },
    cloud: { getServerMembers: vi.fn(async () => ({ success: true, members: [] })) },
    assistant: {
      getTrace,
      onTrace: vi.fn((fn: (data: TraceFrame) => void) => { traceListeners.push(fn); return () => { traceListeners = traceListeners.filter((f) => f !== fn); }; }),
      onTraceEnd: vi.fn((fn: (data: { channelId: string; turnId: string }) => void) => { endListeners.push(fn); return () => { endListeners = endListeners.filter((f) => f !== fn); }; }),
    },
  };
});
afterEach(() => cleanup());

const renderPanel = async () => {
  const r = render(<ChatPanel channelId="c1" channelName="general" />);
  await waitFor(() => expect((window as any).server.cloud.getServerMembers).toHaveBeenCalled());
  await new Promise((res) => setTimeout(res, 0));
  return r;
};

describe('the turn in flight', () => {
  it('draws the live trace as a group authored by the agent, and removes it on trace_end', async () => {
    h.state.messages = [message('m1', 'u_me', 'why is billing red?')];
    await renderPanel();
    expect(screen.queryByTestId('pending-turn-group')).toBeNull();

    for (const frame of turnEvents('t1')) await emitTrace(frame);

    const group = screen.getByTestId('pending-turn-group');
    expect(group.getAttribute('data-turn-id')).toBe('t1');
    expect(group.querySelector('[data-testid="agent-sprite"]')?.getAttribute('data-character')).toBe('witch');
    expect(group.textContent).toContain('Helper');
    expect(group.textContent).toContain('Check billing readiness.');
    expect(group.textContent).toContain('src/billing.ts');
    expect(screen.getByTestId('agent-turn-trace-working')).toBeTruthy();
    // The turn the viewer watched is never fetched.
    expect(getTrace).not.toHaveBeenCalled();

    await emitEnd({ channelId: 'c1', turnId: 't1' });
    expect(screen.queryByTestId('pending-turn-group')).toBeNull();
  });

  it('ignores another room\'s events and a repeated seq', async () => {
    await renderPanel();
    await emitTrace({ ...turnEvents('t9', 'c2')[0] });
    expect(screen.queryByTestId('pending-turn-group')).toBeNull();

    const [first] = turnEvents('t1');
    await emitTrace(first);
    await emitTrace(first);
    expect(screen.getAllByTestId('claude-thinking')).toHaveLength(1);
  });

  it('is replaced by the reply that carries its turnId — which then shows the same trace above its text', async () => {
    await renderPanel();
    for (const frame of turnEvents('t1')) await emitTrace(frame);
    expect(screen.getByTestId('pending-turn-group')).toBeTruthy();

    await act(async () => { h.setMessages([reply('m2', 't1', 'Stripe is not connected.')]); });
    expect(screen.queryByTestId('pending-turn-group')).toBeNull();
    const msg = screen.getByTestId('assistant-chat-message');
    expect(msg.textContent).toContain('Check billing readiness.');
    expect(msg.textContent).toContain('Stripe is not connected.');
    expect(screen.queryByTestId('agent-turn-trace-working')).toBeNull();
    expect(getTrace).not.toHaveBeenCalled();
  });
});

describe('a persisted reply', () => {
  it('fetches its trace once and renders it above the text', async () => {
    getTrace.mockResolvedValue({
      turnId: 't5', agentId: 'ag_helper', channelId: 'c1',
      events: turnEvents('t5').map((f) => f.event),
    });
    h.state.messages = [reply('m1', 't5', 'Stripe is not connected.')];
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('assistant-chat-message').textContent).toContain('Check billing readiness.'));
    expect(getTrace).toHaveBeenCalledTimes(1);
    expect(getTrace).toHaveBeenCalledWith('t5');
    const msg = screen.getByTestId('assistant-chat-message');
    // Trace first, then the words.
    expect(msg.textContent!.indexOf('Check billing readiness.')).toBeLessThan(msg.textContent!.indexOf('Stripe is not connected.'));
    expect(screen.queryByTestId('agent-turn-trace-working')).toBeNull();
  });

  it('draws the answer once: the text the turn closed with IS the reply, so the trace stops before it', async () => {
    // As the claude engine records a turn: the reply is its closing text
    // block, and text written between tool calls is work, not the answer.
    getTrace.mockResolvedValue({
      turnId: 't7', agentId: 'ag_helper', channelId: 'c1',
      events: [
        ...turnEvents('t7').map((f) => f.event),
        { type: 'assistant', message: { id: 'msg_2', content: [{ type: 'text', text: 'Reading the keys next.' }] } },
        { type: 'assistant', message: { id: 'msg_2', content: [{ type: 'tool_use', id: 'tu_2', name: 'Grep', input: { pattern: 'STRIPE_KEY' } }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu_2', content: 'none' }] } },
        { type: 'assistant', message: { id: 'msg_3', content: [{ type: 'thinking', thinking: 'No key anywhere.' }] } },
        { type: 'assistant', message: { id: 'msg_3', content: [{ type: 'text', text: 'Stripe is not connected.' }] } },
        { type: 'result', subtype: 'success', result: 'Stripe is not connected.' },
      ],
    });
    h.state.messages = [reply('m1', 't7', 'Stripe is not connected.')];
    await renderPanel();
    await waitFor(() => expect(screen.getByTestId('agent-turn-trace').textContent).toContain('No key anywhere.'));
    const msg = screen.getByTestId('assistant-chat-message');
    expect(msg.textContent!.split('Stripe is not connected.')).toHaveLength(2);
    // The work in between stays in the trace.
    expect(screen.getByTestId('agent-turn-trace').textContent).toContain('Reading the keys next.');
    expect(screen.getByTestId('agent-turn-trace').textContent).not.toContain('Stripe is not connected.');
  });

  it('shows just its text when the turn left no trace — no error, and no second fetch on remount', async () => {
    h.state.messages = [reply('m1', 't6', 'Hello.')];
    await renderPanel();
    await waitFor(() => expect(getTrace).toHaveBeenCalledWith('t6'));
    await new Promise((res) => setTimeout(res, 0));
    expect(screen.getByText('Hello.')).toBeTruthy();
    expect(screen.queryByTestId('agent-turn-trace')).toBeNull();

    cleanup();
    await renderPanel();
    await new Promise((res) => setTimeout(res, 0));
    expect(getTrace).toHaveBeenCalledTimes(1);
  });
});
