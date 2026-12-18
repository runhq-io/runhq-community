// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { isSelectableText } from './selectableText';

// The real rules from index.css, in the same order.
const CSS = `
  #root { user-select: none; -webkit-user-select: none; }
  .selectable-content, .selectable-content *, input, textarea { user-select: text; -webkit-user-select: text; }
  .no-select { user-select: none; -webkit-user-select: none; }
`;

function mount(html: string) {
  document.head.innerHTML = `<style>${CSS}</style>`;
  document.body.innerHTML = `<div id="root">${html}</div>`;
}

afterEach(() => { document.head.innerHTML = ''; document.body.innerHTML = ''; });

describe('isSelectableText', () => {
  it('is true for chat text re-enabled by .selectable-content', () => {
    mount('<div class="selectable-content"><p><strong id="t">Long dictation</strong></p></div>');
    expect(isSelectableText(document.getElementById('t'))).toBe(true);
  });

  it('accepts the text node a touch lands on', () => {
    mount('<div class="selectable-content"><p id="p">hello</p></div>');
    expect(isSelectableText(document.getElementById('p')!.firstChild)).toBe(true);
  });

  it('is false for UI chrome under #root', () => {
    mount('<nav><button id="b"><span id="t">Jobs</span></button></nav>');
    expect(isSelectableText(document.getElementById('t'))).toBe(false);
  });

  it('is false for .no-select inside content (keeps its long-press menu)', () => {
    mount('<div class="selectable-content"><span class="no-select" id="t">alice</span></div>');
    expect(isSelectableText(document.getElementById('t'))).toBe(false);
  });

  it('is false for an image inside content', () => {
    mount('<div class="selectable-content"><img id="i" alt="" /></div>');
    expect(isSelectableText(document.getElementById('i'))).toBe(false);
  });

  it('is true for form fields in chrome', () => {
    mount('<nav><input id="i" /></nav>');
    expect(isSelectableText(document.getElementById('i'))).toBe(true);
  });

  it('is false for no target', () => {
    expect(isSelectableText(null)).toBe(false);
  });
});
