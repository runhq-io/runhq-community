// @vitest-environment jsdom
/**
 * The composer's height, when the pane has less of it than the composer wants.
 *
 * The chat view is a column the height of its pane: the transcript scrolls in
 * `flex-1 min-h-0` above, the composer sits below. On a phone the soft keyboard
 * takes most of that height away — the shell subtracts it as
 * `--keyboard-inset`, so the pane really does become ~200px tall — and the
 * composer wants more than that once a message passes two lines: its textarea
 * grows to a `max-h-48` ceiling that knows nothing about the room the pane has.
 *
 * The transcript is flex-basis 0, so it absorbs every spare pixel and has none
 * to give back. With a `shrink-0` composer, the arithmetic had nowhere to go
 * and the composer simply overflowed the pane's bottom edge — clipped by the
 * page, which does not scroll. What fell off the bottom was the control row:
 * Attach, the model chips and Send all went under the keyboard, mid-message,
 * with no way to reach them. (Measured in a browser at a 200px pane: Send's box
 * sat 64px below the pane.)
 *
 * The rule: the composer SHRINKS, and what it spends is the textarea's height —
 * the one part that can afford it, because a textarea scrolls. Everything that
 * must stay whole says so with `shrink-0`, the control row above all.
 *
 * jsdom does no layout, so this pins the mechanism that layout rests on: an
 * unbroken chain from the pane down to the textarea along which a squeeze can
 * travel, ending at a control row that refuses it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';

function installServer() {
  (window as unknown as { server: unknown }).server = {
    claudeCode: {
      connect: vi.fn().mockResolvedValue({ success: true, events: [], claudeSessionId: 'cs-1', cwd: '/proj', resumed: false }),
      send: vi.fn().mockResolvedValue({ success: true }),
      signalUserInput: vi.fn(),
      answerQuestion: vi.fn().mockResolvedValue({ success: true }),
      interrupt: vi.fn().mockResolvedValue({ success: true }),
      disconnect: vi.fn(),
      onEvent: vi.fn(() => () => {}),
    },
  };
}

/** The class list of `el`, as a set of utilities. */
const classes = (el: Element) => new Set(el.className.split(/\s+/).filter(Boolean));

beforeEach(() => {
  vi.clearAllMocks();
  installServer();
});
afterEach(() => cleanup());

async function renderComposer() {
  const utils = render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" />);
  await waitFor(() => expect(screen.getByLabelText('Message Claude Code')).toBeTruthy());
  return utils;
}

describe('ClaudeCodeViewport — the composer gives up height instead of its controls', () => {
  it('leaves an unbroken shrink path from the pane down to the textarea', async () => {
    const { container } = await renderComposer();

    const root = container.firstElementChild!;
    const textarea = screen.getByLabelText('Message Claude Code');

    // Every box between the pane and the textarea: the composer block, its
    // content column, the bordered control.
    const chain: HTMLElement[] = [];
    for (let node = textarea.parentElement; node && node !== root; node = node.parentElement) chain.push(node);
    expect(chain.length, 'the composer is not nested under the pane root as expected').toBeGreaterThan(0);

    for (const box of chain) {
      const c = classes(box);
      // `shrink-0` anywhere here stops the squeeze and the overflow reappears
      // below it.
      expect(c.has('shrink-0'), `a box between the pane and the textarea refuses to shrink: ${box.className}`).toBe(false);
      // And `min-height: auto` would floor it at its content — the same
      // overflow by another name.
      expect(c.has('min-h-0'), `a box between the pane and the textarea has no min-h-0: ${box.className}`).toBe(true);
    }
  });

  it('never shrinks the control row Attach and Send live on', async () => {
    await renderComposer();

    const send = screen.getByTitle('Send');
    const attach = screen.getByLabelText('Attach');
    // One row holds both — the row that used to be what fell off the bottom.
    const row = send.closest('div.flex')!;
    expect(row.contains(attach)).toBe(true);
    expect(classes(row).has('shrink-0'), 'the control row can shrink, so it is what the squeeze will take').toBe(true);
  });

  it('keeps the textarea the only part of the composer that can give', async () => {
    await renderComposer();

    const textarea = screen.getByLabelText('Message Claude Code');
    const box = textarea.parentElement!;

    // The bordered control is a column: attachments, the textarea, the
    // controls. Only the textarea may shrink, so the squeeze lands there and
    // nowhere else.
    expect(classes(box).has('flex-col')).toBe(true);
    const shrinkable = Array.from(box.children).filter((c) => !classes(c).has('shrink-0'));
    expect(shrinkable).toEqual([textarea]);
  });

  it('lets the transcript collapse to nothing, so it never paints over the composer', async () => {
    // The squeeze's other half. Squeezed to 0, the transcript's scroller still
    // kept its own vertical padding — padding is a floor `min-h-0` cannot
    // remove — so it stayed 32px tall, spilled out of its frame, and the frame
    // being positioned painted it OVER the composer: the conversation showed
    // through the message box. (Measured in a browser at a 150px pane: the
    // scroller at y 40–72 inside a 0px frame, on top of a composer at 40–150.)
    // The padding belongs to the content the scroller scrolls.
    const { container } = await renderComposer();

    const scroller = container.querySelector('.selectable-content')!;
    expect(classes(scroller).has('overflow-y-auto')).toBe(true);
    const vertical = [...classes(scroller)].filter((c) => /^(?:p|py|pt|pb)-/.test(c));
    expect(vertical, 'the transcript scroller has a vertical padding floor').toEqual([]);
  });
});
