// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import { formatMessageTime, type ClaudeStreamEvent } from '@runhq/ui';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

/**
 * Under every message, on hover: when it was said, and Copy — a person's
 * message and Claude's reply alike.
 */

function installServer(replay: ClaudeStreamEvent[]) {
  (window as unknown as { server: unknown }).server = {
    claudeCode: {
      connect: vi.fn().mockResolvedValue({ success: true, events: replay, claudeSessionId: 'cs-1', cwd: '/proj', resumed: false }),
      send: vi.fn().mockResolvedValue({ success: true }),
      signalUserInput: vi.fn(),
      answerQuestion: vi.fn().mockResolvedValue({ success: true }),
      interrupt: vi.fn().mockResolvedValue({ success: true }),
      disconnect: vi.fn(),
      onEvent: vi.fn(() => () => {}),
    },
  };
}

const SENT = '2026-12-14T09:05:00.000Z';
const ANSWERED = Date.parse('2026-12-14T09:06:00.000Z');

beforeEach(() => {
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  Element.prototype.scrollTo = vi.fn() as unknown as Element['scrollTo'];
});

describe('ClaudeCodeViewport — message time and Copy', () => {
  it('shows each message\'s time, and Copy puts its words on the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    installServer([
      // A past read from the transcript: its own time, not when it was replayed.
      { type: 'user', uuid: 'u1', timestamp: SENT, runhqAt: ANSWERED + 3_600_000, message: { content: [{ type: 'text', text: 'did you push?' }] } },
      { type: 'assistant', runhqAt: ANSWERED, message: { id: 'm1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Yes. **Everything** is pushed.' }] } },
    ] as ClaudeStreamEvent[]);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getAllByTestId('claude-message-footer')).toHaveLength(2));

    const [person, reply] = screen.getAllByTestId('claude-message-footer');
    expect(person.querySelector('time')?.textContent).toBe(formatMessageTime(Date.parse(SENT)));
    expect(reply.querySelector('time')?.textContent).toBe(formatMessageTime(ANSWERED));
    // Find does not count it as part of the message.
    expect(reply.hasAttribute('data-find-skip')).toBe(true);

    fireEvent.click(within(reply).getByRole('button', { name: 'Copy message' }));
    await waitFor(() => expect(within(reply).getByRole('button', { name: 'Copied' })).toBeTruthy());
    expect(writeText).toHaveBeenCalledWith('Yes. **Everything** is pushed.');

    fireEvent.click(within(person).getByRole('button', { name: 'Copy message' }));
    await waitFor(() => expect(writeText).toHaveBeenLastCalledWith('did you push?'));
  });
});
