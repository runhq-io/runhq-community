// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { useNotificationsStore } from '@runhq/ui';
import { NotificationBell } from './NotificationBell';

const real = useNotificationsStore.getState();
const rect = (left: number, top: number, width: number, height: number) =>
  ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;

let innerWidth: number;
let bellLeft = 290;

beforeEach(() => {
  innerWidth = window.innerWidth;
  useNotificationsStore.setState({ refresh: vi.fn(async () => {}) });
  // jsdom has no layout: the bell sits where the phone screenshot shows it,
  // mid-header (≈ x 290 of a 390px-wide screen); the inbox is 300px tall.
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.getAttribute('role') === 'dialog' ? rect(0, 0, 0, 300) : rect(bellLeft, 10, 28, 28);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  bellLeft = 290;
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: innerWidth });
  useNotificationsStore.setState(real, true);
});

const openInbox = (placement: 'above' | 'below') => {
  render(<MemoryRouter><NotificationBell placement={placement} server={{ id: 's1', name: 'umbrella' }} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: /notifications/i }));
  return screen.getByRole('dialog', { name: 'Notifications' });
};

describe('NotificationBell inbox placement', () => {
  it('REPRO: on a phone, the top-bar inbox stays inside the screen instead of running off its left edge', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 390 });
    const inbox = openInbox('below');
    const left = parseFloat(inbox.style.left);
    const width = parseFloat(inbox.style.width);
    expect(left).toBeGreaterThanOrEqual(8);
    expect(left + width).toBeLessThanOrEqual(390 - 8);
    expect(parseFloat(inbox.style.top)).toBe(10 + 28 + 4);
  });

  it('on a wide screen, the top-bar inbox hangs right-aligned under the bell at full width', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    bellLeft = 1300;
    const inbox = openInbox('below');
    expect(parseFloat(inbox.style.width)).toBe(448);
    expect(parseFloat(inbox.style.left)).toBe(1300 + 28 - 448);
  });

  it('clicking the bell again closes the inbox (the bell is not an outside click)', () => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1440 });
    openInbox('below');
    const bell = screen.getByRole('button', { name: /notifications/i });
    fireEvent.mouseDown(bell);
    fireEvent.click(bell);
    expect(screen.queryByRole('dialog', { name: 'Notifications' })).toBeNull();
  });
});
