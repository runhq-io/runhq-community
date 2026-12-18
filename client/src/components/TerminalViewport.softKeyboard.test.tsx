// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, waitFor, act, cleanup } from '@testing-library/react';

/**
 * The soft-keyboard text bridge, as the pane actually wires it.
 *
 * terminalTextInput.test.ts covers the reconciliation itself. What this file
 * is about is the wiring around it: that the bridge is attached to xterm's own
 * textarea on touch devices and not on desktop, that its bytes go out through
 * the same sticky-Ctrl-aware path as xterm's, and that a key the pane withheld
 * from xterm still reaches the PTY exactly once.
 */

let customKeyHandler: ((ev: KeyboardEvent) => boolean) | null = null;
let bufferChangeHandlers: Array<() => void> = [];

class FakeTerminal {
  // xterm's live options bag — the viewport re-themes through it.
  options: Record<string, unknown> = {};
  // A real textarea, because the bridge's whole job is to read one.
  textarea: HTMLTextAreaElement = document.createElement('textarea');
  onData() { return { dispose() {} }; }
  onBinary() { return { dispose() {} }; }
  onResize() { return { dispose() {} }; }
  onScroll() { return { dispose() {} }; }
  onKey() { return { dispose() {} }; }
  onSelectionChange() { return { dispose() {} }; }
  attachCustomKeyEventHandler(h: (ev: KeyboardEvent) => boolean) { customKeyHandler = h; }
  loadAddon() {}
  open(container: HTMLElement) { container.appendChild(this.textarea); }
  write(_data: string, cb?: () => void) { cb?.(); }
  clear() {}
  reset() {}
  focus() {}
  dispose() {}
  registerDecoration() { return null; }
  scrollToBottom() {}
  resize(cols: number, rows: number) { this.cols = cols; this.rows = rows; }
  _core = { _renderService: {}, viewport: {} };
  buffer = {
    active: { type: 'normal', viewportY: 0, baseY: 0, cursorY: 0, length: 0, getLine: () => null },
    onBufferChange: (cb: () => void) => {
      bufferChangeHandlers.push(cb);
      return { dispose() { bufferChangeHandlers = bufferChangeHandlers.filter((h) => h !== cb); } };
    },
  };
  rows = 24;
  cols = 80;
  element = undefined;
}

vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerminal }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: class { fit() {} proposeDimensions() { return { cols: 80, rows: 24 }; } dispose() {} } }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class { onContextLoss() { return { dispose() {} }; } dispose() {} } }));
vi.mock('@xterm/addon-search', () => ({ SearchAddon: class { findNext() { return false; } findPrevious() { return false; } clearDecorations() {} dispose() {} onDidChangeResults() { return { dispose() {} }; } } }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

const isTouch = vi.fn(() => true);
vi.mock('../hooks/useIsTouch', () => ({ useIsTouch: () => isTouch() }));

const { TerminalViewport } = await import('./TerminalViewport');

let sendInput: ReturnType<typeof vi.fn>;
let connectResolvers: Array<(reply: unknown) => void>;

function installServer() {
  connectResolvers = [];
  sendInput = vi.fn().mockResolvedValue({ success: true });
  (window as unknown as { server: unknown }).server = {
    terminal: {
      connect: vi.fn(() => new Promise((resolve) => connectResolvers.push(resolve))),
      disconnect: vi.fn(),
      resize: vi.fn().mockResolvedValue({ success: true }),
      sendInput,
      signalUserInput: vi.fn(),
      clear: vi.fn().mockResolvedValue({ success: true }),
      onOutput: vi.fn(() => () => {}),
      onResized: vi.fn(() => () => {}),
      onStateChanged: vi.fn(() => () => {}),
    },
  };
}

/** Bytes the pane has sent to the PTY so far. */
const pty = () => sendInput.mock.calls.map((c) => c[1]).join('');

const textarea = (): HTMLTextAreaElement =>
  document.querySelector('textarea') as HTMLTextAreaElement;

/** Fire one text-input event the way a browser would: field first, then event. */
function input(inputType: string, data: string | null, value: string): void {
  const ta = textarea();
  ta.value = value;
  ta.dispatchEvent(new InputEvent('input', { inputType, data, bubbles: true, composed: true }));
}

/** One dictation revision: the old hypothesis deleted, the new one inserted. */
function revise(previous: string, next: string): void {
  for (let i = previous.length; i > 0; i--) {
    input('deleteContentBackward', null, previous.slice(0, i - 1));
  }
  input('insertText', next, next);
}

/** Let the bridge's coalescing frame run. */
const settle = () => act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))); });

async function mount() {
  render(<TerminalViewport terminalId="terminal-1" isActive />);
  await waitFor(() => expect(connectResolvers.length).toBeGreaterThan(0));
  await act(async () => { connectResolvers.splice(0).forEach((r) => r({ success: true, outputBuffer: '', state: {} })); });
  await waitFor(() => expect(textarea()).toBeTruthy());
}

beforeEach(() => {
  vi.clearAllMocks();
  isTouch.mockReturnValue(true);
  customKeyHandler = null;
  bufferChangeHandlers = [];
  window.matchMedia = ((query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 800 });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 600 });
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    observe() {} unobserve() {} disconnect() {}
  };
  installServer();
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { server?: unknown }).server;
});

describe('TerminalViewport — soft-keyboard text input', () => {
  it('sends a dictated word once on a touch device', async () => {
    await mount();
    // Dictating "test" on iOS: each revised hypothesis replaces the field.
    // Straight through xterm this reached the PTY as "ttestesttest".
    let previous = '';
    for (const hypothesis of ['t', 'tes', 'test', 'test']) {
      revise(previous, hypothesis);
      previous = hypothesis;
      await settle();
    }
    expect(pty()).toBe('test');
  });

  it('withholds printable keys from xterm so only the bridge sends them', async () => {
    await mount();
    const ev = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
    expect(customKeyHandler?.(ev)).toBe(false);
    // Withheld, not cancelled — the character must still reach the textarea.
    expect(ev.defaultPrevented).toBe(false);
  });

  it('leaves xterm in charge on a device with no touch', async () => {
    isTouch.mockReturnValue(false);
    await mount();
    const ev = new KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true });
    expect(customKeyHandler?.(ev)).toBe(true);

    input('insertText', 'a', 'a');
    await settle();
    expect(pty()).toBe('');
  });

  it("applies the accessory bar's sticky Ctrl to a character the bridge delivers", async () => {
    await mount();
    // Arm Ctrl, then type 'c'. The character never reaches xterm's onData any
    // more, so the transform has to meet it on the bridge's path instead.
    const ctrlButton = document.querySelector('button[aria-label="Ctrl"]') as HTMLButtonElement;
    act(() => { ctrlButton.click(); });
    input('insertText', 'c', 'c');
    await settle();
    expect(pty()).toBe('\x03');
  });

  it('closes the run when the screen switches to an alternate buffer', async () => {
    await mount();
    input('insertText', 'ab', 'ab');
    await settle();
    expect(bufferChangeHandlers.length).toBe(1);
    act(() => { bufferChangeHandlers.forEach((h) => h()); });

    // The line is gone, so emptying the field cannot backspace over "ab".
    input('insertText', 'z', 'z');
    await settle();
    input('deleteContentBackward', null, '');
    await settle();
    expect(pty()).toBe('abz\x7f');
  });
});
