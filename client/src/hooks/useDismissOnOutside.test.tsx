// @vitest-environment jsdom
/**
 * The dismissal rule every transient surface in the app shares — and the one
 * exception a surface that HOSTS live controls needs.
 *
 * The job header's and the task modal's ⋯ menu host the real PR-audit chip
 * and the real preview control. Those open popovers of their own, portalled
 * to <body>, painted ABOVE the menu. A press in one of them is a press on a surface the menu
 * itself opened, not a press outside it: dismissing there would unmount the
 * control between mousedown and click, and the click would never arrive.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, fireEvent } from '@testing-library/react';
import { useRef } from 'react';
import { useDismissOnOutside } from './useDismissOnOutside';

const Surface: React.FC<{ onDismiss: () => void; ignoreOverlaysAbove?: boolean }> = ({
  onDismiss,
  ignoreOverlaysAbove,
}) => {
  const ref = useRef<HTMLDivElement>(null);
  useDismissOnOutside(true, ref, onDismiss, { ignoreOverlaysAbove });
  return <div ref={ref} data-testid="surface">menu</div>;
};

/** The app's own tree, and an overlay portalled next to it — as in production. */
function mountAppAndOverlay() {
  const appRoot = document.createElement('div');
  appRoot.id = 'root';
  document.body.appendChild(appRoot);
  const overlay = document.createElement('div');
  overlay.textContent = 'popover';
  document.body.appendChild(overlay);
  return { appRoot, overlay };
}

beforeEach(() => { document.body.innerHTML = ''; });
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

describe('useDismissOnOutside', () => {
  it('dismisses on a press outside the surface', () => {
    const onDismiss = vi.fn();
    const { appRoot } = mountAppAndOverlay();
    render(<Surface onDismiss={onDismiss} />, { container: appRoot });

    fireEvent.mouseDown(appRoot);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('never dismisses on a press inside it', () => {
    const onDismiss = vi.fn();
    const { appRoot } = mountAppAndOverlay();
    const { getByTestId } = render(<Surface onDismiss={onDismiss} />, { container: appRoot });

    fireEvent.mouseDown(getByTestId('surface'));
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('dismisses on a press in an overlay above it by default', () => {
    const onDismiss = vi.fn();
    const { appRoot, overlay } = mountAppAndOverlay();
    render(<Surface onDismiss={onDismiss} />, { container: appRoot });

    fireEvent.mouseDown(overlay);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('keeps the surface open through a press in an overlay above it when asked', () => {
    const onDismiss = vi.fn();
    const { appRoot, overlay } = mountAppAndOverlay();
    render(<Surface onDismiss={onDismiss} ignoreOverlaysAbove />, { container: appRoot });

    fireEvent.mouseDown(overlay);
    expect(onDismiss).not.toHaveBeenCalled();

    // …and a press back in the app still dismisses it, so the exception
    // cannot leave the surface stuck open.
    fireEvent.mouseDown(appRoot);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('still dismisses on a press in a layer BELOW its own', () => {
    const onDismiss = vi.fn();
    const below = document.createElement('div');
    document.body.appendChild(below);
    render(<Surface onDismiss={onDismiss} ignoreOverlaysAbove />);

    fireEvent.mouseDown(below);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('measures "above" from its own layer when it lives in a portalled modal', () => {
    // The task modal is portalled to <body>, beside #root: the ⋯ menu inside
    // it lives in the MODAL's layer. A press elsewhere in the modal is a press
    // outside the menu (it used to read as "outside #root, so an overlay" and
    // left the menu stuck open); a popover a hosted control opens on top of
    // the modal is still not.
    const onDismiss = vi.fn();
    const { appRoot } = mountAppAndOverlay();
    const modal = document.createElement('div');
    document.body.appendChild(modal);
    const modalBody = document.createElement('div');
    modal.appendChild(modalBody);
    const host = document.createElement('div');
    modal.appendChild(host);
    render(<Surface onDismiss={onDismiss} ignoreOverlaysAbove />, { container: host });
    const popover = document.createElement('div');
    document.body.appendChild(popover);

    fireEvent.mouseDown(popover);
    expect(onDismiss).not.toHaveBeenCalled();

    fireEvent.mouseDown(modalBody);
    expect(onDismiss).toHaveBeenCalledTimes(1);

    fireEvent.mouseDown(appRoot);
    expect(onDismiss).toHaveBeenCalledTimes(2);
  });

  it('dismisses on Escape', () => {
    const onDismiss = vi.fn();
    const { appRoot } = mountAppAndOverlay();
    render(<Surface onDismiss={onDismiss} />, { container: appRoot });

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
