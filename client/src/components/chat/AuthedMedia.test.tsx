// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import React from 'react';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';
import {
  parseAgentRawFileUrl,
  parseTodoUploadUrl,
  AuthedImage,
  AuthedAudio,
  __resetAuthedMediaCacheForTest,
} from './AuthedMedia';

const RAW_URL =
  'http://localhost:46617/api/agents/job_abc123/files/raw?path=uploads%2Fpasted-image-1.png';

const TODO_UPLOAD_URL =
  'http://localhost:46617/api/todos/uploads/img-1782398813058-abc.png';

describe('parseAgentRawFileUrl', () => {
  it('parses agentId and decoded path from a files/raw URL', () => {
    expect(parseAgentRawFileUrl(RAW_URL)).toEqual({
      agentId: 'job_abc123',
      path: 'uploads/pasted-image-1.png',
    });
  });

  it('returns null for blob:, data:, and unrelated URLs', () => {
    expect(parseAgentRawFileUrl('blob:http://localhost/xyz')).toBeNull();
    expect(parseAgentRawFileUrl('data:image/png;base64,AAAA')).toBeNull();
    expect(parseAgentRawFileUrl('https://example.com/cat.png')).toBeNull();
    expect(parseAgentRawFileUrl('http://localhost:46617/api/agents/job_abc/files/list?path=x')).toBeNull();
  });

  it('returns null when the path query param is missing', () => {
    expect(parseAgentRawFileUrl('http://localhost:46617/api/agents/job_abc/files/raw')).toBeNull();
  });
});

describe('parseTodoUploadUrl', () => {
  it('parses the filename from a /api/todos/uploads/:filename URL', () => {
    expect(parseTodoUploadUrl(TODO_UPLOAD_URL)).toBe('img-1782398813058-abc.png');
  });

  it('returns null for blob:, data:, agent files/raw, and unrelated URLs', () => {
    expect(parseTodoUploadUrl('blob:http://localhost/xyz')).toBeNull();
    expect(parseTodoUploadUrl('data:image/png;base64,AAAA')).toBeNull();
    expect(parseTodoUploadUrl(RAW_URL)).toBeNull();
    expect(parseTodoUploadUrl('https://example.com/cat.png')).toBeNull();
  });
});

describe('AuthedImage / AuthedAudio', () => {
  let readAgentFileRaw: ReturnType<typeof vi.fn>;
  let fetchImageBlob: ReturnType<typeof vi.fn>;
  const originalCreateObjectURL = URL.createObjectURL;

  beforeEach(() => {
    __resetAuthedMediaCacheForTest();
    readAgentFileRaw = vi.fn().mockResolvedValue({
      success: true,
      blob: new Blob(['png'], { type: 'image/png' }),
    });
    // fetchImageBlob already returns a ready-to-use blob URL string (it calls
    // URL.createObjectURL internally), unlike readAgentFileRaw which returns a Blob.
    fetchImageBlob = vi.fn().mockResolvedValue('blob:http://localhost/todo-resolved');
    (window as any).server = { files: { readAgentFileRaw }, todos: { fetchImageBlob } };
    URL.createObjectURL = vi.fn(() => 'blob:http://localhost/resolved-1');
  });

  afterEach(() => {
    cleanup();
    delete (window as any).server;
    URL.createObjectURL = originalCreateObjectURL;
    __resetAuthedMediaCacheForTest();
  });

  it('fetches authed media through readAgentFileRaw and renders a blob URL', async () => {
    await act(async () => {
      render(<AuthedImage src={RAW_URL} alt="Attached image" />);
    });

    expect(readAgentFileRaw).toHaveBeenCalledWith('job_abc123', 'uploads/pasted-image-1.png');
    const img = screen.getByAltText('Attached image') as HTMLImageElement;
    expect(img.src).toBe('blob:http://localhost/resolved-1');
  });

  it('renders non-authed sources directly without fetching', async () => {
    await act(async () => {
      render(<AuthedImage src="blob:http://localhost/optimistic" alt="Attached image" />);
    });

    expect(readAgentFileRaw).not.toHaveBeenCalled();
    expect(fetchImageBlob).not.toHaveBeenCalled();
    const img = screen.getByAltText('Attached image') as HTMLImageElement;
    expect(img.src).toBe('blob:http://localhost/optimistic');
  });

  // Regression: task-attachment gallery images (/api/todos/uploads/:filename)
  // must be fetched through the machine-routed fetchImageBlob — NOT rendered as
  // a bare <img>, which omits the Fly fly_instance_id routing and gets
  // misdirected to the wrong/cold machine (404 → permanent hide until remount).
  it('fetches /api/todos/uploads images through the machine-routed fetchImageBlob', async () => {
    await act(async () => {
      render(<AuthedImage src={TODO_UPLOAD_URL} alt="Attached image" />);
    });

    expect(fetchImageBlob).toHaveBeenCalledWith({ filename: 'img-1782398813058-abc.png' });
    expect(readAgentFileRaw).not.toHaveBeenCalled();
    const img = screen.getByAltText('Attached image') as HTMLImageElement;
    expect(img.src).toBe('blob:http://localhost/todo-resolved');
  });

  it('renders nothing when the routed todo-upload fetch fails, and retries on a later mount', async () => {
    fetchImageBlob.mockResolvedValueOnce(null);

    const first = render(<AuthedImage src={TODO_UPLOAD_URL} alt="Attached image" />);
    await act(async () => {});
    expect(screen.queryByAltText('Attached image')).toBeNull();
    first.unmount();

    await act(async () => {
      render(<AuthedImage src={TODO_UPLOAD_URL} alt="Attached image" />);
    });

    expect(fetchImageBlob).toHaveBeenCalledTimes(2);
    expect((screen.getByAltText('Attached image') as HTMLImageElement).src).toBe(
      'blob:http://localhost/todo-resolved'
    );
  });

  it('renders nothing when the authed fetch fails (previous hide-on-error behavior)', async () => {
    readAgentFileRaw.mockResolvedValue({ success: false, error: 'Unauthorized' });

    await act(async () => {
      render(<AuthedImage src={RAW_URL} alt="Attached image" />);
    });

    expect(screen.queryByAltText('Attached image')).toBeNull();
    expect(screen.queryByTestId('authed-image-loading')).toBeNull();
  });

  it('shares one fetch across concurrent mounts of the same media', async () => {
    await act(async () => {
      render(
        <>
          <AuthedImage src={RAW_URL} alt="one" />
          <AuthedImage src={RAW_URL} alt="two" />
        </>
      );
    });

    expect(readAgentFileRaw).toHaveBeenCalledTimes(1);
    expect((screen.getByAltText('one') as HTMLImageElement).src).toBe('blob:http://localhost/resolved-1');
    expect((screen.getByAltText('two') as HTMLImageElement).src).toBe('blob:http://localhost/resolved-1');
  });

  it('does not cache failures — a later mount retries the fetch', async () => {
    readAgentFileRaw.mockResolvedValueOnce({ success: false, error: 'Not connected' });

    const first = render(<AuthedImage src={RAW_URL} alt="Attached image" />);
    await act(async () => {});
    expect(screen.queryByAltText('Attached image')).toBeNull();
    first.unmount();

    await act(async () => {
      render(<AuthedImage src={RAW_URL} alt="Attached image" />);
    });

    expect(readAgentFileRaw).toHaveBeenCalledTimes(2);
    expect((screen.getByAltText('Attached image') as HTMLImageElement).src).toBe(
      'blob:http://localhost/resolved-1'
    );
  });

  it('forwards open and context-menu interactions with the RESOLVED src', async () => {
    const onOpen = vi.fn();
    const onContextMenu = vi.fn();
    await act(async () => {
      render(
        <AuthedImage src={RAW_URL} alt="Attached image" onOpen={onOpen} onContextMenu={onContextMenu} />
      );
    });

    const img = screen.getByAltText('Attached image');
    fireEvent.click(img);
    expect(onOpen).toHaveBeenCalledWith('blob:http://localhost/resolved-1');

    fireEvent.contextMenu(img);
    expect(onContextMenu).toHaveBeenCalledTimes(1);
    expect(onContextMenu.mock.calls[0][1]).toBe('blob:http://localhost/resolved-1');
  });

  it('AuthedAudio resolves the same way and renders a playable source', async () => {
    readAgentFileRaw.mockResolvedValue({
      success: true,
      blob: new Blob(['mp3'], { type: 'audio/mpeg' }),
    });
    const AUDIO_URL =
      'http://localhost:46617/api/agents/job_abc123/files/raw?path=uploads%2Fnote.mp3';

    let container: HTMLElement;
    await act(async () => {
      ({ container } = render(<AuthedAudio src={AUDIO_URL} />));
    });

    const audio = container!.querySelector('audio');
    expect(audio).toBeTruthy();
    expect(audio!.src).toBe('blob:http://localhost/resolved-1');
    expect(readAgentFileRaw).toHaveBeenCalledWith('job_abc123', 'uploads/note.mp3');
  });
});
