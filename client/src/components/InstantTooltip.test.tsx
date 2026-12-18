// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { InstantTooltip, placeTooltip } from './InstantTooltip';

describe('InstantTooltip', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    document.body.removeChild(container);
  });

  it('renders its child and is dormant until hovered', () => {
    act(() => { root.render(<InstantTooltip label="hi there"><button>x</button></InstantTooltip>); });
    expect(container.querySelector('button')?.textContent).toBe('x');
    // No tooltip bubble until the trigger is hovered.
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it('reveals the label in a portaled tooltip on hover', () => {
    act(() => { root.render(<InstantTooltip label="ready for review"><button>x</button></InstantTooltip>); });
    const child = container.querySelector('button')!;
    // React synthesizes onMouseEnter/Leave from native mouseover/mouseout.
    act(() => { child.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body })); });
    const tip = document.querySelector('[role="tooltip"]');
    expect(tip?.textContent).toBe('ready for review');
    // Tooltip is non-interactive (it can sit over a disabled control).
    expect((tip as HTMLElement | null)?.className).toContain('pointer-events-none');
    // And it hides again on leave.
    act(() => { child.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body })); });
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });
});

/**
 * A tooltip's height is its content's, and the content here is not always one
 * line: a job row's status tooltip carries every fact the row stopped drawing,
 * and a deployed ticket whose PR merged and whose audit errored measures ~200px
 * with the raw error in it. Hovering such a row near the bottom of the jobs
 * list put half of that under the window — the component's own promise was
 * "clamped to the viewport", and only the horizontal half was kept.
 */
describe('placeTooltip', () => {
  const viewport = { width: 1280, height: 900 };
  const row = (y: number) => ({ top: y, bottom: y + 20, left: 100 });

  it('sits just under the trigger when there is room', () => {
    expect(placeTooltip(row(100), { width: 320, height: 202 }, viewport)).toEqual({ top: 124, left: 100 });
  });

  it('flips above the trigger rather than run off the bottom', () => {
    // Under the trigger this would end at 1006 in a 900px window.
    expect(placeTooltip(row(780), { width: 320, height: 202 }, viewport))
      .toEqual({ top: 780 - 4 - 202, left: 100 });
  });

  /**
   * Taller than the space either way: no placement makes it fit, so keep the
   * top of it — the badge that says what it is about — on screen.
   */
  it('keeps the top on screen when it fits neither way', () => {
    const pos = placeTooltip(row(400), { width: 320, height: 1200 }, viewport);
    expect(pos.top).toBe(8);
  });

  it('stays clear of the right edge, and of the left', () => {
    expect(placeTooltip({ top: 10, bottom: 30, left: 1200 }, { width: 320, height: 40 }, viewport).left)
      .toBe(1280 - 320 - 8);
    expect(placeTooltip({ top: 10, bottom: 30, left: -50 }, { width: 320, height: 40 }, viewport).left)
      .toBe(8);
  });

  /**
   * The clamp uses the bubble's MEASURED width, so a short tooltip near the
   * right edge stays by its trigger instead of being shoved 320px left.
   */
  it('does not shove a narrow tooltip left of its trigger', () => {
    expect(placeTooltip({ top: 10, bottom: 30, left: 1100 }, { width: 90, height: 24 }, viewport).left)
      .toBe(1100);
  });
});
