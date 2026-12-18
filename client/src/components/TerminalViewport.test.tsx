// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act, cleanup } from '@testing-library/react';
import { useCoderPaneControlStore } from '@runhq/ui';
import type { CoderChatProps } from './TerminalViewport';

/**
 * The coder pane's opening view — the one thing this component decides that a
 * person notices immediately.
 *
 * The pane must never paint a view it is about to replace: opening the chat is
 * not cosmetic (it mirrors or spawns a real Claude process), so the answer
 * takes a round trip, and painting the terminal meanwhile is exactly the
 * "starts in the terminal, then switches" flicker this covers. Until the
 * answer is in, the pane shows neither view.
 *
 * xterm is stubbed: it needs a canvas jsdom does not have, and nothing here is
 * about the terminal's rendering. Everything else — the effect that asks for
 * the chat, and what the menu is told meanwhile — is the real component.
 */

class FakeTerminal {
  // xterm's live options bag — the viewport re-themes through it.
  options: Record<string, unknown>;
  /** The most recently constructed terminal. */
  static last: FakeTerminal | null = null;
  constructor(options: Record<string, unknown> = {}) {
    this.options = { ...options };
    FakeTerminal.last = this;
  }
  onData() { return { dispose() {} }; }
  onBinary() { return { dispose() {} }; }
  onResize() { return { dispose() {} }; }
  onScroll() { return { dispose() {} }; }
  onKey() { return { dispose() {} }; }
  onSelectionChange() { return { dispose() {} }; }
  attachCustomKeyEventHandler() {}
  loadAddon(addon: { activate?: (terminal: FakeTerminal) => void }) { addon.activate?.(this); }
  open() {}
  /** What was written and in what order, with the size at the time. */
  static writes: Array<{ data: string; cols: number; rows: number }> = [];
  static calls: string[] = [];
  /** Held write callbacks, when a test wants the snapshot write to be "still parsing". */
  static holdWrites = false;
  static heldCallbacks: Array<() => void> = [];
  write(data: string, cb?: () => void) {
    FakeTerminal.writes.push({ data, cols: this.cols, rows: this.rows });
    FakeTerminal.calls.push(`write:${data}`);
    if (cb) { if (FakeTerminal.holdWrites) FakeTerminal.heldCallbacks.push(cb); else cb(); }
  }
  clear() { FakeTerminal.calls.push('clear'); }
  reset() { FakeTerminal.calls.push('reset'); }
  focus() {}
  dispose() {}
  registerDecoration() { return null; }
  scrollToBottom() {}
  resize(cols: number, rows: number) { this.cols = cols; this.rows = rows; FakeTerminal.calls.push(`resize:${cols}x${rows}`); }
  /** The pane polls this to know xterm has a renderer; a stub is ready at once. */
  _core = { _renderService: {}, viewport: {} };
  buffer = { active: { viewportY: 0, baseY: 0, cursorY: 0, length: 0, getLine: () => null } };
  rows = 24;
  cols = 80;
  element = undefined;
  textarea = undefined;
}

vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerminal }));
/** xterm's FitAddon, behaving like the real one: `proposeDimensions()` is what
 *  the box fits, and `fit()` resizes the terminal to it. */
class FakeFit {
  /** What the container fits; `undefined` is what the real addon answers
   *  while the renderer has no cell metrics yet (and `fit()` then does nothing). */
  static proposal: { cols: number; rows: number } | undefined = { cols: 80, rows: 24 };
  /** How many times the pane has measured its box. */
  static measures = 0;
  private terminal: FakeTerminal | null = null;
  activate(terminal: FakeTerminal) { this.terminal = terminal; }
  fit() {
    const dims = FakeFit.proposal;
    if (!dims || !this.terminal) return;
    if (this.terminal.cols !== dims.cols || this.terminal.rows !== dims.rows) this.terminal.resize(dims.cols, dims.rows);
  }
  proposeDimensions() { FakeFit.measures++; return FakeFit.proposal; }
  dispose() {}
}
vi.mock('@xterm/addon-fit', () => ({ FitAddon: FakeFit }));
vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: class { onContextLoss() { return { dispose() {} }; } dispose() {} } }));
vi.mock('@xterm/addon-search', () => ({ SearchAddon: class { findNext() { return false; } findPrevious() { return false; } clearDecorations() {} dispose() {} onDidChangeResults() { return { dispose() {} }; } } }));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

const { TerminalViewport } = await import('./TerminalViewport');
const { setTheme } = await import('../lib/theme');

const SID = 'aaaaaaaa-1111-2222-3333-444444444444';

/** The terminal has a `claude` running on the job's conversation. */
const runningState = {
  cwd: '/proj',
  isRunning: true,
  currentCommand: 'claude',
  claude: { claudeSessionId: SID, name: 'task:x', activity: 'idle' },
  claudeUnidentified: false,
};

/** Resolvers for the pending `connect` calls — the pane learns the terminal's
 *  state from the connect reply, so holding these open is what holds the pane
 *  in the window this file is about. */
let connectResolvers: Array<(reply: unknown) => void>;
let outputHandlers: Array<(o: unknown) => void>;
let resizedHandlers: Array<(o: unknown) => void>;
/** Every ResizeObserver callback the pane registered — calling one is its box changing size. */
let resizeObservers: Array<() => void>;

function installServer() {
  connectResolvers = [];
  outputHandlers = [];
  resizedHandlers = [];
  (window as unknown as { server: unknown }).server = {
    terminal: {
      connect: vi.fn(() => new Promise((resolve) => connectResolvers.push(resolve))),
      disconnect: vi.fn(),
      resize: vi.fn().mockResolvedValue({ success: true }),
      sendInput: vi.fn().mockResolvedValue({ success: true }),
      signalUserInput: vi.fn(),
      clear: vi.fn().mockResolvedValue({ success: true }),
      onOutput: vi.fn((cb: (o: unknown) => void) => { outputHandlers.push(cb); return () => {}; }),
      onResized: vi.fn((cb: (o: unknown) => void) => { resizedHandlers.push(cb); return () => {}; }),
      onStateChanged: vi.fn(() => () => {}),
    },
  };
}

/** Answer the pane's connect: this is what the terminal is running. */
const terminalSays = (state: unknown) =>
  act(async () => { connectResolvers.splice(0).forEach((r) => r({ success: true, outputBuffer: '', state })); });

/** Wait for the pane to ask, then answer it. */
const terminalConnectsAndSays = async (state: unknown) => {
  await waitFor(() => expect(connectResolvers.length).toBeGreaterThan(0));
  await terminalSays(state);
};

function coderChat(overrides: Partial<CoderChatProps> = {}): CoderChatProps {
  return {
    ownerId: 'chan-1',
    jobId: 'job-1',
    coder: 'claude',
    ownChoice: null,
    launchMode: 'chat',
    onViewChosen: vi.fn(),
    onAutoOpenChat: vi.fn(),
    attachment: null,
    pending: false,
    error: null,
    onDismissError: vi.fn(),
    onOpenChat: vi.fn(),
    onHandToTerminal: vi.fn(),
    onTakeOver: vi.fn(),
    onStartNew: vi.fn(),
    onResume: vi.fn(),
    onReattach: vi.fn(),
    ...overrides,
  };
}

/** The pane as the job's [⋯] menu reads it. */
const paneControl = () => useCoderPaneControlStore.getState().panes['job-1'];
const VIEW_NAMES = { chat: 'Formatted', terminal: 'Terminal', settling: null } as const;
const shownView = () => VIEW_NAMES[paneControl().view];
const pressMenu = (view: 'chat' | 'terminal') => act(async () => { paneControl().show(view); });

beforeEach(() => {
  vi.clearAllMocks();
  useCoderPaneControlStore.setState({ panes: {} });
  // jsdom has no media queries; the touch/mobile hooks ask for one on mount.
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  // jsdom lays nothing out, so every element measures 0x0 and the terminal
  // waits forever for a box to draw into. Give it one.
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 800 });
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 600 });
  // jsdom has no ResizeObserver either; the terminal watches its box for one.
  resizeObservers = [];
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
    constructor(cb: () => void) { resizeObservers.push(cb); }
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  installServer();
  FakeTerminal.last = null;
  FakeFit.proposal = { cols: 80, rows: 24 };
  FakeFit.measures = 0;
  FakeTerminal.writes = [];
  FakeTerminal.calls = [];
  FakeTerminal.holdWrites = false;
  FakeTerminal.heldCallbacks = [];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('TerminalViewport — which view the coder pane opens on', () => {
  const settled = () => expect(paneControl()).toBeTruthy();

  it('paints neither view while the answer is still coming', async () => {
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat()} />);
    await waitFor(settled);
    expect(shownView()).toBeNull();
    expect(screen.getByRole('status', { name: 'Opening this pane' })).toBeTruthy();
    // The menu cannot move a view that has not been decided.
    expect(paneControl().terminalDisabled).toBe(true);
    expect(paneControl().chatDisabled).toBe(true);
  });

  it('draws no switch: the job\'s [⋯] menu is the way to the other view', async () => {
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat({ ownChoice: 'terminal' })} />);
    await waitFor(() => expect(shownView()).toBe('Terminal'));
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('shows the terminal at once on a job this person left on it — nothing to wait for', async () => {
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat({ ownChoice: 'terminal' })} />);
    await waitFor(() => expect(shownView()).toBe('Terminal'));
    expect(screen.queryByRole('status', { name: 'Opening this pane' })).toBeNull();
  });

  it('opens Formatted on a job whose coder runs in the terminal: it mirrors the conversation', async () => {
    const onAutoOpenChat = vi.fn().mockResolvedValue(undefined);
    const props = coderChat({ launchMode: 'terminal', onAutoOpenChat });
    const { rerender } = render(<TerminalViewport terminalId="terminal-1" isActive coderChat={props} />);
    await terminalConnectsAndSays(runningState);
    await waitFor(() => expect(onAutoOpenChat).toHaveBeenCalledWith({ kind: 'watch', claudeSessionId: SID }, expect.anything()));
    const mirror = { instanceId: 'claude-1', claudeSessionId: SID, kind: 'mirror' as const };
    rerender(<TerminalViewport terminalId="terminal-1" isActive coderChat={{ ...props, attachment: mirror }} />);
    await waitFor(() => expect(shownView()).toBe('Formatted'));
  });

  it('stands in with the terminal when nothing opens, and says so to the menu', async () => {
    const onAutoOpenChat = vi.fn().mockResolvedValue(undefined);
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat({ onAutoOpenChat })} />);
    await terminalConnectsAndSays(runningState);
    await waitFor(() => expect(onAutoOpenChat).toHaveBeenCalledWith({ kind: 'watch', claudeSessionId: SID }, expect.anything()));
    // The attempt is over and opened nothing: the pane stops waiting rather
    // than sitting on an empty surface.
    await waitFor(() => expect(shownView()).toBe('Terminal'));
  });

  it('opens on the chat when the job\'s claude is a chat-owned process', async () => {
    // Decided before the terminal has even reported.
    const process = { instanceId: 'claude-1', claudeSessionId: SID, kind: 'process' as const };
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat({ attachment: process })} />);
    await waitFor(() => expect(shownView()).toBe('Formatted'));
    expect(document.querySelector('[data-terminal-id]')).not.toBeNull();
  });

  it('tells a person on the Terminal side that the agent is working in the Formatted view', async () => {
    // Their own choice keeps them on the terminal; the shell is empty, so the
    // header says where the work is instead of showing nothing at all.
    const process = { instanceId: 'claude-1', claudeSessionId: SID, kind: 'process' as const };
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat({ ownChoice: 'terminal', attachment: process })} />);
    await waitFor(() => expect(shownView()).toBe('Terminal'));
    expect(screen.getByText('claude · in Formatted view')).toBeTruthy();
  });

  it('re-asks for the chat when the attachment it was showing has gone', async () => {
    // Someone hands the conversation back to the shell: the attachment this
    // person was looking at is closed, but they still want the chat — and the
    // terminal is now running a claude they can watch. That is a new
    // situation, not a repeat of one that was refused.
    const attachment = { instanceId: 'claude-1', claudeSessionId: SID, kind: 'process' as const };
    const props = coderChat({ ownChoice: 'chat' });
    const { rerender } = render(<TerminalViewport terminalId="terminal-1" isActive coderChat={props} />);
    await terminalConnectsAndSays(runningState);
    await waitFor(() => expect(props.onAutoOpenChat).toHaveBeenCalledTimes(1));
    rerender(<TerminalViewport terminalId="terminal-1" isActive coderChat={{ ...props, attachment }} />);
    await waitFor(() => expect(shownView()).toBe('Formatted'));
    rerender(<TerminalViewport terminalId="terminal-1" isActive coderChat={{ ...props, attachment: null }} />);
    await waitFor(() => expect(props.onAutoOpenChat).toHaveBeenCalledTimes(2));
  });

  it('gives up on a terminal state that never arrives rather than leave a person looking at nothing', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat()} />);
    await waitFor(() => expect(paneControl()).toBeTruthy());
    expect(shownView()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(shownView()).toBe('Terminal');
  });

  it('takes a real answer that arrives after it gave up waiting', async () => {
    // The 5s give-up is a GUESS made because no answer came — not a decision
    // this person made. When the conversation finally shows up in chat, the
    // guess must yield; latching it strands them on the empty shell for good.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const props = coderChat({ launchMode: 'terminal' });
    const { rerender } = render(<TerminalViewport terminalId="terminal-1" isActive coderChat={props} />);
    await waitFor(() => expect(paneControl()).toBeTruthy());
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(shownView()).toBe('Terminal');
    const process = { instanceId: 'claude-1', claudeSessionId: SID, kind: 'process' as const };
    rerender(<TerminalViewport terminalId="terminal-1" isActive coderChat={{ ...props, attachment: process }} />);
    await waitFor(() => expect(shownView()).toBe('Formatted'));
  });

  it('opens a Codex job on Formatted too — both coders have a chat backend', async () => {
    const onAutoOpenChat = vi.fn().mockResolvedValue(undefined);
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat({ coder: 'codex', launchMode: 'terminal', onAutoOpenChat })} />);
    await terminalConnectsAndSays({ ...runningState, claude: null, isRunning: false, currentCommand: null });
    await waitFor(() => expect(onAutoOpenChat).toHaveBeenCalledWith({ kind: 'start' }, expect.anything()));
  });
});

describe('TerminalViewport — the view is this person\'s, the conversation is everyone\'s', () => {
  // The attachment (a chat instance bound to the terminal) is channel state:
  // every client viewing the job sees the same one. Which view a person is
  // looking at is theirs alone. These pin the seam between the two.
  const attachment = { instanceId: 'claude-1', claudeSessionId: SID, kind: 'mirror' as const };

  it('keeps the terminal for a person who chose it while someone else has the chat open', async () => {
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat({ ownChoice: 'terminal', attachment })} />);
    await terminalConnectsAndSays(runningState);
    await waitFor(() => expect(shownView()).toBe('Terminal'));
    // The chat pane (rooted at data-terminal-id) is not mounted for them.
    expect(document.querySelector('[data-terminal-id]')).toBeNull();
  });

  it('never moves a mounted pane when someone else opens a CHAT-OWNED process', async () => {
    // Someone who asked for the terminal keeps it — so this fails if the pane
    // re-derives its view instead of holding it.
    const idleShell = { cwd: '/proj', isRunning: false, currentCommand: null, claude: null, claudeUnidentified: false };
    const process = { instanceId: 'claude-9', claudeSessionId: SID, kind: 'process' as const };
    const props = coderChat({ ownChoice: 'terminal', launchMode: 'terminal' });
    const { rerender } = render(<TerminalViewport terminalId="terminal-1" isActive coderChat={props} />);
    await terminalConnectsAndSays(idleShell);
    await waitFor(() => expect(shownView()).toBe('Terminal'));
    rerender(<TerminalViewport terminalId="terminal-1" isActive coderChat={{ ...props, attachment: process }} />);
    await act(async () => {});
    expect(shownView()).toBe('Terminal');
    expect(document.querySelector('[data-terminal-id]')).toBeNull();
  });

  it('fills the view with a conversation that shows up while the terminal was standing in', async () => {
    // Nothing could be opened, so the terminal stands in for Formatted. Nobody
    // asked for it: once a conversation exists, the job reads like every other.
    const props = coderChat({ launchMode: 'terminal', onAutoOpenChat: vi.fn().mockResolvedValue(undefined) });
    const { rerender } = render(<TerminalViewport terminalId="terminal-1" isActive coderChat={props} />);
    await terminalConnectsAndSays(runningState);
    await waitFor(() => expect(shownView()).toBe('Terminal'));
    rerender(<TerminalViewport terminalId="terminal-1" isActive coderChat={{ ...props, attachment }} />);
    await waitFor(() => expect(shownView()).toBe('Formatted'));
  });

  it('never moves a mounted pane because someone else opened or closed the chat', async () => {
    // On the terminal by choice, with a claude in the PTY. A mirror that another
    // viewer opens — and later closes — is their business.
    const props = coderChat({ ownChoice: 'terminal', launchMode: 'terminal' });
    const { rerender } = render(<TerminalViewport terminalId="terminal-1" isActive coderChat={props} />);
    await terminalConnectsAndSays(runningState);
    await waitFor(() => expect(shownView()).toBe('Terminal'));
    rerender(<TerminalViewport terminalId="terminal-1" isActive coderChat={{ ...props, attachment }} />);
    await act(async () => {});
    expect(shownView()).toBe('Terminal');
    expect(document.querySelector('[data-terminal-id]')).toBeNull();
    rerender(<TerminalViewport terminalId="terminal-1" isActive coderChat={{ ...props, attachment: null }} />);
    await act(async () => {});
    expect(shownView()).toBe('Terminal');
    expect(props.onAutoOpenChat).not.toHaveBeenCalled();
  });

  it('the menu brings the pane forward before moving its view', async () => {
    const onReveal = vi.fn();
    const props = coderChat({ ownChoice: 'chat', attachment, onReveal });
    render(<TerminalViewport terminalId="terminal-1" isActive={false} coderChat={props} />);
    await terminalConnectsAndSays(runningState);
    await waitFor(() => expect(shownView()).toBe('Formatted'));
    await pressMenu('terminal');
    expect(onReveal).toHaveBeenCalledTimes(1);
    expect(props.onViewChosen).toHaveBeenCalledWith('terminal');
  });

  it('leaves the menu when it goes away', async () => {
    const { unmount } = render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat({ ownChoice: 'terminal' })} />);
    await waitFor(() => expect(paneControl()).toBeTruthy());
    unmount();
    expect(paneControl()).toBeUndefined();
  });

  it('switching to Terminal changes only this person\'s view — the shared chat is left alone', async () => {
    const props = coderChat({ ownChoice: 'chat', attachment });
    const { rerender } = render(<TerminalViewport terminalId="terminal-1" isActive coderChat={props} />);
    await terminalConnectsAndSays(runningState);
    await waitFor(() => expect(shownView()).toBe('Formatted'));
    await pressMenu('terminal');
    expect(props.onViewChosen).toHaveBeenCalledWith('terminal');
    expect(props.onHandToTerminal).not.toHaveBeenCalled();
    // The parent records the choice; the attachment is still there for everyone else.
    rerender(<TerminalViewport terminalId="terminal-1" isActive coderChat={{ ...props, ownChoice: 'terminal' }} />);
    await waitFor(() => expect(shownView()).toBe('Terminal'));
  });

  it('switching to Formatted shows the chat that is already open rather than opening another', async () => {
    const props = coderChat({ ownChoice: 'terminal', attachment });
    const { rerender } = render(<TerminalViewport terminalId="terminal-1" isActive coderChat={props} />);
    await terminalConnectsAndSays(runningState);
    await waitFor(() => expect(shownView()).toBe('Terminal'));
    await pressMenu('chat');
    expect(props.onViewChosen).toHaveBeenCalledWith('chat');
    expect(props.onOpenChat).not.toHaveBeenCalled();
    rerender(<TerminalViewport terminalId="terminal-1" isActive coderChat={{ ...props, ownChoice: 'chat' }} />);
    await waitFor(() => expect(shownView()).toBe('Formatted'));
  });

  it('switching to Formatted with nothing attached opens one', async () => {
    const props = coderChat({ ownChoice: 'terminal' });
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={props} />);
    await terminalConnectsAndSays(runningState);
    await waitFor(() => expect(shownView()).toBe('Terminal'));
    await pressMenu('chat');
    expect(props.onViewChosen).toHaveBeenCalledWith('chat');
    expect(props.onOpenChat).toHaveBeenCalledTimes(1);
  });
  /**
   * The reported bug: in a Codex job Formatted could not be chosen while
   * the `codex` TUI ran — the shell's foreground is its node launcher, so the
   * pane read "Free the shell first" — where a Claude job's watched the TUI.
   */
  it('a Codex job\'s Show formatted watches the thread the terminal\'s codex is on', async () => {
    const THREAD = '0e000005-0000-7000-8000-000000000000';
    const codexState = { cwd: '/proj', isRunning: true, currentCommand: 'node', claude: null, claudeUnidentified: false, codex: { pid: 300, threadId: THREAD, cwd: '/proj' }, codexUnidentified: false };
    const props = coderChat({ coder: 'codex', ownChoice: 'terminal' });
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={props} />);
    await terminalConnectsAndSays(codexState);
    await waitFor(() => expect(shownView()).toBe('Terminal'));
    expect(paneControl().chatDisabled).toBe(false);
    await pressMenu('chat');
    expect(props.onOpenChat).toHaveBeenCalledWith({ kind: 'watch', claudeSessionId: THREAD }, expect.objectContaining({ codex: { pid: 300, threadId: THREAD, cwd: '/proj' } }));
    // The pill names the coder, not its launcher.
    expect(screen.queryByText('node')).toBeNull();
  });
});

describe('TerminalViewport — attaching to the session', () => {
  const server = () => (window as unknown as { server: { terminal: Record<string, ReturnType<typeof vi.fn>> } }).server.terminal;
  const open = async () => {
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat({ ownChoice: 'terminal' })} />);
    await waitFor(() => expect(connectResolvers.length).toBeGreaterThan(0));
  };
  /** The connect reply of a server that announces every PTY size in the output stream. */
  const answer = (reply: Record<string, unknown>) =>
    act(async () => { connectResolvers.splice(0).forEach((r) => r({ success: true, state: runningState, announcesResize: true, ...reply })); });
  /** The same from an older server: it announces a PTY size only when several viewers share it. */
  const answerAsOlderServer = (reply: Record<string, unknown>) =>
    act(async () => { connectResolvers.splice(0).forEach((r) => r({ success: true, state: runningState, ...reply })); });
  /** This viewer's box changes size (the debounced ResizeObserver path). */
  const boxBecomes = async (dims: { cols: number; rows: number }) => {
    FakeFit.proposal = dims;
    const before = FakeFit.measures;
    act(() => resizeObservers.forEach((cb) => cb()));
    await waitFor(() => expect(FakeFit.measures).toBeGreaterThan(before));
  };
  const terminalResizes = () => FakeTerminal.calls.filter((c) => c.startsWith('resize:'));
  const emitOutput = (data: string) => act(async () => { outputHandlers.forEach((h) => h({ instanceId: 'terminal-1', data })); });
  const emitResized = (cols: number, rows: number) => act(async () => { resizedHandlers.forEach((h) => h({ instanceId: 'terminal-1', cols, rows })); });

  it('sends its fitted size with the connect, so the PTY is sized for it in the same exchange', async () => {
    await open();
    expect(server().connect).toHaveBeenCalledWith('terminal-1', { cols: 80, rows: 24 });
  });

  it('writes the screen snapshot into a reset terminal, at the size the server drew it', async () => {
    await open();
    await answer({ outputBuffer: 'SCREEN', cols: 80, rows: 24 });
    const reset = FakeTerminal.calls.indexOf('reset');
    const write = FakeTerminal.calls.indexOf('write:SCREEN');
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(write).toBeGreaterThan(reset);
    expect(FakeTerminal.writes).toEqual([{ data: 'SCREEN', cols: 80, rows: 24 }]);
    // The PTY already had this size: nothing to resize, nothing more to send.
    expect(FakeTerminal.calls.filter((c) => c.startsWith('resize:'))).toEqual([]);
    expect(server().resize).not.toHaveBeenCalled();
  });

  it('writes the snapshot at the PTY\'s size and reflows when the server then sizes the PTY for it', async () => {
    await open();
    // The screen was drawn at 192x36; the server sizes the PTY to us (80x24)
    // right after and says so — the same event any other viewer\'s resize sends.
    await answer({ outputBuffer: 'WIDE', cols: 192, rows: 36 });
    expect(FakeTerminal.writes).toEqual([{ data: 'WIDE', cols: 192, rows: 36 }]);
    await emitResized(80, 24);
    expect(FakeTerminal.calls.filter((c) => c.startsWith('resize:'))).toEqual(['resize:192x36', 'resize:80x24']);
    expect(server().resize).not.toHaveBeenCalled();
  });

  /** `document.fonts` whose `ready` the test settles. The pane waits on it
   *  before measuring itself for the server when it activates; the terminal's
   *  own construction (which waits on it too) is let through. */
  const holdFontsAfterInit = () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const measuring = { waiting: false };
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: {
        get ready() {
          if (!FakeTerminal.last) return Promise.resolve();
          measuring.waiting = true;
          return held;
        },
        load: () => Promise.resolve([]),
      },
    });
    return { measuring, release: () => act(async () => { release(); }) };
  };
  afterEach(() => { delete (document as unknown as { fonts?: unknown }).fonts; });

  it('measures itself for the server, never reading back the snapshot\'s size, when it activates between the snapshot and the PTY resize', async () => {
    const fonts = holdFontsAfterInit();
    await open();
    // The activate fit is waiting to measure; the connect reply lands first.
    await waitFor(() => expect(fonts.measuring.waiting).toBe(true));
    await answer({ outputBuffer: 'WIDE', cols: 192, rows: 36 });
    const measured = FakeFit.measures;
    await fonts.release();
    await waitFor(() => expect(FakeFit.measures).toBeGreaterThan(measured));
    // The xterm is at the snapshot's 192x36; this viewer is 80x24, which the
    // connect already carried.
    expect(server().resize).not.toHaveBeenCalled();
  });

  it('tells the server nothing while it cannot measure itself, then its own size once it can', async () => {
    const fonts = holdFontsAfterInit();
    await open();
    await waitFor(() => expect(fonts.measuring.waiting).toBe(true));
    await answer({ outputBuffer: 'WIDE', cols: 192, rows: 36 });
    // The renderer has no cell metrics yet: no fit applies, and the xterm
    // still holds the PTY's size — which is not this viewer's.
    FakeFit.proposal = undefined;
    const measured = FakeFit.measures;
    await fonts.release();
    await waitFor(() => expect(FakeFit.measures).toBeGreaterThan(measured));
    expect(server().resize).not.toHaveBeenCalled();
    FakeFit.proposal = { cols: 100, rows: 30 };
    await waitFor(() => expect(server().resize).toHaveBeenCalledWith('terminal-1', 100, 30));
    expect(server().resize).toHaveBeenCalledTimes(1);
  });

  it('never reports another viewer\'s size as its own when its box changes', async () => {
    // Not the active tab, so the box-change path is the only one measuring.
    render(<TerminalViewport terminalId="terminal-1" isActive={false} coderChat={coderChat({ ownChoice: 'terminal' })} />);
    await waitFor(() => expect(connectResolvers.length).toBeGreaterThan(0));
    await answer({ outputBuffer: '', cols: 80, rows: 24 });
    // A smaller viewer joins: the server shrinks the PTY and every xterm follows.
    await emitResized(60, 20);
    expect(FakeTerminal.calls.filter((c) => c.startsWith('resize:'))).toEqual(['resize:60x20']);
    // This viewer's box changes while its renderer cannot measure: nothing to say.
    FakeFit.proposal = undefined;
    let measured = FakeFit.measures;
    act(() => resizeObservers.forEach((cb) => cb()));
    await waitFor(() => expect(FakeFit.measures).toBeGreaterThan(measured));
    expect(server().resize).not.toHaveBeenCalled();
    // Measurable again: it reports what IT fits, not the PTY's 60x20.
    FakeFit.proposal = { cols: 100, rows: 30 };
    measured = FakeFit.measures;
    act(() => resizeObservers.forEach((cb) => cb()));
    await waitFor(() => expect(FakeFit.measures).toBeGreaterThan(measured));
    expect(server().resize).toHaveBeenCalledWith('terminal-1', 100, 30);
    expect(server().resize).toHaveBeenCalledTimes(1);
  });

  it('sizes its xterm from the PTY alone: a new box is reported, and taken when the server announces it', async () => {
    await open();
    await answer({ outputBuffer: '', cols: 80, rows: 24 });
    await boxBecomes({ cols: 100, rows: 30 });
    await waitFor(() => expect(server().resize).toHaveBeenCalledWith('terminal-1', 100, 30));
    // Bytes still arriving were drawn at 80 columns: the xterm stays there…
    expect(terminalResizes()).toEqual([]);
    // …until the server says, in the output stream, that the PTY has changed.
    await emitResized(100, 30);
    expect(terminalResizes()).toEqual(['resize:100x30']);
  });

  it('never resizes under a snapshot still being written, though it measures itself meanwhile', async () => {
    const fonts = holdFontsAfterInit();
    await open();
    await waitFor(() => expect(fonts.measuring.waiting).toBe(true));
    FakeTerminal.holdWrites = true;
    await answer({ outputBuffer: 'SNAP', cols: 192, rows: 36 });
    const measured = FakeFit.measures;
    await fonts.release(); // the activate path measures mid-snapshot
    await waitFor(() => expect(FakeFit.measures).toBeGreaterThan(measured));
    expect(terminalResizes()).toEqual(['resize:192x36']);
    await emitResized(80, 24);
    FakeTerminal.holdWrites = false;
    await act(async () => { FakeTerminal.heldCallbacks.splice(0).forEach((cb) => cb()); });
    expect(terminalResizes()).toEqual(['resize:192x36', 'resize:80x24']);
    expect(server().resize).not.toHaveBeenCalled();
  });

  describe('against an older server, which announces a PTY size only when several viewers share it', () => {
    it('takes the size it reports: alone, the PTY is that size and nothing will say so', async () => {
      await open();
      await answerAsOlderServer({ outputBuffer: '', cols: 80, rows: 24 });
      await boxBecomes({ cols: 100, rows: 30 });
      await waitFor(() => expect(server().resize).toHaveBeenCalledWith('terminal-1', 100, 30));
      expect(terminalResizes()).toEqual(['resize:100x30']);
    });

    it('follows the announcement that comes when the PTY is shared', async () => {
      await open();
      await answerAsOlderServer({ outputBuffer: '', cols: 80, rows: 24 });
      await boxBecomes({ cols: 100, rows: 30 });
      await waitFor(() => expect(server().resize).toHaveBeenCalledWith('terminal-1', 100, 30));
      // A smaller viewer holds the PTY at 90x20; the server says so after the report.
      await emitResized(90, 20);
      expect(terminalResizes()).toEqual(['resize:100x30', 'resize:90x20']);
    });

    it('takes a size it reported while attaching once the snapshot is written', async () => {
      await open();
      // The box changes before the attach is answered; the activate path reports it.
      FakeFit.proposal = { cols: 100, rows: 30 };
      await waitFor(() => expect(server().resize).toHaveBeenCalledWith('terminal-1', 100, 30));
      await answerAsOlderServer({ outputBuffer: 'SCREEN', cols: 192, rows: 36 });
      expect(terminalResizes()).toEqual(['resize:192x36', 'resize:100x30']);
      expect(FakeTerminal.writes).toEqual([{ data: 'SCREEN', cols: 192, rows: 36 }]);
    });

    it('a server that announces sizes is waited for instead', async () => {
      await open();
      FakeFit.proposal = { cols: 100, rows: 30 };
      await waitFor(() => expect(server().resize).toHaveBeenCalledWith('terminal-1', 100, 30));
      await answer({ outputBuffer: 'SCREEN', cols: 192, rows: 36 });
      expect(terminalResizes()).toEqual(['resize:192x36']);
      await emitResized(100, 30);
      expect(terminalResizes()).toEqual(['resize:192x36', 'resize:100x30']);
    });
  });

  it('holds output and resizes that arrive while the snapshot is still being written, then applies them in order', async () => {
    await open();
    FakeTerminal.holdWrites = true;
    await answer({ outputBuffer: 'SNAP', cols: 192, rows: 36 });
    // Still parsing the snapshot: these must not touch the terminal yet.
    await emitOutput('old-width bytes');
    await emitResized(80, 24);
    await emitOutput('new-width bytes');
    expect(FakeTerminal.calls.filter((c) => c.startsWith('resize:') || c.startsWith('write:'))).toEqual(['resize:192x36', 'write:SNAP']);
    // The snapshot lands: the old-width bytes are written at 192, THEN the
    // terminal follows the PTY to 80x24, THEN the new-width bytes land at 80.
    FakeTerminal.holdWrites = false;
    await act(async () => { FakeTerminal.heldCallbacks.splice(0).forEach((cb) => cb()); });
    await act(async () => { await new Promise((r) => requestAnimationFrame(() => r(null))); });
    expect(FakeTerminal.writes.map((w) => [w.data, w.cols])).toEqual([['SNAP', 192], ['old-width bytes', 192], ['new-width bytes', 80]]);
  });

  it('does not repeat the size the connect already carried when the tab activates', async () => {
    vi.useFakeTimers();
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={coderChat({ ownChoice: 'terminal' })} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(server().connect).toHaveBeenCalledWith('terminal-1', { cols: 80, rows: 24 });
    expect(server().resize).not.toHaveBeenCalled();
  });
});

describe('TerminalViewport — drawn in the app palette', () => {
  const FAMILIES = ['slate', 'blue', 'red', 'green', 'amber', 'purple', 'cyan'];
  const STEPS = ['100', '200', '300', '400', '500', '600', '700', '800', '900'];
  /** Every palette variable the terminal reads, all set to one grey `level`. */
  const setPalette = (level: number) => {
    for (const family of FAMILIES) for (const step of STEPS) {
      document.documentElement.style.setProperty(`--${family}-${step}`, `${level} ${level} ${level}`);
    }
  };
  afterEach(() => {
    act(() => setTheme('dark'));
    document.documentElement.removeAttribute('style');
  });

  it('takes its colours from the palette, and re-reads them when the theme changes', async () => {
    setPalette(16);
    render(<TerminalViewport terminalId="terminal-1" isActive />);
    await terminalConnectsAndSays({ cwd: '/proj', isRunning: false, currentCommand: null });
    await waitFor(() => expect((FakeTerminal.last?.options.theme as { background?: string } | undefined)?.background).toBe('#101010'));
    expect(FakeTerminal.last!.options.minimumContrastRatio).toBe(4.5);

    // A light theme re-points the variables; the canvas has to follow.
    setPalette(240);
    act(() => setTheme('daylight'));
    await waitFor(() => expect((FakeTerminal.last!.options.theme as { background?: string }).background).toBe('#f0f0f0'));
  });
});

describe('TerminalViewport — controls hosted in the job tab bar', () => {
  // A job pane is one bar: the tab bar names the terminal, so the pane puts
  // its activity pill, conversation menu and terminal actions there instead of
  // stacking its own header (and the chat's strip) under it.
  const attachment = { instanceId: 'claude-1', claudeSessionId: SID, kind: 'mirror' as const };

  it('draws its controls into the host bar and no header of its own', async () => {
    const slot = document.createElement('div');
    document.body.appendChild(slot);
    const props = coderChat({ ownChoice: 'chat', attachment });
    render(<TerminalViewport terminalId="terminal-1" isActive coderChat={props} headerSlot={slot} />);
    await terminalConnectsAndSays(runningState);
    await waitFor(() => expect(shownView()).toBe('Formatted'));
    // The chat's conversation menu is an icon in the same row.
    await waitFor(() => expect(slot.querySelector('[aria-label="Conversations"]')).not.toBeNull());
    // The working directory is the terminal tab's tooltip, not a row.
    expect(screen.queryByText('/proj')).toBeNull();
    slot.remove();
  });

  it('shows no controls while hosted but not the active tab', async () => {
    const props = coderChat({ ownChoice: 'terminal', attachment: null });
    render(<TerminalViewport terminalId="terminal-1" isActive={false} coderChat={props} headerSlot={null} />);
    await terminalConnectsAndSays({ ...runningState, isRunning: false, currentCommand: null, claude: null });
    expect(screen.queryByLabelText('Find in terminal')).toBeNull();
  });
});
