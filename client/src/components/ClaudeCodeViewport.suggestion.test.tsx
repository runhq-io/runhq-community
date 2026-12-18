// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { ClaudeStreamEvent } from '@runhq/ui';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';
import { NAMED_SEND } from '../test/namedSend';

/**
 * Claude Code's prompt suggestion in the chat composer: the CLI's
 * `prompt_suggestion` (captured from claude 2.1.331, after the turn's
 * `result`) is the empty composer's placeholder, and Tab takes it.
 */

let emit: ((data: { instanceId: string; event: ClaudeStreamEvent }) => void) | null;
let send: ReturnType<typeof vi.fn>;

const FINISHED_TURN: ClaudeStreamEvent[] = [
  { type: 'user', uuid: 'q1', isReplay: true, message: { role: 'user', content: 'add greet()' } },
  { type: 'assistant', message: { id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Added greet().' }] } },
  { type: 'result', subtype: 'success', is_error: false },
];
const SUGGESTION: ClaudeStreamEvent = { type: 'prompt_suggestion', suggestion: 'Add type hints to greet', uuid: 'u1', session_id: 'cs-1' };

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  emit = null;
  send = vi.fn().mockResolvedValue({ success: true });
  (window as unknown as { server: unknown }).server = {
    claudeCode: {
      connect: vi.fn().mockResolvedValue({ success: true, events: FINISHED_TURN, claudeSessionId: 'cs-1', cwd: '/proj', resumed: false }),
      send,
      signalUserInput: vi.fn(),
      answerQuestion: vi.fn().mockResolvedValue({ success: true }),
      interrupt: vi.fn().mockResolvedValue({ success: true }),
      disconnect: vi.fn(),
      onEvent: vi.fn((cb: typeof emit) => {
        emit = cb;
        return () => {};
      }),
    },
  };
});

const live = async (event: ClaudeStreamEvent) => {
  await act(async () => {
    emit?.({ instanceId: 'claude-1', event });
  });
};

async function composer() {
  render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
  const textarea = screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement;
  await waitFor(() => expect(textarea.disabled).toBe(false));
  return textarea;
}

describe('ClaudeCodeViewport — the suggested next prompt', () => {
  it('shows the suggestion as the placeholder and takes it on Tab, to send with Enter', async () => {
    const textarea = await composer();
    expect(textarea.placeholder).toBe('Message Claude Code…');

    await live(SUGGESTION);
    expect(textarea.placeholder).toBe('Add type hints to greet');

    const tab = fireEvent.keyDown(textarea, { key: 'Tab' });
    expect(tab).toBe(false); // focus stays in the composer
    expect(textarea.value).toBe('Add type hints to greet');

    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => expect(send).toHaveBeenCalledWith('claude-1', 'Add type hints to greet', NAMED_SEND));
  });

  it('takes it on a touchscreen with a swipe right across the composer, not with a scroll', async () => {
    const textarea = await composer();
    await live(SUGGESTION);
    const swipe = (from: [number, number], to: [number, number]) => {
      fireEvent.touchStart(textarea, { touches: [{ clientX: from[0], clientY: from[1] }] });
      fireEvent.touchEnd(textarea, { touches: [], changedTouches: [{ clientX: to[0], clientY: to[1] }] });
    };
    swipe([40, 200], [60, 60]); // a scroll up that drifts right
    expect(textarea.value).toBe('');
    swipe([40, 200], [180, 210]);
    expect(textarea.value).toBe('Add type hints to greet');
  });

  it('leaves Tab alone while something is typed', async () => {
    const textarea = await composer();
    await live(SUGGESTION);
    fireEvent.change(textarea, { target: { value: 'run it' } });
    const tab = fireEvent.keyDown(textarea, { key: 'Tab' });
    expect(tab).toBe(true);
    expect(textarea.value).toBe('run it');
  });

  it('puts the suggestion away once the next turn is under way', async () => {
    const textarea = await composer();
    await live(SUGGESTION);
    await live({ type: 'runhq:queued', uuid: 'q2', message: { role: 'user', content: [{ type: 'text', text: 'something else' }] } });
    expect(textarea.placeholder).not.toBe('Add type hints to greet');
    const tab = fireEvent.keyDown(textarea, { key: 'Tab' });
    expect(tab).toBe(true);
    expect(textarea.value).toBe('');
  });
});
