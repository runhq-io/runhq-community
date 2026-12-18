// @vitest-environment jsdom
/**
 * Open-document state: dirty tracking and saving.
 *
 * This is what separates an editor from the read-only review surfaces — losing
 * an edit, or claiming a save landed when it didn't, is real data loss.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { useOpenDocuments, isDirty, isEditable } from './useOpenDocuments';

const reader = (contents: Record<string, string>) =>
  vi.fn(async (path: string) =>
    path in contents
      ? { success: true, content: contents[path] }
      : { success: false, error: 'Not found' },
  );

function setup(contents: Record<string, string> = { '/p/a.ts': 'original\n' }) {
  const readFile = reader(contents);
  const writeFile = vi.fn(async () => ({ success: true }));
  const hook = renderHook(() => useOpenDocuments(readFile, writeFile, `p-${Math.random()}`));
  return { hook, readFile, writeFile };
}

/** Open a file and wait for its read to land. */
async function open(hook: ReturnType<typeof setup>['hook'], path: string) {
  act(() => hook.result.current.open(path));
  await waitFor(() => expect(hook.result.current.docs.get(path)?.status).not.toBe('loading'));
}

describe('useOpenDocuments', () => {
  it('reads a file once and reports it clean', async () => {
    const { hook, readFile } = setup();
    await open(hook, '/p/a.ts');
    const doc = hook.result.current.docs.get('/p/a.ts')!;
    expect(doc.content).toBe('original\n');
    expect(isDirty(doc)).toBe(false);
    // Opening again must not re-read and clobber anything.
    act(() => hook.result.current.open('/p/a.ts'));
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('marks a file dirty once it differs from disk', async () => {
    const { hook } = setup();
    await open(hook, '/p/a.ts');
    act(() => hook.result.current.edit('/p/a.ts', 'changed\n'));
    expect(isDirty(hook.result.current.docs.get('/p/a.ts'))).toBe(true);
    expect(hook.result.current.dirtyPaths()).toEqual(['/p/a.ts']);
  });

  it('is clean again when an edit is typed back to the original', async () => {
    const { hook } = setup();
    await open(hook, '/p/a.ts');
    act(() => hook.result.current.edit('/p/a.ts', 'changed\n'));
    act(() => hook.result.current.edit('/p/a.ts', 'original\n'));
    expect(isDirty(hook.result.current.docs.get('/p/a.ts'))).toBe(false);
  });

  it('writes the file and becomes clean when the save lands', async () => {
    const { hook, writeFile } = setup();
    await open(hook, '/p/a.ts');
    act(() => hook.result.current.edit('/p/a.ts', 'changed\n'));
    await act(async () => {
      await hook.result.current.save('/p/a.ts');
    });
    expect(writeFile).toHaveBeenCalledWith('/p/a.ts', 'changed\n', undefined);
    expect(isDirty(hook.result.current.docs.get('/p/a.ts'))).toBe(false);
  });

  it('STAYS dirty and surfaces the reason when the save fails', async () => {
    const readFile = reader({ '/p/a.ts': 'original\n' });
    const writeFile = vi.fn(async () => ({ success: false, error: 'Permission denied' }));
    const hook = renderHook(() => useOpenDocuments(readFile, writeFile, `p-${Math.random()}`));
    await open(hook, '/p/a.ts');
    act(() => hook.result.current.edit('/p/a.ts', 'changed\n'));
    await act(async () => {
      await hook.result.current.save('/p/a.ts');
    });
    const doc = hook.result.current.docs.get('/p/a.ts')!;
    // Reporting it clean here would tell the user their work was on disk.
    expect(isDirty(doc)).toBe(true);
    expect(doc.error).toBe('Permission denied');
  });

  it('keeps edits made DURING a save dirty, since they were never written', async () => {
    const readFile = reader({ '/p/a.ts': 'original\n' });
    let release: (r: { success: boolean }) => void = () => {};
    const writeFile = vi.fn(() => new Promise<{ success: boolean }>((r) => { release = r; }));
    const hook = renderHook(() => useOpenDocuments(readFile, writeFile, `p-${Math.random()}`));
    await open(hook, '/p/a.ts');

    act(() => hook.result.current.edit('/p/a.ts', 'first\n'));
    let saving: Promise<boolean>;
    act(() => {
      saving = hook.result.current.save('/p/a.ts');
    });
    // The user keeps typing while the write is in flight.
    act(() => hook.result.current.edit('/p/a.ts', 'second\n'));
    await act(async () => {
      release({ success: true });
      await saving!;
    });

    const doc = hook.result.current.docs.get('/p/a.ts')!;
    expect(writeFile).toHaveBeenCalledWith('/p/a.ts', 'first\n', undefined);
    // Only "first" reached disk, so "second" is still unsaved work.
    expect(doc.saved).toBe('first\n');
    expect(doc.content).toBe('second\n');
    expect(isDirty(doc)).toBe(true);
  });

  it('marks a failed read UNREADABLE, never an empty editable document', async () => {
    // An empty editable document over a file we never read means one save
    // truncates the real file to whatever was typed.
    const { hook } = setup({});
    await open(hook, '/p/missing.ts');
    const doc = hook.result.current.docs.get('/p/missing.ts')!;
    expect(doc.status).toBe('unreadable');
    expect(doc.error).toBe('Not found');
    expect(isEditable(doc)).toBe(false);
  });

  it('refuses to edit or save a document that was never read', async () => {
    const readFile = vi.fn(async () => ({ success: false, error: 'Boom' }));
    const writeFile = vi.fn(async () => ({ success: true }));
    const hook = renderHook(() => useOpenDocuments(readFile, writeFile, `p-${Math.random()}`));
    await open(hook, '/p/x.ts');
    act(() => hook.result.current.edit('/p/x.ts', 'typed into the void\n'));
    expect(hook.result.current.docs.get('/p/x.ts')!.content).toBe('');
    await act(async () => {
      await hook.result.current.save('/p/x.ts');
    });
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('marks a BINARY file unreadable-for-editing rather than showing mojibake', async () => {
    const readFile = vi.fn(async () => ({ success: true, content: '\uFFFD\uFFFD', isBinary: true }));
    const writeFile = vi.fn(async () => ({ success: true }));
    const hook = renderHook(() => useOpenDocuments(readFile, writeFile, `p-${Math.random()}`));
    await open(hook, '/p/logo.png');
    const doc = hook.result.current.docs.get('/p/logo.png')!;
    expect(doc.status).toBe('binary');
    expect(isEditable(doc)).toBe(false);
    await act(async () => {
      await hook.result.current.save('/p/logo.png');
    });
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('sends the hash it read as the write expectation', async () => {
    const readFile = vi.fn(async () => ({ success: true, content: 'a\n', hash: 'H1' }));
    const writeFile = vi.fn(async () => ({ success: true, hash: 'H2' }));
    const hook = renderHook(() => useOpenDocuments(readFile, writeFile, `p-${Math.random()}`));
    await open(hook, '/p/a.ts');
    act(() => hook.result.current.edit('/p/a.ts', 'b\n'));
    await act(async () => {
      await hook.result.current.save('/p/a.ts');
    });
    expect(writeFile).toHaveBeenCalledWith('/p/a.ts', 'b\n', 'H1');
    // The write's new token replaces it, so a second save doesn't false-conflict.
    expect(hook.result.current.docs.get('/p/a.ts')!.savedHash).toBe('H2');
  });

  it('reports a REFUSED save and keeps the edit, then allows a forced overwrite', async () => {
    const readFile = vi.fn(async () => ({ success: true, content: 'a\n', hash: 'H1' }));
    const writeFile = vi
      .fn()
      .mockResolvedValueOnce({ success: false, code: 'stale_write' })
      .mockResolvedValue({ success: true, hash: 'H3' });
    const hook = renderHook(() => useOpenDocuments(readFile, writeFile, `p-${Math.random()}`));
    await open(hook, '/p/a.ts');
    act(() => hook.result.current.edit('/p/a.ts', 'mine\n'));

    await act(async () => {
      await hook.result.current.save('/p/a.ts');
    });
    expect(hook.result.current.isStale('/p/a.ts')).toBe(true);
    expect(isDirty(hook.result.current.docs.get('/p/a.ts'))).toBe(true);

    // Forcing drops the expectation — otherwise the refusal could never clear.
    await act(async () => {
      await hook.result.current.save('/p/a.ts', { force: true });
    });
    expect(writeFile).toHaveBeenLastCalledWith('/p/a.ts', 'mine\n', undefined);
    expect(hook.result.current.isStale('/p/a.ts')).toBe(false);
    expect(isDirty(hook.result.current.docs.get('/p/a.ts'))).toBe(false);
  });

  it('revert re-reads from disk and discards edits', async () => {
    const { hook, readFile } = setup();
    await open(hook, '/p/a.ts');
    act(() => hook.result.current.edit('/p/a.ts', 'changed\n'));
    act(() => hook.result.current.revert('/p/a.ts'));
    await waitFor(() => expect(hook.result.current.docs.get('/p/a.ts')?.content).toBe('original\n'));
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(isDirty(hook.result.current.docs.get('/p/a.ts'))).toBe(false);
  });

  it('close forgets the file', async () => {
    const { hook } = setup();
    await open(hook, '/p/a.ts');
    act(() => hook.result.current.close('/p/a.ts'));
    expect(hook.result.current.docs.has('/p/a.ts')).toBe(false);
    expect(hook.result.current.dirtyPaths()).toEqual([]);
  });

  it('does not save a file that never finished loading', async () => {
    const readFile = vi.fn(() => new Promise<{ success: boolean; content?: string }>(() => {}));
    const writeFile = vi.fn(async () => ({ success: true }));
    const hook = renderHook(() => useOpenDocuments(readFile, writeFile, `p-${Math.random()}`));
    act(() => hook.result.current.open('/p/slow.ts'));
    await act(async () => {
      await hook.result.current.save('/p/slow.ts');
    });
    // Writing here would truncate the file to the empty placeholder content.
    expect(writeFile).not.toHaveBeenCalled();
  });
});

describe('useOpenDocuments — buffers outlive the pane', () => {
  /** A fresh key per test, so remembered buffers can't leak between them. */
  const project = () => `srv-1 proj-${Math.random().toString(36).slice(2)} /p`;

  const disk = (content: string, hash = 'H0') =>
    vi.fn(async () => ({ success: true, content, hash }));

  it('keeps open files and unsaved edits across an unmount', async () => {
    // The bug this exists for: switching projects unmounts the pane, and every
    // unsaved edit used to go with it.
    const id = project();
    const readFile = disk('on disk\n');
    const writeFile = vi.fn(async () => ({ success: true, hash: 'H1' }));
    const first = renderHook(() => useOpenDocuments(readFile, writeFile, id));
    await open(first, '/p/a.ts');
    act(() => first.result.current.edit('/p/a.ts', 'my work\n'));
    first.unmount();

    const second = renderHook(() => useOpenDocuments(readFile, writeFile, id));
    const doc = second.result.current.docs.get('/p/a.ts')!;
    expect(doc.content).toBe('my work\n');
    expect(doc.saved).toBe('on disk\n');
    expect(isDirty(doc)).toBe(true);
    // Unsaved work is never re-read: that would destroy the thing being kept.
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('keeps projects apart, even for the identical path', async () => {
    const a = project();
    const b = project();
    const writeFile = vi.fn(async () => ({ success: true }));
    const first = renderHook(() => useOpenDocuments(disk('A\n'), writeFile, a));
    await open(first, '/p/same.ts');
    act(() => first.result.current.edit('/p/same.ts', 'work in A\n'));
    first.unmount();

    const other = renderHook(() => useOpenDocuments(disk('B\n'), writeFile, b));
    await open(other, '/p/same.ts');
    // B must show its OWN file, never A's unsaved work.
    expect(other.result.current.docs.get('/p/same.ts')!.content).toBe('B\n');
  });

  it('forgets a file that was closed', async () => {
    const id = project();
    const writeFile = vi.fn(async () => ({ success: true }));
    const first = renderHook(() => useOpenDocuments(disk('on disk\n'), writeFile, id));
    await open(first, '/p/a.ts');
    act(() => first.result.current.edit('/p/a.ts', 'my work\n'));
    act(() => first.result.current.close('/p/a.ts'));
    first.unmount();

    const second = renderHook(() => useOpenDocuments(disk('on disk\n'), writeFile, id));
    expect(second.result.current.docs.has('/p/a.ts')).toBe(false);
  });

  it('remembers a saved file as clean', async () => {
    const id = project();
    const first = renderHook(() =>
      useOpenDocuments(disk('on disk\n'), vi.fn(async () => ({ success: true, hash: 'H1' })), id),
    );
    await open(first, '/p/a.ts');
    act(() => first.result.current.edit('/p/a.ts', 'my work\n'));
    await act(async () => {
      await first.result.current.save('/p/a.ts');
    });
    first.unmount();

    const second = renderHook(() =>
      useOpenDocuments(disk('my work\n'), vi.fn(async () => ({ success: true })), id),
    );
    expect(isDirty(second.result.current.docs.get('/p/a.ts'))).toBe(false);
  });

  it('RE-READS a clean buffer on remount, rather than showing a stale snapshot', async () => {
    // The agents write to these same files. A buffer with no unsaved work in it
    // is just a cached copy, and presenting it as the file's current content is
    // a lie the user has no way to detect.
    const id = project();
    const writeFile = vi.fn(async () => ({ success: true }));
    const first = renderHook(() => useOpenDocuments(disk('before\n'), writeFile, id));
    await open(first, '/p/a.ts');
    first.unmount();

    const second = renderHook(() => useOpenDocuments(disk('an agent rewrote this\n'), writeFile, id));
    await waitFor(() =>
      expect(second.result.current.docs.get('/p/a.ts')?.content).toBe('an agent rewrote this\n'),
    );
    expect(isDirty(second.result.current.docs.get('/p/a.ts'))).toBe(false);
  });

  it('recovers a file left mid-READ, instead of spinning forever', async () => {
    // Unmounting kills the pane that owns the in-flight read, so its reply never
    // lands. A remembered `loading` document with nobody reading for it used to
    // be a permanent spinner: `open()` saw the path and refused to re-read.
    const id = project();
    const writeFile = vi.fn(async () => ({ success: true }));
    let release: (r: { success: boolean; content?: string }) => void = () => {};
    const stalled = vi.fn(
      () => new Promise<{ success: boolean; content?: string }>((r) => { release = r; }),
    );
    const first = renderHook(() => useOpenDocuments(stalled, writeFile, id));
    act(() => first.result.current.open('/p/slow.ts'));
    expect(first.result.current.docs.get('/p/slow.ts')!.status).toBe('loading');
    first.unmount();
    await act(async () => { release({ success: true, content: 'never seen\n' }); });

    const second = renderHook(() => useOpenDocuments(disk('from disk\n'), writeFile, id));
    await waitFor(() =>
      expect(second.result.current.docs.get('/p/slow.ts')?.status).toBe('ready'),
    );
    expect(second.result.current.docs.get('/p/slow.ts')!.content).toBe('from disk\n');
  });

  it('leaves a file interrupted mid-SAVE dirty and SAVEABLE, not stuck saving', async () => {
    // A remembered `saving` document is unsaveable: the toolbar disables Save
    // while a write is in flight, and the write that set it is gone.
    const id = project();
    let release: (r: { success: boolean; hash?: string }) => void = () => {};
    const stalledWrite = vi.fn(
      () => new Promise<{ success: boolean; hash?: string }>((r) => { release = r; }),
    );
    const first = renderHook(() => useOpenDocuments(disk('on disk\n'), stalledWrite, id));
    await open(first, '/p/a.ts');
    act(() => first.result.current.edit('/p/a.ts', 'my work\n'));
    act(() => { void first.result.current.save('/p/a.ts'); });
    expect(first.result.current.docs.get('/p/a.ts')!.status).toBe('saving');
    first.unmount();
    await act(async () => { release({ success: true, hash: 'H9' }); });

    const writeFile = vi.fn(async () => ({ success: true, hash: 'H2' }));
    const second = renderHook(() => useOpenDocuments(disk('on disk\n'), writeFile, id));
    const doc = second.result.current.docs.get('/p/a.ts')!;
    expect(doc.status).toBe('error');
    expect(doc.error).toMatch(/interrupted/i);
    expect(doc.content).toBe('my work\n');
    expect(isDirty(doc)).toBe(true);
    // And saving it again actually works.
    await act(async () => {
      await second.result.current.save('/p/a.ts');
    });
    expect(writeFile).toHaveBeenCalledWith('/p/a.ts', 'my work\n', 'H0');
    expect(isDirty(second.result.current.docs.get('/p/a.ts'))).toBe(false);
  });
});

describe('useOpenDocuments — replies for work the user abandoned', () => {
  const project = () => `srv-1 proj-${Math.random().toString(36).slice(2)} /p`;

  it('a read landing after the tab was closed does not resurrect the document', async () => {
    const id = project();
    let release: (r: { success: boolean; content?: string }) => void = () => {};
    const readFile = vi.fn(
      () => new Promise<{ success: boolean; content?: string }>((r) => { release = r; }),
    );
    const hook = renderHook(() => useOpenDocuments(readFile, vi.fn(async () => ({ success: true })), id));
    act(() => hook.result.current.open('/p/a.ts'));
    act(() => hook.result.current.close('/p/a.ts'));
    await act(async () => { release({ success: true, content: 'hello\n' }); });
    // Coming back would leave a document with no tab pointing at it — invisible,
    // and enough to make `open()` skip a fresh read next time.
    expect(hook.result.current.docs.has('/p/a.ts')).toBe(false);
  });

  it('a slow read does not overwrite the document a later read already filled', async () => {
    const id = project();
    const replies: Array<(r: { success: boolean; content?: string }) => void> = [];
    const readFile = vi.fn(
      () => new Promise<{ success: boolean; content?: string }>((r) => { replies.push(r); }),
    );
    const hook = renderHook(() => useOpenDocuments(readFile, vi.fn(async () => ({ success: true })), id));
    act(() => hook.result.current.open('/p/a.ts'));
    act(() => hook.result.current.close('/p/a.ts'));
    act(() => hook.result.current.open('/p/a.ts'));
    // The reopened read answers first, with what is on disk NOW.
    await act(async () => { replies[1]({ success: true, content: 'current\n' }); });
    // Then the abandoned first read answers, with what was there before.
    await act(async () => { replies[0]({ success: true, content: 'stale\n' }); });
    expect(hook.result.current.docs.get('/p/a.ts')!.content).toBe('current\n');
  });

  it('a save landing after the file was reverted does not stamp its outcome on the new content', async () => {
    const id = project();
    const readFile = vi
      .fn()
      .mockResolvedValueOnce({ success: true, content: 'v1\n', hash: 'H1' })
      .mockResolvedValue({ success: true, content: 'v2\n', hash: 'H2' });
    let release: (r: { success: boolean; hash?: string; code?: string }) => void = () => {};
    const writeFile = vi.fn(
      () => new Promise<{ success: boolean; hash?: string; code?: string }>((r) => { release = r; }),
    );
    const hook = renderHook(() => useOpenDocuments(readFile, writeFile, id));
    await open(hook, '/p/a.ts');
    act(() => hook.result.current.edit('/p/a.ts', 'mine\n'));
    act(() => { void hook.result.current.save('/p/a.ts'); });
    // The user gives up on the save and re-reads from disk instead.
    act(() => hook.result.current.revert('/p/a.ts'));
    await waitFor(() => expect(hook.result.current.docs.get('/p/a.ts')?.content).toBe('v2\n'));
    await act(async () => { release({ success: true, hash: 'H1' }); });

    const doc = hook.result.current.docs.get('/p/a.ts')!;
    // Applying the save's result here would record 'mine' as the baseline of a
    // document now showing 'v2', and hand back the superseded hash.
    expect(doc.content).toBe('v2\n');
    expect(doc.saved).toBe('v2\n');
    expect(doc.savedHash).toBe('H2');
    expect(isDirty(doc)).toBe(false);
  });
});
