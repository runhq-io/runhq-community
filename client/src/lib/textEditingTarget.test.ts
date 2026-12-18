// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { isTerminalKeyEvent, isTextEditingKeyEvent } from './textEditingTarget';

/** Dispatch Ctrl+Shift+Right on the element `selector` picks; report what a document listener decided. */
function pressOn(html: string, selector: string): boolean {
  document.body.innerHTML = html;
  let verdict: boolean | null = null;
  const listener = (e: Event) => { verdict = isTextEditingKeyEvent(e); };
  document.addEventListener('keydown', listener);
  document.querySelector(selector)!.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'ArrowRight', ctrlKey: true, shiftKey: true, bubbles: true, composed: true,
  }));
  document.removeEventListener('keydown', listener);
  return verdict!;
}

// jsdom does not implement `isContentEditable`; mirror the browser's answer
// (the nearest `contenteditable` ancestor decides).
if (!('isContentEditable' in HTMLElement.prototype)) {
  Object.defineProperty(HTMLElement.prototype, 'isContentEditable', {
    get(this: HTMLElement) {
      const owner = this.closest('[contenteditable]');
      return owner != null && owner.getAttribute('contenteditable') !== 'false';
    },
  });
}

afterEach(() => { document.body.innerHTML = ''; });

describe('isTextEditingKeyEvent', () => {
  it('is true in a textarea, a text input and a contenteditable', () => {
    expect(pressOn('<textarea></textarea>', 'textarea')).toBe(true);
    expect(pressOn('<input type="text">', 'input')).toBe(true);
    expect(pressOn('<input type="search">', 'input')).toBe(true);
    expect(pressOn('<div contenteditable="true"><span>x</span></div>', 'span')).toBe(true);
  });

  it("is false in xterm's helper textarea", () => {
    expect(pressOn('<textarea class="xterm-helper-textarea"></textarea>', 'textarea')).toBe(false);
  });

  it('is false on chrome, buttons, checkboxes and read-only or disabled fields', () => {
    expect(pressOn('<div tabindex="0"></div>', 'div')).toBe(false);
    expect(pressOn('<button></button>', 'button')).toBe(false);
    expect(pressOn('<input type="checkbox">', 'input')).toBe(false);
    expect(pressOn('<textarea readonly></textarea>', 'textarea')).toBe(false);
    expect(pressOn('<input type="text" disabled>', 'input')).toBe(false);
  });

  it('sees the field inside an open shadow root, not the host', () => {
    document.body.innerHTML = '<div id="host"></div>';
    const root = document.getElementById('host')!.attachShadow({ mode: 'open' });
    root.innerHTML = '<textarea></textarea>';
    let verdict: boolean | null = null;
    const listener = (e: Event) => { verdict = isTextEditingKeyEvent(e); };
    document.addEventListener('keydown', listener);
    root.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowRight', ctrlKey: true, shiftKey: true, bubbles: true, composed: true,
    }));
    document.removeEventListener('keydown', listener);
    expect(verdict).toBe(true);
  });
});

describe('isTerminalKeyEvent', () => {
  function terminalVerdict(html: string, selector: string): boolean {
    document.body.innerHTML = html;
    let verdict: boolean | null = null;
    const listener = (e: Event) => { verdict = isTerminalKeyEvent(e); };
    document.addEventListener('keydown', listener);
    document.querySelector(selector)!.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Backspace', ctrlKey: true, bubbles: true, composed: true,
    }));
    document.removeEventListener('keydown', listener);
    return verdict!;
  }

  it("is true for xterm's helper textarea — Ctrl+Backspace there deletes a word in the shell", () => {
    expect(terminalVerdict('<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>', 'textarea')).toBe(true);
  });

  it('is false for an ordinary textarea and for the page', () => {
    expect(terminalVerdict('<textarea></textarea>', 'textarea')).toBe(false);
    expect(terminalVerdict('<div tabindex="0"></div>', 'div')).toBe(false);
  });
});
