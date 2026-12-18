// @vitest-environment jsdom
/**
 * Another member's browser job in the chat: the team reads it, only its member instructs it.
 * No composer, so nothing can be sent — but a turn in flight may still be stopped, by anyone who may stop it.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import type { ClaudeStreamEvent } from '@runhq/ui';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { JobAccessContext } from './remoteBrowser/jobAccess';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

let emit: ((data: { instanceId: string; event: ClaudeStreamEvent }) => void) | null;
let claudeCode: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  emit = null;
  claudeCode = {
    connect: vi.fn().mockResolvedValue({ success: true, events: [], claudeSessionId: 'cs-1', cwd: '/proj', resumed: false }),
    send: vi.fn().mockResolvedValue({ success: true }),
    signalUserInput: vi.fn(),
    answerQuestion: vi.fn().mockResolvedValue({ success: true }),
    interrupt: vi.fn().mockResolvedValue({ success: true }),
    disconnect: vi.fn(),
    onEvent: vi.fn().mockImplementation((cb: typeof emit) => {
      emit = cb;
      return () => {};
    }),
  };
  (window as unknown as { server: unknown }).server = { claudeCode };
});

const live = async (event: ClaudeStreamEvent) => {
  await act(async () => {
    emit?.({ instanceId: 'claude-1', event });
  });
};

describe('ClaudeCodeViewport — another member’s browser job', () => {
  it('has no composer, says who instructs it, and still offers Stop while a turn runs', async () => {
    render(
      <JobAccessContext.Provider value={{ readOnly: true, reason: 'browser', memberName: 'Charlie' }}>
        <ClaudeCodeViewport instanceId="claude-1" isActive />
      </JobAccessContext.Provider>,
    );
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());

    const footer = screen.getByTestId('coder-read-only');
    expect(footer.textContent).toContain('only Charlie can instruct it');
    expect(screen.queryByTitle('Send')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();

    await live({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'export the invoices' }] } });
    await live({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Opening' } } });

    fireEvent.click(screen.getByRole('button', { name: 'Stop' }));
    expect(claudeCode.interrupt).toHaveBeenCalledWith('claude-1');
    expect(claudeCode.send).not.toHaveBeenCalled();
  });

  it('reads a job the viewer may only read: no composer, says why, and no Stop (stopping is instructing)', async () => {
    // "See everyone's jobs" opens a teammate's live job; instructing it stays
    // with its own people and members allowed to instruct agents.
    render(
      <JobAccessContext.Provider value={{ readOnly: true, reason: 'reader', memberName: null }}>
        <ClaudeCodeViewport instanceId="claude-1" isActive />
      </JobAccessContext.Provider>,
    );
    await waitFor(() => expect(claudeCode.connect).toHaveBeenCalled());

    expect(screen.getByTestId('coder-read-only').textContent).toContain('You can read this job');
    expect(screen.queryByTitle('Send')).toBeNull();

    await live({ type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: 'fix the carousel' }] } });
    await live({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Looking' } } });
    expect(screen.getByText('fix the carousel')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  });
});
