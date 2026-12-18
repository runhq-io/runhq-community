// @vitest-environment jsdom
/**
 * NumberField: the controlled numeric input behind the widget-settings number
 * fields (Floor, Ceiling, Participation %, thresholds, …). These tests pin the
 * two behaviours the old inline inputs got wrong — you couldn't clear the field
 * to type a new number, and you couldn't type a leading "0" into a min>=1 field
 * because every keystroke was clamped.
 */
import React, { useState } from 'react';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';

import { NumberField } from './NumberField';

afterEach(cleanup);

/** Wrapper that mirrors how the parent uses it: a number in state + onCommit. */
function Harness({ initial, min, max }: { initial: number; min: number; max: number }) {
  const [value, setValue] = useState(initial);
  return (
    <div>
      <NumberField value={value} min={min} max={max} onCommit={setValue} />
      <output data-testid="committed">{value}</output>
    </div>
  );
}

const input = () => screen.getByRole('spinbutton') as HTMLInputElement;
const committed = () => screen.getByTestId('committed').textContent;

describe('NumberField', () => {
  it('lets the user clear the field and type a new number', () => {
    render(<Harness initial={5} min={1} max={1000} />);
    expect(input().value).toBe('5');

    fireEvent.focus(input());
    // Delete the existing number — the old code snapped straight back to "5".
    fireEvent.change(input(), { target: { value: '' } });
    expect(input().value).toBe('');

    // Type a fresh value.
    fireEvent.change(input(), { target: { value: '3' } });
    expect(input().value).toBe('3');
    expect(committed()).toBe('3');
  });

  it('allows typing a leading "0" without it being clamped up to the minimum', () => {
    render(<Harness initial={5} min={1} max={1000} />);
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: '' } });
    fireEvent.change(input(), { target: { value: '0' } });
    // While typing, "0" stays "0" (old code clamped it to the min of 1 on the spot).
    expect(input().value).toBe('0');
  });

  it('clamps to the minimum on blur once editing is finished', () => {
    render(<Harness initial={5} min={1} max={1000} />);
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: '0' } });
    fireEvent.blur(input());
    // A floor of 0 is invalid, so it settles at the minimum after you leave.
    expect(input().value).toBe('1');
    expect(committed()).toBe('1');
  });

  it('clamps to the maximum on blur', () => {
    render(<Harness initial={5} min={1} max={1000} />);
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: '5000' } });
    fireEvent.blur(input());
    expect(input().value).toBe('1000');
    expect(committed()).toBe('1000');
  });

  it('reverts to the last committed value when left empty', () => {
    render(<Harness initial={5} min={1} max={1000} />);
    fireEvent.focus(input());
    fireEvent.change(input(), { target: { value: '' } });
    fireEvent.blur(input());
    expect(input().value).toBe('5');
    expect(committed()).toBe('5');
  });

  it('does not fight external value updates while the field is not focused', () => {
    const onCommit = vi.fn();
    const { rerender } = render(<NumberField value={5} min={1} max={1000} onCommit={onCommit} />);
    expect(input().value).toBe('5');
    rerender(<NumberField value={42} min={1} max={1000} onCommit={onCommit} />);
    expect(input().value).toBe('42');
  });
});
