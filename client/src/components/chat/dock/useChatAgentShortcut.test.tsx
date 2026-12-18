// @vitest-environment jsdom
/**
 * Ctrl+Shift+L — the chat agent shortcut, end to end from a real keydown.
 *
 * The behaviour under test is the one the shortcut exists for: ONE press from
 * anywhere in the app leaves the user typing to the agent. That makes it an
 * engage key rather than a toggle, and the difference is load-bearing — a
 * toggle would close the sidebar on the press that meant "let me type".
 */
import React, { useRef } from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import { useChatDockStore } from '@runhq/ui';
import { useChatAgentShortcut } from './useChatAgentShortcut';

/**
 * The shell in miniature: a page that can hold the cursor (a terminal, an
 * editor) and, beside it, the host the chat sidebar renders into — the same
 * `display: contents` wrapper Layout gives the hook.
 */
function Shell() {
  const hostRef = useRef<HTMLDivElement>(null);
  useChatAgentShortcut(hostRef);
  const open = useChatDockStore((s) => s.open);
  return (
    <div>
      <textarea data-testid="page-input" aria-label="page" />
      <div ref={hostRef} className="contents">
        {open && <textarea data-testid="dock-composer" aria-label="composer" />}
      </div>
    </div>
  );
}

const press = (key = 'L', over: Partial<KeyboardEventInit> = {}) =>
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent('keydown', { key, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, ...over }),
    );
  });

/** Let the hook's `requestAnimationFrame` focus restore run. */
const nextFrame = () => act(() => new Promise<void>((r) => requestAnimationFrame(() => r())));

beforeEach(() => {
  useChatDockStore.getState().clearAll();
});
afterEach(() => cleanup());

describe('useChatAgentShortcut', () => {
  it('shows the sidebar and asks for the cursor on the first press', () => {
    render(<Shell />);
    expect(useChatDockStore.getState().open).toBe(false);
    const before = useChatDockStore.getState().focusSeq;

    press();

    expect(useChatDockStore.getState().open).toBe(true);
    expect(useChatDockStore.getState().focusSeq).toBe(before + 1);
    expect(screen.getByTestId('dock-composer')).toBeTruthy();
  });

  it('asks again — it does NOT close — when the sidebar is open but the cursor is on the page', () => {
    render(<Shell />);
    press();
    (screen.getByTestId('page-input') as HTMLTextAreaElement).focus();
    const before = useChatDockStore.getState().focusSeq;

    press();

    // The press that means "let me type to the agent". A toggle would have
    // closed the sidebar here and thrown the user out of the chat.
    expect(useChatDockStore.getState().open).toBe(true);
    expect(useChatDockStore.getState().focusSeq).toBe(before + 1);
  });

  it('closes and hands the cursor back when pressed from inside the sidebar', async () => {
    render(<Shell />);
    const page = screen.getByTestId('page-input') as HTMLTextAreaElement;
    page.focus();

    press(); // into the chat
    (screen.getByTestId('dock-composer') as HTMLTextAreaElement).focus();

    press(); // and back out again

    expect(useChatDockStore.getState().open).toBe(false);
    await nextFrame();
    // Back where the user was, not stranded on the body.
    expect(document.activeElement).toBe(page);
  });

  it('leaves the cursor alone when there was nowhere to return it to', async () => {
    render(<Shell />);
    press(); // pressed with focus on the body
    (screen.getByTestId('dock-composer') as HTMLTextAreaElement).focus();
    press();

    await nextFrame();
    expect(useChatDockStore.getState().open).toBe(false);
    expect(document.activeElement).toBe(document.body);
  });

  it('does not focus an element that has left the page while the chat was open', async () => {
    const { rerender } = render(<Shell />);
    (screen.getByTestId('page-input') as HTMLTextAreaElement).focus();
    press();
    (screen.getByTestId('dock-composer') as HTMLTextAreaElement).focus();

    // The page behind the chat changed while the user was typing.
    rerender(<div />);
    press();

    // No throw, and nothing is focused blindly.
    await nextFrame();
    expect(document.activeElement).toBe(document.body);
  });

  it('claims the key so the browser and the page beneath never also act on it', () => {
    render(<Shell />);
    const event = new KeyboardEvent('keydown', { key: 'L', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
    act(() => { document.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
  });

  it('leaves every other chord alone', () => {
    render(<Shell />);
    const untouched: KeyboardEventInit[] = [
      { key: 'l', ctrlKey: false },
      { key: 'l', shiftKey: false },
      { key: 'l', altKey: true },
      { key: 'l', metaKey: true },
      { key: 'k' },
    ];
    for (const over of untouched) {
      const event = new KeyboardEvent('keydown', { ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true, ...over });
      act(() => { document.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(useChatDockStore.getState().open).toBe(false);
  });

  it('stops listening once the shell is gone', () => {
    const { unmount } = render(<Shell />);
    unmount();
    press();
    expect(useChatDockStore.getState().open).toBe(false);
  });
});
