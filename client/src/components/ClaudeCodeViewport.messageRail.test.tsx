// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within } from '@testing-library/react';
import type { ClaudeStreamEvent } from '@runhq/ui';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

/**
 * The Formatted view's jump rail: one tick per message the person sent in the
 * whole conversation — including the part not read in yet — a preview of that
 * message and the start of its reply on hover, a scroll on click.
 */

function installServer(replay: ClaudeStreamEvent[], extra: Record<string, unknown> = {}) {
  (window as unknown as { server: unknown }).server = {
    claudeCode: {
      ...extra,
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

const said = (uuid: string, text: string): ClaudeStreamEvent => ({ type: 'user', uuid, message: { content: [{ type: 'text', text }] } }) as ClaudeStreamEvent;
const answered = (id: string, text: string): ClaudeStreamEvent => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } }) as ClaudeStreamEvent;

const scrollTo = vi.fn();
beforeEach(() => {
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  scrollTo.mockClear();
  Element.prototype.scrollTo = scrollTo as unknown as Element['scrollTo'];
});
afterEach(() => {
  delete (Element.prototype as { scrollTo?: unknown }).scrollTo;
});

describe('ClaudeCodeViewport — jump rail', () => {
  it('has a tick per message the person sent, previews one on hover, and scrolls to it on click', async () => {
    installServer([
      said('u1', 'your analysis missed one thing.\nproject closing demand'),
      answered('m1', "You're right. **I should have projected closing demand** first."),
      said('u2', 'now check the risks'),
      answered('m2', 'Checking.'),
    ]);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);

    const rail = await screen.findByRole('navigation', { name: 'Your messages' });
    const ticks = within(rail).getAllByRole('button');
    expect(ticks.map((t) => t.getAttribute('aria-label'))).toEqual([
      'Jump to your message: your analysis missed one thing.',
      'Jump to your message: now check the risks',
    ]);

    // Every tick is the same size — however long the message — until hovered.
    const width = (tick: HTMLElement) => (tick.firstElementChild as HTMLElement).style.width;
    expect(new Set(ticks.map(width)).size).toBe(1);

    fireEvent.mouseEnter(ticks[0]);
    expect(width(ticks[0])).not.toBe(width(ticks[1]));
    // The preview is the person's own message, then the start of the answer.
    const preview = screen.getByRole('tooltip');
    expect(preview.textContent).toBe("your analysis missed one thing.\nproject closing demandYou're right. **I should have projected closing demand** first.");

    fireEvent.click(ticks[0]);
    expect(scrollTo).toHaveBeenCalledTimes(1);

    fireEvent.mouseLeave(rail);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('shows no rail for a conversation of one message', async () => {
    installServer([said('u1', 'hello'), answered('m1', 'Hi.')]);
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(screen.getByText('Hi.')).toBeTruthy());
    expect(screen.queryByRole('navigation', { name: 'Your messages' })).toBeNull();
  });

  it('lists the messages not read in yet, and reads the conversation down to one before going there', async () => {
    // The replay holds the last two exchanges; the transcript holds two before them.
    const outline = vi.fn().mockResolvedValue({
      success: true,
      entries: [
        { offset: 0, uuid: 'u1', prompt: 'first ask', images: 0, reply: 'first answer' },
        { offset: 500, uuid: 'u2', prompt: 'second ask', images: 0, reply: 'second answer' },
      ],
    });
    const archive = vi.fn()
      .mockResolvedValueOnce({ success: true, events: [said('u2', 'second ask'), answered('m2', 'second answer')], earlier: 500 })
      .mockResolvedValueOnce({ success: true, events: [said('u1', 'first ask'), answered('m1', 'first answer')], earlier: null });
    installServer([
      said('u3', 'third ask'),
      answered('m3', 'third answer'),
      said('u4', 'fourth ask'),
      answered('m4', 'fourth answer'),
      { type: 'runhq:history', trimmed: true } as ClaudeStreamEvent,
    ], { archive, outline });
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);

    const rail = await screen.findByRole('navigation', { name: 'Your messages' });
    await waitFor(() => expect(within(rail).getAllByRole('button')).toHaveLength(4));
    expect(outline).toHaveBeenCalledWith('claude-1', { anchor: 'u3' });
    const ticks = within(rail).getAllByRole('button');
    expect(ticks.map((t) => t.getAttribute('aria-label'))).toEqual([
      'Jump to your message: first ask',
      'Jump to your message: second ask',
      'Jump to your message: third ask',
      'Jump to your message: fourth ask',
    ]);
    fireEvent.mouseEnter(ticks[0]);
    expect(screen.getByRole('tooltip').textContent).toBe('first askfirst answer');

    // Not drawn: read down to it (two pages), then go there.
    scrollTo.mockClear();
    fireEvent.click(ticks[0]);
    await waitFor(() => expect(screen.getByText('first ask')).toBeTruthy());
    await waitFor(() => expect(scrollTo).toHaveBeenCalledTimes(1));
    expect(archive).toHaveBeenCalledTimes(2);
    expect(archive).toHaveBeenNthCalledWith(2, 'claude-1', { before: 500 });
    // The rail kept its ticks: each is the drawn message now.
    expect(within(rail).getAllByRole('button')).toHaveLength(4);
  });
});
