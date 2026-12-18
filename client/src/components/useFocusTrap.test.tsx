// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import React, { useRef } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';
import { useFocusTrap } from './useFocusTrap';

function Harness({ active }: { active: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref, active);
  return (
    <div>
      <button id="outside-before">before</button>
      <div ref={ref} tabIndex={-1} data-testid="dialog">
        <button id="first">first</button>
        <button id="second">second</button>
        <button id="last">last</button>
      </div>
      <button id="outside-after">after</button>
    </div>
  );
}

describe('useFocusTrap', () => {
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
    if (container.parentNode) container.parentNode.removeChild(container);
  });

  it('focuses the first focusable on activation', () => {
    act(() => { root.render(<Harness active />); });
    expect(document.activeElement?.id).toBe('first');
  });

  it('restores focus to the previously-focused element on deactivation', () => {
    const trigger = document.createElement('button');
    trigger.id = 'trigger';
    document.body.appendChild(trigger);
    trigger.focus();
    expect(document.activeElement?.id).toBe('trigger');

    act(() => { root.render(<Harness active />); });
    expect(document.activeElement?.id).toBe('first');

    act(() => { root.render(<Harness active={false} />); });
    expect(document.activeElement?.id).toBe('trigger');
  });

  it('does nothing when active=false', () => {
    act(() => { root.render(<Harness active={false} />); });
    expect(document.activeElement?.id).not.toBe('first');
    expect(document.activeElement?.id).not.toBe('second');
    expect(document.activeElement?.id).not.toBe('last');
  });

  it('focuses [data-autofocus] when present, instead of the first focusable', () => {
    function ExplicitHarness() {
      const ref = useRef<HTMLDivElement>(null);
      useFocusTrap(ref, true);
      return (
        <div ref={ref} tabIndex={-1}>
          <button id="first">first</button>
          <button id="second" data-autofocus>second</button>
          <button id="last">last</button>
        </div>
      );
    }
    act(() => { root.render(<ExplicitHarness />); });
    expect(document.activeElement?.id).toBe('second');
  });
});
