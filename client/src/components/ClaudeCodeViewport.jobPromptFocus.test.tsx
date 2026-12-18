// @vitest-environment jsdom
/**
 * Switching jobs with Alt+Up/Down puts the cursor in the new job's composer as
 * soon as it can take it (jobPromptFocusStore), so typing can start at once.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, cleanup } from '@testing-library/react';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { useJobStore } from '@runhq/ui';
import { useJobPromptFocusStore } from '../stores/jobPromptFocusStore';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';

beforeEach(() => {
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  useJobPromptFocusStore.setState({ jobId: null });
  (window as unknown as { server: unknown }).server = {
    claudeCode: {
      connect: vi.fn().mockResolvedValue({
        success: true, events: [], claudeSessionId: 'cs-1', cwd: '/proj', resumed: false, kind: 'process', coder: 'claude',
      }),
      send: vi.fn().mockResolvedValue({ success: true }),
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
/** What the Alt+Up/Down handler does: select the job, then ask for its prompt. */
const switchTo = (jobId: string) => {
  useJobStore.getState().selectJob(jobId);
  useJobPromptFocusStore.getState().request(jobId);
};

describe('ClaudeCodeViewport — keyboard job switch focuses the prompt', () => {
  it('focuses the composer once the conversation connects, and takes the request', async () => {
    act(() => switchTo('job-1'));
    renderJob('job-1');
    await waitFor(() => expect(composer().disabled).toBe(false));
    await waitFor(() => expect(document.activeElement).toBe(composer()));
    expect(useJobPromptFocusStore.getState().jobId).toBeNull();
  });

  it('does not focus without a request', async () => {
    act(() => useJobStore.getState().selectJob('job-1'));
    renderJob('job-1');
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(document.activeElement).not.toBe(composer());
  });

  it("leaves another job's request alone", async () => {
    act(() => switchTo('job-2'));
    renderJob('job-1');
    await waitFor(() => expect(composer().disabled).toBe(false));
    expect(document.activeElement).not.toBe(composer());
    expect(useJobPromptFocusStore.getState().jobId).toBe('job-2');
  });

  it('selecting a different job withdraws an untaken request', () => {
    act(() => switchTo('job-1'));
    act(() => useJobStore.getState().selectJob('job-2'));
    expect(useJobPromptFocusStore.getState().jobId).toBeNull();
  });
});
