// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { ClaudeStreamEvent } from '@runhq/ui';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

/** Approvals, rewind, fork and `/btw` in the chat, over a stubbed `window.server.claudeCode`. */

let emit: ((data: { instanceId: string; event: ClaudeStreamEvent }) => void) | null;
let cc: Record<string, ReturnType<typeof vi.fn>>;

const CAPABLE = { success: true, events: [], claudeSessionId: 'cs-1', cwd: '/proj', resumed: true, kind: 'process', capabilities: { branches: true, rewindCode: true, sideQuestions: true } };

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  emit = null;
  cc = {
    connect: vi.fn().mockResolvedValue(CAPABLE),
    send: vi.fn().mockResolvedValue({ success: true }),
    signalUserInput: vi.fn(),
    answerQuestion: vi.fn().mockResolvedValue({ success: true }),
    approve: vi.fn().mockResolvedValue({ success: true }),
    rewind: vi.fn(async (_id: string, o: { dryRun?: boolean }) => (o.dryRun
      ? { success: true, code: { filesChanged: ['/proj/a.txt'], insertions: 1, deletions: 1 } }
      : { success: true, code: { filesChanged: ['/proj/a.txt'], insertions: 1, deletions: 1 }, conversation: true })),
    fork: vi.fn().mockResolvedValue({ success: true, claudeSessionId: 'fork-1' }),
    interrupt: vi.fn().mockResolvedValue({ success: true }),
    disconnect: vi.fn(),
    onEvent: vi.fn((cb: typeof emit) => {
      emit = cb;
      return () => {};
    }),
  };
  (window as unknown as { server: unknown }).server = { claudeCode: cc };
});

const live = async (event: ClaudeStreamEvent) => {
  await act(async () => {
    emit?.({ instanceId: 'claude-1', event });
  });
};

/** As the server announces a Bash call claude 2.1.337 asked about. */
const BASH_ASK: ClaudeStreamEvent = {
  type: 'runhq:ask',
  toolUseId: 'toolu_bash',
  toolName: 'Bash',
  approval: {
    toolName: 'Bash',
    input: { command: 'echo hi > b.txt', description: 'Write hi into b.txt' },
    inputTruncated: false,
    description: 'Write hi into b.txt',
    title: null,
    reason: null,
    blockedPath: null,
    alwaysAllow: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'echo hi *' }], behavior: 'allow', destination: 'localSettings' }],
    oneTap: true,
    defaultToNo: false,
    agentId: null,
  },
};

const said = (uuid: string, text: string): ClaudeStreamEvent => ({ type: 'user', uuid, message: { content: [{ type: 'text', text }] } });
const replied = (id: string, text: string): ClaudeStreamEvent => ({ type: 'assistant', message: { id, content: [{ type: 'text', text }] } });

describe('approvals', () => {
  it('shows the held call with its rule, and Always allow sends that decision', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(cc.connect).toHaveBeenCalled());
    await live(said('u1', 'write hi to b.txt'));
    await live(BASH_ASK);

    const card = screen.getByTestId('claude-approval');
    expect(card.textContent).toContain('echo hi > b.txt');
    expect(card.textContent).toContain('Bash(echo hi *) — this project, for you');
    // Waiting on the person, not working.
    expect(screen.queryByTestId('coder-working')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    });
    expect(cc.approve).toHaveBeenCalledWith('claude-1', 'toolu_bash', 'allowAlways');

    await live({ type: 'runhq:ask_resolved', toolUseId: 'toolu_bash', decision: 'allowAlways' });
    expect(screen.queryByTestId('claude-approval')).toBeNull();
  });

  it('a background subagent’s call stays on screen after the main turn ends, naming the subagent', async () => {
    // job_ExampleJob000003: the main thread finished its turn, the card went
    // with it, and the subagent sat blocked on the call for over an hour.
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(cc.connect).toHaveBeenCalled());
    await live(said('u1', 'finish the pricing work in the background'));
    await live({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'a5', task_type: 'local_agent', description: 'F5: pricing page' }], runhqAt: Date.now() } as ClaudeStreamEvent);
    await live({ ...BASH_ASK, toolUseId: 'toolu_sub', agentId: 'a5', approval: { ...(BASH_ASK.approval as object), agentId: 'a5' } } as ClaudeStreamEvent);
    await live(replied('m1', 'F5 is running.'));
    await live({ type: 'result', subtype: 'success', is_error: false } as ClaudeStreamEvent);

    const card = screen.getByTestId('claude-approval');
    expect(card.textContent).toContain('subagent F5: pricing page');
    expect(screen.getByTestId('background-task-waiting').textContent).toBe('Waiting for you');
    expect(screen.queryByTestId('coder-working')).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Allow' }));
    });
    expect(cc.approve).toHaveBeenCalledWith('claude-1', 'toolu_sub', 'allow');
    await live({ type: 'runhq:ask_resolved', toolUseId: 'toolu_sub', decision: 'allow' });
    expect(screen.queryByTestId('claude-approval')).toBeNull();
    expect(screen.queryByTestId('background-task-waiting')).toBeNull();
  });

  it('what is typed while it waits refuses the call with those words', async () => {
    render(<ClaudeCodeViewport instanceId="claude-1" isActive />);
    await waitFor(() => expect(cc.connect).toHaveBeenCalled());
    await live(BASH_ASK);
    const input = screen.getByLabelText('Message Claude Code');
    expect(input.getAttribute('placeholder')).toBe('Or tell Claude what to do instead');
    fireEvent.change(input, { target: { value: 'write c.txt instead' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(cc.answerQuestion).toHaveBeenCalledWith('claude-1', { toolUseId: 'toolu_bash', response: 'write c.txt instead' });
    expect(cc.send).not.toHaveBeenCalled();
  });
});

describe('rewind and fork', () => {
  it('rewinds the conversation to before a message: confirms with the files, relaunches, gives the words back', async () => {
    const onRestart = vi.fn();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive onRestart={onRestart} onOpenConversation={() => {}} />);
    await waitFor(() => expect(cc.connect).toHaveBeenCalled());
    await live(said('u1', 'edit a.txt'));
    await live(replied('m1', 'DONE'));
    await live({ type: 'result', subtype: 'success', is_error: false });

    await act(async () => {
      fireEvent.click(screen.getByTestId('claude-message-actions'));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: /Rewind to here/ }));
    });
    const dialog = screen.getByTestId('claude-rewind-dialog');
    await waitFor(() => expect(dialog.textContent).toContain('/proj/a.txt'));
    expect(cc.rewind).toHaveBeenCalledWith('claude-1', { userMessageId: 'u1', restore: 'code', dryRun: true });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Rewind' }));
    });
    expect(cc.rewind).toHaveBeenLastCalledWith('claude-1', { userMessageId: 'u1', restore: 'both' });
    expect(onRestart).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement).value).toBe('edit a.txt');
  });

  it('forks from a message into a new conversation opened here', async () => {
    const onOpenConversation = vi.fn();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive onOpenConversation={onOpenConversation} />);
    await waitFor(() => expect(cc.connect).toHaveBeenCalled());
    await live(said('u1', 'first'));
    await live(replied('m1', 'one'));
    await live(said('u2', 'second'));
    await live(replied('m2', 'two'));
    await live({ type: 'result', subtype: 'success', is_error: false });

    await act(async () => {
      fireEvent.click(screen.getAllByTestId('claude-message-actions')[1]);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: /Fork from here/ }));
    });
    expect(cc.fork).toHaveBeenCalledWith('claude-1', 'u2');
    expect(onOpenConversation).toHaveBeenCalledWith('fork-1');
  });

  it('offers neither on a conversation a terminal drives', async () => {
    cc.connect.mockResolvedValue({ ...CAPABLE, kind: 'mirror', capabilities: undefined });
    render(<ClaudeCodeViewport instanceId="claude-1" isActive onOpenConversation={() => {}} />);
    await waitFor(() => expect(cc.connect).toHaveBeenCalled());
    await live(said('u1', 'first'));
    expect(screen.queryByTestId('claude-message-actions')).toBeNull();
  });
});

describe('/btw', () => {
  it('asks on the side, never in the conversation', async () => {
    const onSideQuestion = vi.fn();
    render(<ClaudeCodeViewport instanceId="claude-1" isActive onSideQuestion={onSideQuestion} />);
    await waitFor(() => expect(cc.connect).toHaveBeenCalled());
    const input = screen.getByLabelText('Message Claude Code');
    fireEvent.change(input, { target: { value: '/btw what does foo do?' } });
    await act(async () => {
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(onSideQuestion).toHaveBeenCalledWith('what does foo do?');
    expect(cc.send).not.toHaveBeenCalled();
  });
});
