// @vitest-environment jsdom
/**
 * AuditChip popover placement: anchored below the chip when there is room,
 * flipped above it when a below placement would run off the bottom of the
 * viewport (the chip lives on ticket rows that are often near the fold).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import type { ShipAudit } from '@/lib/shipOverview';
import { AuditChip } from './AuditChip';

const POPOVER_HEIGHT = 180;
const VIEWPORT_W = 1024;
const VIEWPORT_H = 768;

const failing: ShipAudit = {
  status: 'completed',
  verdict: 'fail',
  issueCount: 3,
  summary: 'Hardcoded credentials in src/index.ts.',
};

const rect = (r: Partial<DOMRect>): DOMRect =>
  ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}), ...r }) as DOMRect;

/** Chip button gets the anchor rect; every other element measures as the popover. */
function mockRects(anchor: { top: number; bottom: number; left: number; right: number }) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.tagName === 'BUTTON') {
      return rect({ ...anchor, width: anchor.right - anchor.left, height: anchor.bottom - anchor.top });
    }
    return rect({ bottom: POPOVER_HEIGHT, height: POPOVER_HEIGHT, width: 272, right: 272 });
  });
}

function openPopover(): HTMLElement {
  fireEvent.click(screen.getByRole('button'));
  const pop = document.querySelector('div.z-50');
  expect(pop).not.toBeNull();
  return pop as HTMLElement;
}

describe('AuditChip popover placement', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('anchors the popover below the chip when there is room', () => {
    window.innerWidth = VIEWPORT_W;
    window.innerHeight = VIEWPORT_H;
    mockRects({ top: 100, bottom: 116, left: 20, right: 80 });
    render(<AuditChip audit={failing} />);
    const pop = openPopover();
    const top = parseFloat(pop.style.top);
    expect(top).toBeGreaterThanOrEqual(116); // below the chip
    expect(top + POPOVER_HEIGHT).toBeLessThanOrEqual(VIEWPORT_H); // fully on-screen
  });

  it('flips the popover above a chip near the viewport bottom instead of cropping it', () => {
    window.innerWidth = VIEWPORT_W;
    window.innerHeight = VIEWPORT_H;
    mockRects({ top: 700, bottom: 716, left: 900, right: 960 });
    render(<AuditChip audit={failing} />);
    const pop = openPopover();
    const top = parseFloat(pop.style.top);
    expect(top + POPOVER_HEIGHT).toBeLessThanOrEqual(VIEWPORT_H); // never cropped
    expect(top + POPOVER_HEIGHT).toBeLessThanOrEqual(700); // opens upward, clear of the chip
    expect(top).toBeGreaterThanOrEqual(0);
    // Right-edge chip: still clamped inside the viewport horizontally.
    const left = parseFloat(pop.style.left);
    expect(left + 272).toBeLessThanOrEqual(VIEWPORT_W);
  });
});
