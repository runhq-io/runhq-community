// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import type { TodoAttachment } from '@runhq/server-protocol';
import { useAttachmentUploads, type AttachmentUploader } from './useAttachmentUploads';

const file = (name: string) => new File(['x'], name, { type: 'image/png' });
const stored = (name: string): TodoAttachment => ({ filename: `stored-${name}`, mimeType: 'image/png' });

/** An uploader whose calls stay in flight until the test settles them, in order. */
function manualUploader() {
  const calls: { name: string; settle: (att: TodoAttachment | null) => void; fail: (err: Error) => void }[] = [];
  const upload = vi.fn<Parameters<AttachmentUploader>, ReturnType<AttachmentUploader>>(
    (f) => new Promise((resolve, reject) => {
      calls.push({ name: f.name, settle: resolve, fail: reject });
    }),
  );
  return { upload, calls };
}

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe('useAttachmentUploads', () => {
  it('uploads a batch one file at a time, appending each as it lands', async () => {
    const { upload, calls } = manualUploader();
    const { result } = renderHook(() => useAttachmentUploads(upload));

    act(() => result.current.enqueue([file('a.png'), file('b.png')]));
    expect(result.current.uploading).toBe(true);
    expect(result.current.pending.map((p) => p.file.name)).toEqual(['a.png', 'b.png']);
    await waitFor(() => expect(calls).toHaveLength(1)); // b waits for a
    expect(result.current.pending.map((p) => p.started)).toEqual([true, false]);

    await act(async () => calls[0].settle(stored('a.png')));
    expect(result.current.attachments).toEqual([stored('a.png')]);
    expect(result.current.pending.map((p) => p.file.name)).toEqual(['b.png']);
    await waitFor(() => expect(calls).toHaveLength(2));

    await act(async () => calls[1].settle(stored('b.png')));
    expect(result.current.attachments).toEqual([stored('a.png'), stored('b.png')]);
    expect(result.current.uploading).toBe(false);
  });

  it('queues a paste made during a running batch behind it instead of racing it', async () => {
    const { upload, calls } = manualUploader();
    const { result } = renderHook(() => useAttachmentUploads(upload));

    act(() => result.current.enqueue([file('a.png')]));
    act(() => result.current.enqueue([file('pasted.png')]));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(result.current.pending).toHaveLength(2);

    await act(async () => calls[0].settle(stored('a.png')));
    // The first batch finishing does not end "uploading" while the paste is queued.
    expect(result.current.uploading).toBe(true);
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => calls[1].settle(stored('pasted.png')));
    expect(result.current.attachments).toEqual([stored('a.png'), stored('pasted.png')]);
    expect(result.current.uploading).toBe(false);
  });

  it('names the files that failed or threw, and carries on with the rest', async () => {
    const { upload, calls } = manualUploader();
    const { result } = renderHook(() => useAttachmentUploads(upload));

    act(() => result.current.enqueue([file('a.png'), file('b.png'), file('c.png')]));
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => calls[0].settle(null));
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => calls[1].fail(new Error('unreadable')));
    await waitFor(() => expect(calls).toHaveLength(3));
    await act(async () => calls[2].settle(stored('c.png')));

    expect(result.current.attachments).toEqual([stored('c.png')]);
    expect(result.current.failed).toEqual(['a.png', 'b.png']);
    expect(result.current.uploading).toBe(false);
  });

  it('starts a fresh failure report with the next pick', async () => {
    const { upload, calls } = manualUploader();
    const { result } = renderHook(() => useAttachmentUploads(upload));

    act(() => result.current.enqueue([file('a.png')]));
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => calls[0].settle(null));
    expect(result.current.failed).toEqual(['a.png']);

    act(() => result.current.enqueue([file('b.png')]));
    expect(result.current.failed).toEqual([]);
  });

  it('keeps a removal made while the batch is still uploading', async () => {
    const { upload, calls } = manualUploader();
    const { result } = renderHook(() => useAttachmentUploads(upload));

    act(() => result.current.enqueue([file('a.png'), file('b.png')]));
    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => calls[0].settle(stored('a.png')));
    act(() => result.current.setAttachments([]));
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => calls[1].settle(stored('b.png')));

    expect(result.current.attachments).toEqual([stored('b.png')]);
  });

  it('abandons the queue when the composer unmounts', async () => {
    const { upload, calls } = manualUploader();
    const { result, unmount } = renderHook(() => useAttachmentUploads(upload));

    act(() => result.current.enqueue([file('a.png'), file('b.png')]));
    await waitFor(() => expect(calls).toHaveLength(1));
    unmount();
    await act(async () => calls[0].settle(stored('a.png')));
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    expect(upload).toHaveBeenCalledTimes(1);
  });
  it("reports each file's own progress while it uploads", async () => {
    const progress: ((pct: number) => void)[] = [];
    const upload = vi.fn<Parameters<AttachmentUploader>, ReturnType<AttachmentUploader>>(
      (_f, onProgress) => new Promise(() => { progress.push(onProgress); }),
    );
    const { result } = renderHook(() => useAttachmentUploads(upload));

    act(() => result.current.enqueue([file('a.png'), file('b.png')]));
    await waitFor(() => expect(progress).toHaveLength(1));
    act(() => progress[0](55));
    expect(result.current.pending.map((p) => p.progress)).toEqual([55, 0]);
  });

  it('skips a queued file cancelled before its turn', async () => {
    const { upload, calls } = manualUploader();
    const { result } = renderHook(() => useAttachmentUploads(upload));

    act(() => result.current.enqueue([file('a.png'), file('b.png'), file('c.png')]));
    await waitFor(() => expect(calls).toHaveLength(1));
    act(() => result.current.cancel(result.current.pending[1].id));
    expect(result.current.pending.map((p) => p.file.name)).toEqual(['a.png', 'c.png']);

    await act(async () => calls[0].settle(stored('a.png')));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1].name).toBe('c.png');
    await act(async () => calls[1].settle(stored('c.png')));
    expect(result.current.attachments).toEqual([stored('a.png'), stored('c.png')]);
    expect(result.current.uploading).toBe(false);
  });

  it('discards an upload cancelled mid-flight instead of attaching it', async () => {
    const { upload, calls } = manualUploader();
    const { result } = renderHook(() => useAttachmentUploads(upload));

    act(() => result.current.enqueue([file('a.png')]));
    await waitFor(() => expect(calls).toHaveLength(1));
    act(() => result.current.cancel(result.current.pending[0].id));
    expect(result.current.uploading).toBe(false);
    await act(async () => calls[0].settle(stored('a.png')));

    expect(result.current.attachments).toEqual([]);
    expect(result.current.failed).toEqual([]);
  });
});
