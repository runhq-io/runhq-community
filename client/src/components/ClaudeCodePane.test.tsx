// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, cleanup } from '@testing-library/react';
import type { ClaudeStreamEvent, TerminalPaneState } from '@runhq/ui';
import { ClaudeCodePane } from './ClaudeCodePane';

/**
 * The chat view of a terminal pane, over a stubbed `window.server`.
 *
 * What matters is honesty about who owns the conversation: a mirror cannot be
 * typed into and says the terminal is driving; taking over is explicit and
 * warns about a step in flight; a terminal that has moved on to another
 * conversation gets neither; the conversation menu refuses what is held
 * elsewhere.
 */

const SID = 'aaaaaaaa-1111-2222-3333-444444444444';
const OTHER = 'bbbbbbbb-1111-2222-3333-444444444444';

let claudeCode: {
  listSessions: ReturnType<typeof vi.fn>;
  connect: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  interrupt: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
  onEvent: ReturnType<typeof vi.fn>;
};

function installServer(options: { sessions?: unknown[]; replay?: ClaudeStreamEvent[]; kind?: 'process' | 'mirror' } = {}) {
  claudeCode = {
    listSessions: vi.fn().mockResolvedValue({ success: true, cwd: '/proj', sessions: options.sessions ?? [] }),
    connect: vi.fn().mockResolvedValue({
      success: true,
      events: options.replay ?? [],
      claudeSessionId: SID,
      cwd: '/proj',
      resumed: true,
      kind: options.kind ?? 'process',
      terminalId: 'terminal-1',
    }),
    send: vi.fn().mockResolvedValue({ success: true }),
    interrupt: vi.fn().mockResolvedValue({ success: true }),
    disconnect: vi.fn(),
    onEvent: vi.fn(() => () => {}),
  };
  (window as unknown as { server: unknown }).server = { claudeCode };
}

const idle: TerminalPaneState = { isRunning: false, currentCommand: null, claude: null, claudeUnidentified: false, codex: null, codexUnidentified: false };
const terminalHolds = (activity: 'idle' | 'working'): TerminalPaneState => ({
  isRunning: true,
  currentCommand: 'claude',
  claude: { claudeSessionId: SID, name: 'task:x', activity },
  claudeUnidentified: false,
  codex: null,
  codexUnidentified: false,
});

function renderPane(overrides: Partial<React.ComponentProps<typeof ClaudeCodePane>> = {}) {
  const props: React.ComponentProps<typeof ClaudeCodePane> = {
    ownerId: 'chan-1',
    terminalId: 'terminal-1',
    attachment: { instanceId: 'claude-1', claudeSessionId: SID, kind: 'process' },
    terminalState: idle,
    pending: false,
    error: null,
    onDismissError: vi.fn(),
    onTakeOver: vi.fn(),
    onHandToTerminal: vi.fn(),
    onStartNew: vi.fn(),
    onResume: vi.fn(),
    onReattach: vi.fn(),
    controlsSlot: document.body,
    ...overrides,
  };
  return { ...render(<ClaudeCodePane {...props} />), props };
}

const conversationsButton = () => screen.getByRole('button', { name: 'Conversations' }) as HTMLButtonElement;

beforeEach(() => {
  vi.clearAllMocks();
  installServer();
});

afterEach(() => cleanup());

describe('ClaudeCodePane', () => {
  it('names the conversation from the listing and shows a composer for a process', async () => {
    installServer({ sessions: [{ sessionId: SID, title: 'Fix the login loop', updatedAt: Date.now(), lastPrompt: null, sizeBytes: 1, cwd: '/proj', gitBranch: null, model: null, createdAt: null }] });
    renderPane();
    // The name is in the button's tooltip, not a strip of its own.
    await waitFor(() => expect(conversationsButton().title).toContain('Fix the login loop'));
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalledWith('claude-1', { paged: true }));
    expect((screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.queryByText(/driving this conversation/)).toBeNull();
    expect(screen.queryByText(/Take over/)).toBeNull();
  });

  it('a mirror cannot be typed into: it says the terminal is driving, and offers to take over', async () => {
    installServer({ kind: 'mirror', replay: [{ type: 'runhq:session', claudeSessionId: SID, cwd: '/proj', resumed: true, kind: 'mirror', terminalId: 'terminal-1' }] });
    const { props } = renderPane({
      attachment: { instanceId: 'claude-1', claudeSessionId: SID, kind: 'mirror' },
      terminalState: terminalHolds('idle'),
    });
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    const box = screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement;
    expect(box.disabled).toBe(true);
    expect(box.placeholder).toMatch(/Take over/);
    expect(screen.getByText(/The terminal is driving this conversation/)).toBeTruthy();
    // Nothing is running, so nothing would be cancelled: no warning.
    expect(screen.queryByText(/cancels the step in progress/)).toBeNull();
    // No process here: the chips that belong to one are not offered dead.
    expect(screen.queryByLabelText(/Permission mode/)).toBeNull();
    expect(screen.queryByLabelText(/^Model:/)).toBeNull();

    fireEvent.click(screen.getByText('Take over here'));
    expect(props.onTakeOver).toHaveBeenCalledTimes(1);
    expect(claudeCode.send).not.toHaveBeenCalled();
  });

  it('warns that taking over cancels a step in flight', async () => {
    // The turn in flight is read from the CONVERSATION (a history marker that
    // says it was mid-turn), not from the terminal's process probe, which
    // reports `unknown` more often than not.
    installServer({
      kind: 'mirror',
      replay: [
        { type: 'runhq:session', claudeSessionId: SID, cwd: '/proj', resumed: true, kind: 'mirror', terminalId: 'terminal-1' },
        { type: 'runhq:history', trimmed: false, inFlight: true },
      ],
    });
    renderPane({
      attachment: { instanceId: 'claude-1', claudeSessionId: SID, kind: 'mirror' },
      terminalState: terminalHolds('working'),
    });
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    expect(await screen.findByText(/Taking over cancels the step in progress/)).toBeTruthy();
    expect(screen.getByText('Take over here')).toBeTruthy();
  });

  it('spins the button while the take-over is in flight', async () => {
    installServer({ kind: 'mirror' });
    renderPane({
      attachment: { instanceId: 'claude-1', claudeSessionId: SID, kind: 'mirror' },
      terminalState: terminalHolds('idle'),
      pending: true,
    });
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    expect(screen.queryByText('Take over here')).toBeNull();
    expect(screen.getByText(/driving this conversation/)).toBeTruthy();
  });

  it('notices when the terminal has let go, and offers to continue here instead', async () => {
    installServer({ kind: 'mirror' });
    const { props } = renderPane({
      attachment: { instanceId: 'claude-1', claudeSessionId: SID, kind: 'mirror' },
      terminalState: idle,
    });
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    expect(screen.getByText(/Claude has exited in the terminal/)).toBeTruthy();
    expect((screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('Continue here'));
    expect(props.onTakeOver).toHaveBeenCalledTimes(1);
  });

  it('shows the full composer once the pane owns the process the take-over made', async () => {
    // Same pane, attachment now a process (the parent swapped it after the
    // server answered): the composer is live and the process's chips are back.
    installServer({ replay: [{ type: 'runhq:session', claudeSessionId: SID, cwd: '/proj', resumed: true, kind: 'process', terminalId: 'terminal-1' }] });
    renderPane({
      attachment: { instanceId: 'claude-2', claudeSessionId: SID, kind: 'process' },
      terminalState: idle,
    });
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalledWith('claude-2', { paged: true }));
    expect((screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement).disabled).toBe(false);
    expect(screen.queryByText(/driving this conversation/)).toBeNull();
    expect(screen.getByLabelText(/Permission mode/)).toBeTruthy();
    expect(screen.getByLabelText(/^Model:/)).toBeTruthy();
  });

  it('offers neither typing nor a take-over for a terminal that has moved on to another conversation', async () => {
    installServer({ kind: 'mirror' });
    renderPane({
      attachment: { instanceId: 'claude-1', claudeSessionId: SID, kind: 'mirror' },
      terminalState: { ...idle, isRunning: true, currentCommand: 'claude', claude: { claudeSessionId: OTHER, name: null, activity: 'idle' } },
    });
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
    expect(screen.queryByLabelText('Message Claude Code')).toBeNull();
    expect(screen.queryByText(/Take over/)).toBeNull();
    expect(screen.getByText(/moved on to another conversation/)).toBeTruthy();
  });

  it('lists conversations in a menu and refuses ones held elsewhere', async () => {
    installServer({
      sessions: [
        { sessionId: SID, title: 'Current one', updatedAt: Date.now(), isJobConversation: true },
        { sessionId: OTHER, title: 'In the terminal', updatedAt: Date.now(), liveTerminalId: 'terminal-2' },
        { sessionId: 'cccccccc-1111-2222-3333-444444444444', title: 'Free to resume', updatedAt: Date.now() },
      ],
    });
    const { props } = renderPane();
    // The job's own conversation is named by its meaning, not its `task:<uuid>` title.
    await waitFor(() => expect(conversationsButton().title).toContain("This job's conversation"));
    const title = conversationsButton();
    await act(async () => {
      fireEvent.click(title);
    });
    expect(screen.getByRole('menu').textContent).toContain("Showing This job's conversation");
    expect(screen.getByText('Current one')).toBeTruthy();
    expect(screen.getByText('· in a terminal')).toBeTruthy();
    expect(screen.getByText("· this job's")).toBeTruthy();
    expect((screen.getByText('In the terminal').closest('button') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByText('Free to resume'));
    });
    expect(props.onResume).toHaveBeenCalledWith('cccccccc-1111-2222-3333-444444444444');

    await act(async () => {
      fireEvent.click(title);
    });
    await act(async () => {
      fireEvent.click(screen.getByText('New conversation'));
    });
    expect(props.onStartNew).toHaveBeenCalledTimes(1);
  });

  it('offers to continue the conversation in the terminal — a process, at a free shell', async () => {
    // Moving the conversation into the shell is a conversation action every
    // viewer shares, so it is a named menu item here — not a side effect of
    // one person's view switch.
    const { props } = renderPane();
    const title = conversationsButton();
    await act(async () => {
      fireEvent.click(title);
    });
    await act(async () => {
      fireEvent.click(screen.getByText('Continue in the terminal'));
    });
    expect(props.onHandToTerminal).toHaveBeenCalledTimes(1);
  });

  it('cannot hand the conversation to a shell that is busy, and never from a mirror', async () => {
    const { unmount } = renderPane({ terminalState: { ...idle, isRunning: true, currentCommand: 'npm' } });
    const title = conversationsButton();
    await act(async () => {
      fireEvent.click(title);
    });
    expect((screen.getByText('Continue in the terminal').closest('button') as HTMLButtonElement).disabled).toBe(true);
    unmount();

    // A mirror has no process to hand over: the terminal already has the conversation.
    installServer({ kind: 'mirror' });
    renderPane({ attachment: { instanceId: 'claude-1', claudeSessionId: SID, kind: 'mirror' }, terminalState: terminalHolds('idle') });
    const mirrorTitle = conversationsButton();
    await act(async () => {
      fireEvent.click(mirrorTitle);
    });
    expect(screen.queryByText('Continue in the terminal')).toBeNull();
  });

  it('shows the parent\'s error and lets it be dismissed', async () => {
    const { props } = renderPane({ error: 'That conversation is already open in another chat or terminal.' });
    expect(screen.getByText(/already open in another chat/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Dismiss'));
    expect(props.onDismissError).toHaveBeenCalled();
    // Let the pane's mount-time session/connect work settle before cleanup so
    // this assertion does not leak React updates into the next test.
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());
  });
});
