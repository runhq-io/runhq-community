// @vitest-environment jsdom
/**
 * The composer's control row, when the pane is narrower than the row wants.
 *
 * One row holds Attach, the permission-mode chip, the coder chip, the
 * model chip, Dictate and Send. On a 360px phone (the most common Android
 * width) the row has 322px of room and those want 355px. Every item declared
 * `shrink-0`, so the row simply overflowed its box — nothing clips it — and
 * the LAST item, Send, was drawn past the composer's edge, off the screen.
 * (Measured in a browser at 360px: Send's box at x 346–374 in a row that ends
 * at 347.) The coder chip added the width that tipped it; before it the row
 * fit with room to spare, which is why the overflow had no witness.
 *
 * The rule (see `CODER_CHIP` in the viewport): the buttons keep their size;
 * the row keys its density off the PANE's width, not the viewport's; the
 * coder chip names the coder short on a narrow pane (it is the job's only
 * coder switch, so it never goes); and the model chip — the one
 * label of any length — yields width, truncating, when it still overruns.
 * jsdom does no layout, so this pins the mechanism: fixed buttons and chips,
 * one chip with an unbroken shrink path to a truncating label, and
 * container-keyed visibility.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';

function installServer() {
  (window as unknown as { server: unknown }).server = {
    claudeCode: {
      connect: vi.fn().mockResolvedValue({
        success: true,
        events: [],
        claudeSessionId: 'cs-1',
        cwd: '/proj',
        resumed: false,
        kind: 'process',
        coder: 'claude',
        settings: {
          model: 'claude-fable-5-1',
          permissionMode: 'bypassPermissions',
          effort: 'high',
          models: [{ value: 'default', resolvedModel: 'claude-fable-5-1', displayName: 'Fable', description: '' }],
        },
      }),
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
const classes = (el: Element) => new Set(Array.from(el.classList));

/** The row's flex item that holds `el` — the box the row's arithmetic sizes. */
const itemOf = (row: Element, el: Element) => {
  let node: Element | null = el;
  while (node && node.parentElement !== row) node = node.parentElement;
  if (!node) throw new Error('not in the row');
  return node;
};

const MODE = 'Permission mode: Bypass permissions';
const CODER = 'Coder: Claude Code';
const MODEL = 'Model: Fable, high';

/** The pane's container query at `rem` — the row reads the pane, never the viewport. */
const atPane = (rem: number, utility: string) => `[@container(min-width:${rem}rem)]:${utility}`;

beforeEach(() => {
  vi.clearAllMocks();
  installServer();
});
afterEach(() => cleanup());

async function renderRow() {
  render(<ClaudeCodeViewport instanceId="claude-1" isActive ownerId="chan-1" onSwitchCoder={() => {}} onRestartWith={() => {}} />);
  await waitFor(() => expect(screen.getByLabelText(CODER)).toBeTruthy());
  const row = screen.getByTitle('Send').closest('div.flex')!;
  return { row };
}

describe('ClaudeCodeViewport — the control row gives chip width, never Send', () => {
  it('keeps the buttons whole', async () => {
    const { row } = await renderRow();
    for (const label of ['Attach', 'Dictate', 'Send']) {
      const item = itemOf(row, screen.getByLabelText(label));
      expect(classes(item).has('shrink-0'), `${label} can be squeezed`).toBe(true);
    }
  });

  it('lets the model chip give width, down to a truncating label', async () => {
    const { row } = await renderRow();
    for (const label of [MODEL]) {
      const trigger = screen.getByLabelText(label);
      const item = itemOf(row, trigger);
      const c = classes(item);
      // The wrapper is the flex item: `shrink-0` here is what put Send off
      // the screen, and `min-w-0` is what lets it go below its content.
      expect(c.has('shrink-0'), `${label}: its wrapper refuses to shrink`).toBe(false);
      expect(c.has('min-w-0'), `${label}: its wrapper floors at its content`).toBe(true);
      // A button shrink-wraps its content whatever its wrapper does; it has to
      // be capped at the wrapper for the squeeze to reach the label.
      const button = trigger.closest('button')!;
      expect(classes(button).has('max-w-full'), `${label}: the trigger button ignores its wrapper's width`).toBe(true);
      // And the label is what gives: an ellipsis, not a second line or an overflow.
      const text = Array.from(trigger.querySelectorAll('span')).find((s) => classes(s).has('truncate'));
      expect(text, `${label}: no truncating label`).toBeTruthy();
      // Its chevron stays: a chip that gives its arrow no longer reads as a menu.
      const chevron = trigger.querySelector('svg.lucide-chevron-down')!;
      expect(classes(chevron).has('shrink-0'), `${label}: the chevron can be squeezed`).toBe(true);
    }
  });

  it('keeps the mode and coder chips whole — one yielding chip means one ellipsis', async () => {
    const { row } = await renderRow();
    for (const label of [MODE, CODER]) {
      expect(classes(itemOf(row, screen.getByLabelText(label))).has('shrink-0'), label).toBe(true);
    }
  });

  it('shows the coder chip at every width — the full name from 25rem of pane width, the short one below', async () => {
    const { row } = await renderRow();
    const item = itemOf(row, screen.getByLabelText(CODER));
    expect(classes(item).has('hidden'), 'the job’s only coder switch is hidden on a narrow pane').toBe(false);
    const spans = Array.from(screen.getByLabelText(CODER).querySelectorAll('span'));
    const long = spans.find((s) => s.textContent === 'Claude Code')!;
    const short = spans.find((s) => s.textContent === 'Claude')!;
    expect(classes(long).has('hidden')).toBe(true);
    expect(classes(long).has(atPane(25, 'inline'))).toBe(true);
    expect(classes(short).has(atPane(25, 'hidden'))).toBe(true);
    for (const el of [item, long, short]) {
      expect([...classes(el)].some((u) => /^(sm|md|lg):/.test(u)), 'keyed off the viewport').toBe(false);
    }
  });

  it('reads the long mode label and the effort off the pane, at the avatar column’s 40rem', async () => {
    await renderRow();
    const mode = screen.getByLabelText(MODE);
    const spans = Array.from(mode.querySelectorAll('span'));
    const long = spans.find((s) => s.textContent === 'Bypass permissions')!;
    const short = spans.find((s) => s.textContent === 'Bypass')!;
    expect(classes(long).has('hidden')).toBe(true);
    expect(classes(long).has(atPane(40, 'inline'))).toBe(true);
    expect(classes(short).has(atPane(40, 'hidden'))).toBe(true);

    const effort = Array.from(screen.getByLabelText(MODEL).querySelectorAll('span')).find((s) => s.textContent === 'high')!;
    expect(classes(effort).has('hidden')).toBe(true);
    expect(classes(effort).has(atPane(40, 'inline'))).toBe(true);

    for (const el of [long, short, effort]) {
      expect([...classes(el)].some((u) => /^(sm|md|lg):/.test(u)), 'keyed off the viewport').toBe(false);
    }
  });
});
