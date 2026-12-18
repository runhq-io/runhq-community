// @vitest-environment jsdom
/**
 * The composer's unsent text outlives the view that shows it.
 *
 * Switching to another job unmounts the job's chat (the pane below is the
 * other job's, keyed by its own terminal), and the text typed into the
 * composer lived only in that component's state — so coming back to the job
 * found the composer empty. The draft belongs to the pane the conversation is
 * in, not to one mount of it: it is kept per `draftKey` for the tab, and it
 * leaves only when it is sent. What is attached to the message — a pasted
 * screenshot — is part of the same draft and comes back with the text.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, cleanup } from '@testing-library/react';
import { ClaudeCodeViewport } from './ClaudeCodeViewport';
import { clearMemoryDrafts } from '../hooks/useComposerDraft';
import { IDBFactory } from 'fake-indexeddb';
import { NAMED_SEND } from '../test/namedSend';

// jsdom has no canvas or image decoding; the attachment is what matters here.
vi.mock('../lib/claudeImageAttachment', () => ({
  prepareImageAttachment: vi.fn(async (file: File) => ({ mediaType: file.type, data: `b64-of-${file.name}` })),
}));

let send: ReturnType<typeof vi.fn>;

function installServer() {
  send = vi.fn().mockResolvedValue({ success: true });
  (window as unknown as { server: unknown }).server = {
    claudeCode: {
      connect: vi.fn().mockResolvedValue({
        success: true,
        events: [],
        claudeSessionId: 'cs-1',
        cwd: '/proj',
        resumed: false,
        kind: 'process',
        coder: 'claude',
      }),
      send,
      signalUserInput: vi.fn(),
      answerQuestion: vi.fn().mockResolvedValue({ success: true }),
      interrupt: vi.fn().mockResolvedValue({ success: true }),
      disconnect: vi.fn(),
      onEvent: vi.fn(() => () => {}),
    },
  };
}

function pasteImage(name: string) {
  const file = new File(['png-bytes'], name, { type: 'image/png' });
  fireEvent.paste(composer(), {
    clipboardData: { items: [{ type: 'image/png', getAsFile: () => file }] },
  });
}

const composer = () => screen.getByLabelText('Message Claude Code') as HTMLTextAreaElement;

function renderJob(draftKey: string, instanceId = `inst-${draftKey}`) {
  return render(<ClaudeCodeViewport key={instanceId} instanceId={instanceId} draftKey={draftKey} isActive ownerId="chan-1" />);
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  clearMemoryDrafts();
  globalThis.indexedDB = new IDBFactory();
  installServer();
});
afterEach(() => cleanup());

describe('ClaudeCodeViewport — the composer draft survives a job switch', () => {
  it('gives the text back when the job is shown again', async () => {
    const first = renderJob('term-a');
    fireEvent.change(composer(), { target: { value: 'half a thought' } });
    first.unmount();

    // Another job's chat in its place: its own composer, not this draft.
    const other = renderJob('term-b');
    expect(composer().value).toBe('');
    other.unmount();

    renderJob('term-a');
    expect(composer().value).toBe('half a thought');
  });

  it('keeps the draft across a new process for the same pane', async () => {
    const first = renderJob('term-a', 'inst-1');
    fireEvent.change(composer(), { target: { value: 'kept' } });
    first.unmount();
    renderJob('term-a', 'inst-2');
    expect(composer().value).toBe('kept');
  });

  it('forgets the draft once it is sent', async () => {
    const first = renderJob('term-a');
    await waitFor(() => expect(composer().disabled).toBe(false));
    fireEvent.change(composer(), { target: { value: 'go' } });
    fireEvent.keyDown(composer(), { key: 'Enter' });
    await waitFor(() => expect(send).toHaveBeenCalledWith('inst-term-a', 'go', NAMED_SEND));
    first.unmount();
    renderJob('term-a');
    expect(composer().value).toBe('');
  });

  it('gives an attached picture back too, not only the text', async () => {
    const first = renderJob('term-a');
    fireEvent.change(composer(), { target: { value: 'about this' } });
    pasteImage('shot.png');
    await screen.findByLabelText('Remove shot.png');
    first.unmount();

    const other = renderJob('term-b');
    expect(screen.queryByLabelText('Remove shot.png')).toBeNull();
    other.unmount();

    renderJob('term-a');
    expect(composer().value).toBe('about this');
    expect(screen.getByLabelText('Remove shot.png')).toBeTruthy();
  });

  it('keeps a picture whose bytes do not fit in session storage for the life of the page', async () => {
    // A couple of screenshots can outgrow the ~5 MB sessionStorage quota.
    const real = Storage.prototype.setItem;
    const quota = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key.includes('Attachments')) throw new DOMException('full', 'QuotaExceededError');
      real.call(this, key, value);
    });
    try {
      const first = renderJob('term-a');
      pasteImage('big.png');
      await screen.findByLabelText('Remove big.png');
      first.unmount();
      const again = renderJob('term-a');
      expect(screen.getByLabelText('Remove big.png')).toBeTruthy();
      fireEvent.click(screen.getByLabelText('Remove big.png'));
      again.unmount();
      // Removing it lets go of the page's copy too.
      renderJob('term-a');
      expect(screen.queryByLabelText('Remove big.png')).toBeNull();
    } finally {
      quota.mockRestore();
    }
  });

  it('sends the restored picture, then forgets it', async () => {
    const first = renderJob('term-a');
    pasteImage('shot.png');
    await screen.findByLabelText('Remove shot.png');
    first.unmount();

    const again = renderJob('term-a');
    await waitFor(() => expect(composer().disabled).toBe(false));
    fireEvent.keyDown(composer(), { key: 'Enter' });
    await waitFor(() => expect(send).toHaveBeenCalledWith('inst-term-a', [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'b64-of-shot.png' } },
    ], NAMED_SEND));
    again.unmount();
    renderJob('term-a');
    expect(screen.queryByLabelText('Remove shot.png')).toBeNull();
  });
});
