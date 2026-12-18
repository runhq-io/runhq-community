/**
 * The bug: "the left icon says [complete] with green checkbox, which is
 * incorrect, because the job is actively working". A job that had been through
 * `runhq ready-for-review` (status `completed`) and was then RESUMED kept that
 * status — and the sign-off summary in its tooltip — for the whole of the next
 * round, because nothing on a resume path ever wrote the status back.
 */
import { describe, it, expect, vi } from 'vitest';
import type { JobStatus } from '@runhq/server-protocol';
import { noteJobCoderWorking } from './jobCoderWorking.js';

function harness(status: JobStatus | null) {
  const updateStatus = vi.fn(() => ({ id: 'job1', status: 'working' }));
  const emit = vi.fn();
  const jobService = { get: vi.fn(() => (status ? { status } : null)), updateStatus };
  return { deps: { jobService, eventBus: { emit } }, updateStatus, emit };
}

describe('noteJobCoderWorking', () => {
  it('reopens a job that had been completed, and drops the finished round\'s summary', () => {
    const h = harness('completed');
    noteJobCoderWorking(h.deps, 'job1');
    expect(h.updateStatus).toHaveBeenCalledWith('job1', 'working', { statusSummary: null });
  });

  it('broadcasts the row as it now stands so open clients repaint', () => {
    const h = harness('completed');
    noteJobCoderWorking(h.deps, 'job1');
    expect(h.emit).toHaveBeenCalledWith('job:change', { id: 'job1', status: 'working' }, 'updated');
  });

  it('reopens the other resting and stuck statuses too', () => {
    for (const status of ['idle', 'needs_help', 'paused'] as JobStatus[]) {
      const h = harness(status);
      noteJobCoderWorking(h.deps, 'job1');
      expect(h.updateStatus, status).toHaveBeenCalledWith('job1', 'working', { statusSummary: null });
    }
  });

  it('writes nothing when the job already says working', () => {
    // A live-coder node fires on EVERY message to the job; a redundant write
    // would bump lastSeen and broadcast a job:change per message.
    const h = harness('working');
    noteJobCoderWorking(h.deps, 'job1');
    expect(h.updateStatus).not.toHaveBeenCalled();
    expect(h.emit).not.toHaveBeenCalled();
  });

  it('leaves the statuses another owner is holding', () => {
    // `closing` is teardown in flight; `queued` is the admission controller's
    // bookkeeping, and it holds a start descriptor it will replay.
    for (const status of ['closing', 'queued'] as JobStatus[]) {
      const h = harness(status);
      noteJobCoderWorking(h.deps, 'job1');
      expect(h.updateStatus, status).not.toHaveBeenCalled();
    }
  });

  it('does nothing for a job that is not there', () => {
    const h = harness(null);
    noteJobCoderWorking(h.deps, 'job1');
    expect(h.updateStatus).not.toHaveBeenCalled();
  });

  it('is a no-op without a job service, rather than a throw', () => {
    expect(() => noteJobCoderWorking({}, 'job1')).not.toThrow();
  });

  it('swallows a failing write — the coder is running either way', () => {
    const jobService = {
      get: () => ({ status: 'completed' as JobStatus }),
      updateStatus: () => { throw new Error('db is gone'); },
    };
    expect(() => noteJobCoderWorking({ jobService }, 'job1')).not.toThrow();
  });
});
