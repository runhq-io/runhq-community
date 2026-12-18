// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { ClaudeStreamEvent } from '@runhq/ui';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

/**
 * What the pane does when a sign-in completes behind its account gate. The
 * panels themselves are stubbed to a single "signed in" button: their own
 * flows are their tests; here only the pane's reaction matters.
 */
vi.mock('./ClaudeLoginPanel', () => ({
  ClaudeLoginPanel: ({ onSignedIn }: { onSignedIn: () => void }) => <button onClick={onSignedIn}>signed in (claude)</button>,
}));
vi.mock('./CodexLoginPanel', () => ({
  CodexLoginPanel: ({ onSignedIn }: { onSignedIn: () => void }) => <button onClick={onSignedIn}>signed in (codex)</button>,
}));

const { ClaudeCodeViewport } = await import('./ClaudeCodeViewport');

function installServer(replay: ClaudeStreamEvent[]) {
  (window as unknown as { server: unknown }).server = {
    claudeCode: {
      connect: vi.fn().mockResolvedValue({ success: true, events: replay, claudeSessionId: '', cwd: '/proj', resumed: false }),
      send: vi.fn().mockResolvedValue({ success: true }),
      signalUserInput: vi.fn(),
      answerQuestion: vi.fn(),
      interrupt: vi.fn(),
      disconnect: vi.fn(),
      onEvent: vi.fn(() => () => {}),
      recheckSignIn: vi.fn().mockResolvedValue({ success: true }),
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
});

describe('ClaudeCodeViewport — signing in from the account gate', () => {
  it('does not restart a Codex session (it is holding the message sent while signed out); it asks the server to re-check the login', async () => {
    installServer([
      { type: 'runhq:session', coder: 'codex', claudeSessionId: '', cwd: '/proj', resumed: false },
      { type: 'runhq:auth_required', message: 'Codex is not signed in on this workspace.' },
      { type: 'runhq:queued', uuid: 'q1', message: { role: 'user', content: [{ type: 'text', text: 'Build a todo app' }] }, timestamp: '2026-09-30T00:00:00Z' },
    ]);
    const onRestart = vi.fn();
    render(<ClaudeCodeViewport instanceId="codex-1" ownerId="ch_1" isActive onRestart={onRestart} />);
    const button = await screen.findByText('signed in (codex)');
    await act(async () => { fireEvent.click(button); });
    expect(onRestart).not.toHaveBeenCalled();
    const server = (window as unknown as { server: { claudeCode: { recheckSignIn: ReturnType<typeof vi.fn> } } }).server;
    expect(server.claudeCode.recheckSignIn).toHaveBeenCalledWith('codex-1');
  });

  it('restarts a Claude process, which died at the gate', async () => {
    installServer([
      { type: 'runhq:session', coder: 'claude', claudeSessionId: 'cs-1', cwd: '/proj', resumed: false },
      { type: 'runhq:auth_required', message: 'Claude Code is not logged in.' },
      { type: 'runhq:exited', code: 1 },
    ]);
    const onRestart = vi.fn();
    render(<ClaudeCodeViewport instanceId="claude-1" ownerId="ch_1" isActive onRestart={onRestart} />);
    const button = await screen.findByText('signed in (claude)');
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(onRestart).toHaveBeenCalledTimes(1));
  });
});
