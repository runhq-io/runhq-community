// @vitest-environment jsdom
/**
 * A suspended modal (its pane hidden behind another tool) stays mounted but
 * is not shown, and does not take Escape — so its contents survive the trip
 * without covering the tool the user switched to.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { useEffect } from 'react';
import { TodoModalShell, __resetEscapeStackForTest } from './TodoModalShell';

afterEach(() => { cleanup(); __resetEscapeStackForTest(); });

const mounts = vi.fn();
function Body() {
  useEffect(() => { mounts(); }, []);
  return <button>inside</button>;
}

describe('TodoModalShell suspended', () => {
  it('hides without unmounting its contents, and ignores Escape while hidden', () => {
    mounts.mockClear();
    const onClose = vi.fn();
    const view = render(<TodoModalShell open onClose={onClose}><Body /></TodoModalShell>);
    const overlay = () => view.getByRole('dialog', { hidden: true }).parentElement!;
    expect(overlay().style.display).toBe('');

    view.rerender(<TodoModalShell open suspended onClose={onClose}><Body /></TodoModalShell>);
    expect(overlay().style.display).toBe('none');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();

    view.rerender(<TodoModalShell open onClose={onClose}><Body /></TodoModalShell>);
    expect(overlay().style.display).toBe('');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mounts).toHaveBeenCalledTimes(1);
  });
});
