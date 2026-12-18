// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DEL, CR, reconcile, TerminalTextInput } from './terminalTextInput';

describe('reconcile', () => {
  it('sends nothing when the field already matches the PTY', () => {
    expect(reconcile('test', 'test')).toBe('');
  });

  it('sends only what was appended', () => {
    expect(reconcile('te', 'test')).toBe('st');
  });

  it('backspaces over what was retracted', () => {
    expect(reconcile('test', 'te')).toBe(`${DEL}${DEL}`);
  });

  it('backspaces to the common prefix, then types the rest', () => {
    expect(reconcile('teh', 'the')).toBe(`${DEL}${DEL}he`);
  });

  it('clears the line when the field is emptied', () => {
    expect(reconcile('abc', '')).toBe(`${DEL}${DEL}${DEL}`);
  });

  it('counts an astral character as one, never half a surrogate pair', () => {
    expect(reconcile('🎉', '')).toBe(DEL);
    expect(reconcile('', '🎉')).toBe('🎉');
    expect(reconcile('a🎉', 'a🎉b')).toBe('b');
  });
});

/** Let the bridge's coalescing frame run. */
const nextFrame = (): Promise<void> =>
  new Promise((resolve) => requestAnimationFrame(() => resolve()));

/**
 * Drives a bridge over a real DOM textarea the way a browser would: the field
 * is mutated first, then the event reporting the mutation is dispatched.
 */
class Harness {
  public readonly textarea: HTMLTextAreaElement;
  public readonly bridge: TerminalTextInput;
  public sent: string[] = [];
  public engagements = 0;
  /** Text events that reached a listener on the textarea — what xterm would have seen. */
  public leakedToXterm: string[] = [];
  /** Lets a test rewrite a delivered byte the way the accessory bar's sticky Ctrl does. */
  public rewrite: ((bytes: string) => string) | null = null;

  constructor() {
    this.textarea = document.createElement('textarea');
    document.body.appendChild(this.textarea);
    for (const type of ['input', 'compositionstart', 'compositionupdate', 'compositionend']) {
      this.textarea.addEventListener(type, (e) => this.leakedToXterm.push(e.type), true);
    }
    this.bridge = new TerminalTextInput({
      textarea: this.textarea,
      send: (bytes) => this.sent.push(this.rewrite ? this.rewrite(bytes) : bytes),
      signalUserInput: () => {
        this.engagements++;
      },
    });
  }

  public get pty(): string {
    return this.sent.join('');
  }

  public destroy(): void {
    this.bridge.dispose();
    this.textarea.remove();
  }

  public input(inputType: string, data: string | null, value: string): void {
    this.textarea.value = value;
    this.textarea.dispatchEvent(new InputEvent('input', { inputType, data, bubbles: true, composed: true }));
  }

  /** Route a key through the bridge exactly as xterm's custom key handler does. */
  public key(
    init: KeyboardEventInit & { key: string },
    type = 'keydown'
  ): { xtermHandles: boolean; defaultPrevented: boolean } {
    const ev = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
    const xtermHandles = this.bridge.handleKeyEvent(ev);
    return { xtermHandles, defaultPrevented: ev.defaultPrevented };
  }

  /**
   * One iOS dictation revision: the previous hypothesis is deleted a character
   * at a time and the whole new one inserted in its place.
   */
  public dictate(previous: string, next: string): void {
    for (let i = previous.length; i > 0; i--) {
      this.input('deleteContentBackward', null, previous.slice(0, i - 1));
    }
    this.input('insertText', next, next);
  }
}

describe('TerminalTextInput', () => {
  let h: Harness;

  beforeEach(() => {
    h = new Harness();
  });

  afterEach(() => {
    h.destroy();
  });

  it('sends a dictated word once, however many times the hypothesis is revised', async () => {
    // The reported sequence: dictating "test" on iOS revises through "t" and
    // "tes" before committing "test". Unreconciled this reached the PTY as
    // "ttestesttest".
    let previous = '';
    for (const hypothesis of ['t', 'tes', 'test', 'test']) {
      h.dictate(previous, hypothesis);
      previous = hypothesis;
      await nextFrame();
    }
    expect(h.pty).toBe('test');
  });

  it('types only the characters a revision added, never erasing and retyping the word', async () => {
    // Each revision clears the field before re-inserting; diffing the settled
    // frame is what keeps those deletes off the wire.
    h.dictate('', 't');
    await nextFrame();
    h.sent = [];
    h.dictate('t', 'tes');
    await nextFrame();
    expect(h.pty).toBe('es');
  });

  it('retypes only the difference when dictation revises mid-phrase', async () => {
    h.dictate('', 'wreck a nice beach');
    await nextFrame();
    h.sent = [];
    h.dictate('wreck a nice beach', 'recognise speech');
    await nextFrame();
    expect(h.pty).toBe(`${DEL.repeat(18)}recognise speech`);
    expect(h.bridge.delivered).toBe('recognise speech');
  });

  it('applies an autocorrect replacement instead of dropping it', async () => {
    // insertReplacementText is an inputType xterm ignores outright, so the
    // corrected word never reached the PTY at all.
    h.input('insertText', 'teh', 'teh');
    await nextFrame();
    h.input('insertReplacementText', 'the', 'the');
    await nextFrame();
    expect(h.pty).toBe(`teh${DEL}${DEL}he`);
    expect(h.bridge.delivered).toBe('the');
  });

  it('keeps xterm from seeing the same text events', async () => {
    h.dictate('', 'hi');
    h.textarea.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
    h.textarea.dispatchEvent(new CompositionEvent('compositionend', { data: 'hi', bubbles: true }));
    await nextFrame();
    expect(h.leakedToXterm).toEqual([]);
  });

  it('signals user engagement for soft-keyboard text, which never reaches onKey', async () => {
    h.input('insertText', 'a', 'a');
    await nextFrame();
    expect(h.engagements).toBe(1);
  });

  it('lets the host rewrite a single delivered character, then owns nothing further', async () => {
    // The accessory bar's sticky Ctrl turns the next character into a control
    // byte; the run must not then believe the plain character is on the line.
    h.rewrite = (bytes) => (bytes === 'c' ? '\x03' : bytes);
    h.bridge.abandonRun();
    h.input('insertText', 'c', 'c');
    await nextFrame();
    expect(h.pty).toBe('\x03');
  });

  describe('composition', () => {
    it('holds composed text back until it is committed', async () => {
      h.textarea.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
      h.input('insertCompositionText', 'にほん', 'にほん');
      await nextFrame();
      expect(h.pty).toBe('');

      // Chromium order: compositionend, then the trailing input event with the
      // committed text already in the field.
      h.textarea.dispatchEvent(new CompositionEvent('compositionend', { data: '日本', bubbles: true }));
      h.input('insertCompositionText', '日本', '日本');
      await nextFrame();
      expect(h.pty).toBe('日本');
    });

    it('waits for engines that fill the field only after compositionend', async () => {
      h.textarea.dispatchEvent(new CompositionEvent('compositionstart', { data: '', bubbles: true }));
      h.textarea.dispatchEvent(new CompositionEvent('compositionend', { data: '日本', bubbles: true }));
      h.textarea.value = '日本';
      await nextFrame();
      expect(h.pty).toBe('日本');
    });
  });

  describe('a caret that is not at the end of the field', () => {
    /** Set the field and put the caret somewhere other than the end. */
    function inputWithCaret(inputType: string, data: string, value: string, caret: number): void {
      h.textarea.value = value;
      h.textarea.setSelectionRange(caret, caret);
      h.textarea.dispatchEvent(new InputEvent('input', { inputType, data, bubbles: true }));
    }

    it('appends what was inserted instead of diffing it into the wrong place', async () => {
      // Committing an IME candidate can leave the caret at the start of the
      // field. Diffing "日本" against "!日本" shares no prefix, so it would
      // erase the committed word and retype it after the "!".
      h.input('insertText', '日本', '日本');
      await nextFrame();
      h.sent = [];
      inputWithCaret('insertText', '!', '!日本', 1);
      await nextFrame();
      expect(h.pty).toBe('!');
    });

    it('stops modelling the line, so the next run can only append', async () => {
      h.input('insertText', '日本', '日本');
      await nextFrame();
      inputWithCaret('insertText', '!', '!日本', 1);
      await nextFrame();
      expect(h.bridge.delivered).toBe('');
      expect(h.textarea.value).toBe('');
    });

    it('sends nothing when it cannot tell what was inserted', async () => {
      h.input('insertText', 'abc', 'abc');
      await nextFrame();
      h.sent = [];
      inputWithCaret('deleteContentBackward', '', 'ac', 1);
      await nextFrame();
      expect(h.pty).toBe('');
      expect(h.bridge.delivered).toBe('');
    });
  });

  describe('Enter', () => {
    it('flushes the pending text, sends CR, and ends the run', () => {
      h.input('insertText', 'ls', 'ls');
      const { xtermHandles, defaultPrevented } = h.key({ key: 'Enter' });
      expect(xtermHandles).toBe(false);
      // Without preventDefault the textarea also takes a literal newline and
      // the line-break input event submits a second time.
      expect(defaultPrevented).toBe(true);
      expect(h.pty).toBe(`ls${CR}`);
      expect(h.bridge.delivered).toBe('');
      expect(h.textarea.value).toBe('');
    });

    it('submits on a line-break input event from a keyboard that reports no Enter keydown', () => {
      h.input('insertText', 'ls', 'ls');
      h.input('insertLineBreak', null, 'ls\n');
      expect(h.pty).toBe(`ls${CR}`);
      expect(h.bridge.delivered).toBe('');
    });
  });

  describe('Backspace', () => {
    it('retracts pending text itself', async () => {
      h.input('insertText', 'ab', 'ab');
      await nextFrame();
      expect(h.key({ key: 'Backspace' }).xtermHandles).toBe(false);
      h.input('deleteContentBackward', null, 'a');
      await nextFrame();
      expect(h.pty).toBe(`ab${DEL}`);
    });

    it('leaves a line it never typed to xterm', () => {
      // Nothing pending: the character to delete is the shell's, not ours, and
      // no input event will fire to tell us about it.
      expect(h.key({ key: 'Backspace' }).xtermHandles).toBe(true);
      expect(h.pty).toBe('');
    });
  });

  describe('run boundaries', () => {
    it.each([
      ['ArrowLeft', {}],
      ['Tab', {}],
      ['Escape', {}],
      ['c', { ctrlKey: true }],
    ])('ends the run on %s and hands the key to xterm', async (key, mods) => {
      h.input('insertText', 'abc', 'abc');
      await nextFrame();
      h.sent = [];
      expect(h.key({ key, ...mods }).xtermHandles).toBe(true);
      expect(h.bridge.delivered).toBe('');
      expect(h.textarea.value).toBe('');
      expect(h.pty).toBe('');
    });

    it('still delivers text typed in the same frame as the key that ends the run', () => {
      h.input('insertText', 'ab', 'ab');
      // No frame in between: the coalesced flush has not run yet.
      expect(h.key({ key: 'ArrowLeft' }).xtermHandles).toBe(true);
      expect(h.pty).toBe('ab');
    });

    it('never retracts text from before a run boundary', async () => {
      h.input('insertText', 'abc', 'abc');
      await nextFrame();
      h.key({ key: 'ArrowLeft' });
      h.sent = [];
      // The field is empty again, so emptying it cannot backspace over "abc".
      h.input('insertText', 'z', 'z');
      await nextFrame();
      h.input('deleteContentBackward', null, '');
      await nextFrame();
      expect(h.pty).toBe(`z${DEL}`);
    });

    it('ends the run on a paste, which xterm has already delivered', async () => {
      h.input('insertText', 'ec', 'ec');
      await nextFrame();
      h.sent = [];
      h.input('insertFromPaste', 'ho hi', 'ho hi');
      await nextFrame();
      expect(h.pty).toBe('');
      expect(h.bridge.delivered).toBe('');
    });

    it('ends the run when the terminal loses focus', () => {
      h.input('insertText', 'abc', 'abc');
      h.textarea.dispatchEvent(new FocusEvent('blur'));
      expect(h.pty).toBe('abc');
      expect(h.bridge.delivered).toBe('');
    });

    it('still delivers the pending text when xterm empties the field on blur first', () => {
      // xterm's own blur listener clears the textarea, and it registered that
      // listener before ours. Reading the field at that point would see an
      // empty one and backspace over everything the run had typed.
      h.input('insertText', 'abc', 'abc');
      h.textarea.addEventListener('blur', () => { h.textarea.value = ''; });
      h.textarea.dispatchEvent(new FocusEvent('blur'));
      expect(h.pty).toBe('abc');
    });

    it('keeps the run through a printable key, which xterm must not send', () => {
      expect(h.key({ key: 'a' }).xtermHandles).toBe(false);
      expect(h.key({ key: ' ' }).xtermHandles).toBe(false);
    });

    it('holds the run through the composition keyCode a soft keyboard reports', async () => {
      h.input('insertText', 'ab', 'ab');
      await nextFrame();
      expect(h.key({ key: 'Unidentified', keyCode: 229 }).xtermHandles).toBe(false);
      expect(h.bridge.delivered).toBe('ab');
    });
  });

  it('stops touching the document once disposed', async () => {
    h.bridge.dispose();
    h.input('insertText', 'a', 'a');
    await nextFrame();
    expect(h.pty).toBe('');
    expect(h.leakedToXterm).toEqual(['input']);
    expect(h.key({ key: 'a' }).xtermHandles).toBe(true);
  });
});
