// @vitest-environment jsdom
/**
 * A reply written for a job elsewhere — a notification's "Answer" in the RunHQ
 * app, carried as `?reply=` — lands in that job's
 * composer as draft text, focused, and is never sent for the person.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, cleanup } from '@testing-library/react';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { useJobReplyStore } from '@runhq/ui';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

let send: ReturnType<typeof vi.fn>;

beforeEach(() => {
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  useJobReplyStore.setState({ replies: {} });
  send = vi.fn().mockResolvedValue({ success: true });
  (window as unknown as { server: unknown }).server = {
    claudeCode: {
      connect: vi.fn().mockResolvedValue({
        success: true, events: [], claudeSessionId: 'cs-1', cwd: '/proj', resumed: false, kind: 'process', coder: 'claude',
      }),
      send,
      signalUserInput: vi.fn(),
      interrupt: vi.fn().mockResolvedValue({ success: true }),
      disconnect: vi.fn(),
      onEvent: vi.fn(() => () => {}),
    },
  };
});
afterEach(() => cleanup());

const composer = () => screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement;
const renderJob = (jobId: string) =>
  render(<ClaudeCodeViewport instanceId={`inst-${jobId}`} draftKey={`chan-1:term-${jobId}`} jobId={jobId} isActive ownerId="chan-1" />);

describe('ClaudeCodeViewport — a reply handed to the job', () => {
  it('a reply waiting when the job opens becomes the draft, focused, and is not sent', async () => {
    useJobReplyStore.getState().offer('job-1', 'Yes, ship it');
    renderJob('job-1');
    await waitFor(() => expect(composer().value).toBe('Yes, ship it'));
    // Focused once the conversation has connected (it is disabled until then).
    await waitFor(() => expect(composer().disabled).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    expect(useJobReplyStore.getState().replies).toEqual({});
    // It is the composer's draft — the existing mechanism — so it survives a remount.
    cleanup();
    renderJob('job-1');
    expect(composer().value).toBe('Yes, ship it');
    expect(send).not.toHaveBeenCalled();
  });

  it('a reply arriving while the job is open is added after what is already typed', async () => {
    sessionStorage.clear();
    renderJob('job-1');
    act(() => { (composer() as HTMLTextAreaElement).focus(); });
    await act(async () => {
      const { fireEvent } = await import('@testing-library/react');
      fireEvent.change(composer(), { target: { value: 'Draft so far' } });
    });
    act(() => useJobReplyStore.getState().offer('job-1', 'and this'));
    await waitFor(() => expect(composer().value).toBe('Draft so far\n\nand this'));
    expect(send).not.toHaveBeenCalled();
  });

  it("another job's reply is left alone", async () => {
    useJobReplyStore.getState().offer('job-2', 'for the other job');
    renderJob('job-1');
    await waitFor(() => expect(composer()).toBeTruthy());
    expect(composer().value).toBe('');
    expect(useJobReplyStore.getState().replies).toEqual({ 'job-2': 'for the other job' });
  });
});
