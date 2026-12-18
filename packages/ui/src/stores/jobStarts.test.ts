/**
 * jobStarts: the New job dialog closes on Start and hands the start here; the
 * Jobs list shows it ("Starting…", or why it failed with Retry / Edit) until
 * the job exists.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  clearJobStarts,
  dismissJobStart,
  editJobStart,
  retryJobStart,
  startJobInBackground,
  useJobStartsStore,
} from './jobStarts';

const starts = () => Array.from(useJobStartsStore.getState().starts.values());
const flush = () => new Promise((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('jobStarts', () => {
  beforeEach(() => clearJobStarts());

  it('shows the start at once, then drops it and reports the job when it exists', async () => {
    const d = deferred<string>();
    const onStarted = vi.fn();
    startJobInBackground({ projectId: 'p1', title: 'Fix the banner', run: () => d.promise, onStarted });
    expect(starts()).toEqual([expect.objectContaining({ projectId: 'p1', title: 'Fix the banner', state: 'starting', error: null })]);
    d.resolve('job-1');
    await flush();
    expect(starts()).toEqual([]);
    expect(onStarted).toHaveBeenCalledWith('job-1');
  });

  it('a failure stays with its reason; Retry runs the same start again', async () => {
    const run = vi.fn()
      .mockRejectedValueOnce(new Error('Couldn’t start the job.'))
      .mockResolvedValueOnce('job-2');
    const onStarted = vi.fn();
    const key = startJobInBackground({ projectId: 'p1', title: 't', run, onStarted });
    await flush();
    expect(starts()[0]).toMatchObject({ state: 'failed', error: 'Couldn’t start the job.' });
    retryJobStart(key);
    expect(starts()[0]).toMatchObject({ state: 'starting', error: null });
    await flush();
    expect(run).toHaveBeenCalledTimes(2);
    expect(onStarted).toHaveBeenCalledWith('job-2');
    expect(starts()).toEqual([]);
  });

  it('Retry and Dismiss leave a start that is still in flight alone', async () => {
    const d = deferred<string>();
    const run = vi.fn(() => d.promise);
    const key = startJobInBackground({ projectId: 'p1', title: 't', run });
    retryJobStart(key);
    dismissJobStart(key);
    expect(run).toHaveBeenCalledTimes(1);
    expect(starts()).toHaveLength(1);
    d.resolve('job-1');
    await flush();
  });

  it('Edit is offered only while canEdit says so, and hands the start back', async () => {
    let filed = false;
    const edit = vi.fn();
    const key = startJobInBackground({
      projectId: 'p1',
      title: 't',
      run: async () => { throw new Error('no'); },
      edit,
      canEdit: () => !filed,
    });
    await flush();
    expect(starts()[0].editable).toBe(true);
    editJobStart(key);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(starts()).toEqual([]);

    filed = true;
    const key2 = startJobInBackground({ projectId: 'p1', title: 't', run: async () => { throw new Error('no'); }, edit, canEdit: () => !filed });
    await flush();
    expect(starts()[0].editable).toBe(false);
    editJobStart(key2);
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it('a start cleared while in flight (workspace switch) reports nothing', async () => {
    const d = deferred<string>();
    const onStarted = vi.fn();
    startJobInBackground({ projectId: 'p1', title: 't', run: () => d.promise, onStarted });
    clearJobStarts();
    d.resolve('job-1');
    await flush();
    expect(onStarted).not.toHaveBeenCalled();
    expect(starts()).toEqual([]);
  });
});
