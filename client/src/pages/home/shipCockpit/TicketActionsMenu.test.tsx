// @vitest-environment jsdom
/**
 * TicketActionsMenu placement: the `…` menu must escape the project card's
 * overflow-hidden section (portal to body), right-align to the trigger, and
 * flip above it when a below placement would run off the viewport bottom —
 * the same viewport-aware behavior as the audit-chip popover (AuditChip).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import type { ShipTicket } from '@/lib/shipOverview';
import { TicketActionsMenu } from './TicketActionsMenu';

const MENU_WIDTH = 256;
const MENU_HEIGHT = 92;
const VIEWPORT_W = 1024;
const VIEWPORT_H = 768;

const ticket: ShipTicket = {
  id: 't1',
  title: 'Fix the flux capacitor',
  description: null,
  status: 'done',
  createdAt: null,
  createdByName: null,
  completedAt: null,
  upvotes: 0,
  downvotes: 0,
  pr: null,
  audit: null,
  jobId: null,
};

const rect = (r: Partial<DOMRect>): DOMRect =>
  ({ top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}), ...r }) as DOMRect;

/** The trigger button gets the anchor rect; every other element measures as the menu. */
function mockRects(anchor: { top: number; bottom: number; left: number; right: number }) {
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute?.('aria-label') === 'Ticket actions') {
      return rect({ ...anchor, width: anchor.right - anchor.left, height: anchor.bottom - anchor.top });
    }
    return rect({ bottom: MENU_HEIGHT, height: MENU_HEIGHT, width: MENU_WIDTH, right: MENU_WIDTH });
  });
}

function openMenu(): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: 'Ticket actions' }));
  const menu = document.querySelector('div.z-50');
  expect(menu).not.toBeNull();
  return menu as HTMLElement;
}

describe('TicketActionsMenu placement', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('portals the menu to document.body so overflow-hidden cards cannot clip it', () => {
    window.innerWidth = VIEWPORT_W;
    window.innerHeight = VIEWPORT_H;
    mockRects({ top: 100, bottom: 124, left: 960, right: 988 });
    render(
      <div style={{ overflow: 'hidden' }}>
        <TicketActionsMenu ticket={ticket} serverId="srv" onChanged={() => {}} />
      </div>,
    );
    const menu = openMenu();
    expect(menu.parentElement).toBe(document.body);
  });

  it('right-aligns the menu to the trigger and keeps it below when there is room', () => {
    window.innerWidth = VIEWPORT_W;
    window.innerHeight = VIEWPORT_H;
    mockRects({ top: 100, bottom: 124, left: 960, right: 988 });
    render(<TicketActionsMenu ticket={ticket} serverId="srv" onChanged={() => {}} />);
    const menu = openMenu();
    const top = parseFloat(menu.style.top);
    const left = parseFloat(menu.style.left);
    expect(top).toBeGreaterThanOrEqual(124); // below the trigger
    expect(left + MENU_WIDTH).toBeLessThanOrEqual(VIEWPORT_W); // on-screen
    expect(left + MENU_WIDTH).toBeCloseTo(988); // right edge hugs the trigger's right edge
  });

  it('flips the menu above a trigger near the viewport bottom instead of cropping it', () => {
    window.innerWidth = VIEWPORT_W;
    window.innerHeight = VIEWPORT_H;
    mockRects({ top: 720, bottom: 744, left: 960, right: 988 });
    render(<TicketActionsMenu ticket={ticket} serverId="srv" onChanged={() => {}} />);
    const menu = openMenu();
    const top = parseFloat(menu.style.top);
    expect(top + MENU_HEIGHT).toBeLessThanOrEqual(VIEWPORT_H); // never cropped
    expect(top + MENU_HEIGHT).toBeLessThanOrEqual(720); // opens upward, clear of the trigger
    expect(top).toBeGreaterThanOrEqual(0);
  });

  it('still closes on outside mousedown after the portal move', () => {
    window.innerWidth = VIEWPORT_W;
    window.innerHeight = VIEWPORT_H;
    mockRects({ top: 100, bottom: 124, left: 960, right: 988 });
    render(<TicketActionsMenu ticket={ticket} serverId="srv" onChanged={() => {}} />);
    const menu = openMenu();
    // Click inside the menu keeps it open.
    fireEvent.mouseDown(menu);
    expect(document.querySelector('div.z-50')).not.toBeNull();
    // Click elsewhere closes it.
    fireEvent.mouseDown(document.body);
    expect(document.querySelector('div.z-50')).toBeNull();
  });
});
