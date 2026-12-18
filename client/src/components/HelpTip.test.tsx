// @vitest-environment jsdom
/**
 * A "?" after a setting: its plain-words explanation on hover, and on focus —
 * the keyboard — pinned open by a click or tap (a phone has no hover, and
 * iOS never focuses a tapped button), and read out to a screen reader as the
 * button's description.
 */
import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { HelpTip } from './HelpTip';

afterEach(cleanup);

describe('HelpTip', () => {
  it('is a button named for the setting, described by its explanation', () => {
    render(<HelpTip topic="Pruning losers">Stops showing a version that is clearly doing worse.</HelpTip>);
    const button = screen.getByRole('button', { name: 'About “Pruning losers”' });
    expect(button.getAttribute('type')).toBe('button');
    expect(document.getElementById(button.getAttribute('aria-describedby')!)!.textContent).toBe('Stops showing a version that is clearly doing worse.');
  });

  it('shows the explanation on hover and hides it on leave', () => {
    render(<HelpTip topic="Pruning losers">Stops showing a version.</HelpTip>);
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.mouseEnter(screen.getByRole('button').parentElement!);
    expect(screen.getByRole('tooltip').textContent).toBe('Stops showing a version.');
    fireEvent.mouseLeave(screen.getByRole('button').parentElement!);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('shows it on focus (a tap, or the keyboard) and hides it on blur', () => {
    render(<HelpTip topic="Pruning losers">Stops showing a version.</HelpTip>);
    fireEvent.focus(screen.getByRole('button'));
    expect(screen.getByRole('tooltip').textContent).toBe('Stops showing a version.');
    fireEvent.blur(screen.getByRole('button'));
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('a tap pins it open until a tap elsewhere or Escape — a phone has no hover and no focus on tap', () => {
    render(<><HelpTip topic="Pruning losers">Stops showing a version.</HelpTip><p>elsewhere</p></>);
    const button = screen.getByRole('button');
    fireEvent.click(button);
    expect(screen.getByRole('tooltip').textContent).toBe('Stops showing a version.');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    fireEvent.pointerDown(screen.getByText('elsewhere'));
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.click(button);
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();

    fireEvent.click(button);
    fireEvent.click(button);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
