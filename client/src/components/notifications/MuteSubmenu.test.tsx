// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MuteSubmenu } from './MuteSubmenu';

describe('MuteSubmenu', () => {
  it('opens on click, outside the parent menu that clips its children', () => {
    render(
      <div data-testid="parent" className="overflow-hidden">
        <MuteSubmenu scopeType="server" scopeId="ws_1" onActionComplete={vi.fn()} />
      </div>,
    );
    expect(screen.queryByText('For 1 hour')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /mute server/i }));
    const option = screen.getByText('For 1 hour');
    expect(screen.getByTestId('parent').contains(option)).toBe(false);
  });
});
