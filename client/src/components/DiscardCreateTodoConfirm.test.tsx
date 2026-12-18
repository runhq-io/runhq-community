// @vitest-environment jsdom
import React, { act, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRoot, Root } from 'react-dom/client';
import { DiscardCreateTodoConfirm } from './DiscardCreateTodoConfirm';
import { __resetEscapeStackForTest } from './TodoModalShell';

function clickButtonByText(text: string) {
  const btn = Array.from(document.body.querySelectorAll('button')).find(
    (b) => b.textContent?.trim() === text,
  );
  if (!btn) throw new Error(`button "${text}" not found`);
  act(() => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('DiscardCreateTodoConfirm', () => {
  let root: Root | null = null;
  let container: HTMLDivElement | null = null;

  afterEach(() => {
    if (root) {
      act(() => { root!.unmount(); });
    }
    root = null;
    container = null;
    __resetEscapeStackForTest();
    while (document.body.firstChild) document.body.removeChild(document.body.firstChild);
  });

  it('keeps portal clicks from reopening the parent guarded-close prompt', () => {
    const parentClick = vi.fn();

    const Harness = () => {
      const [open, setOpen] = useState(true);
      return (
        <div
          onClick={() => {
            parentClick();
            setOpen(true);
          }}
        >
          {open && (
            <DiscardCreateTodoConfirm
              onCancel={() => setOpen(false)}
              onConfirm={() => setOpen(false)}
            />
          )}
        </div>
      );
    };

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(<Harness />);
    });

    expect(document.body.querySelector('[role="alertdialog"]')).toBeTruthy();

    clickButtonByText('Keep editing');

    expect(parentClick).not.toHaveBeenCalled();
    expect(document.body.querySelector('[role="alertdialog"]')).toBeFalsy();
  });
});
