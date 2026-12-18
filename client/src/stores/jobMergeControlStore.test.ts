import { describe, it, expect, beforeEach } from 'vitest';
import { useJobMergeControlStore } from './jobMergeControlStore';

const reset = () =>
  useJobMergeControlStore.setState({ gates: new Map(), requestedMerge: new Map() });

const store = () => useJobMergeControlStore.getState();

describe('jobMergeControlStore', () => {
  beforeEach(reset);

  it('publishes and retracts a gate', () => {
    store().publishGate('job1', { canMerge: true, busy: false });
    expect(store().gates.get('job1')).toEqual({ canMerge: true, busy: false });

    store().publishGate('job1', null);
    expect(store().gates.has('job1')).toBe(false);
  });

  it('keeps map identity stable when an equal gate is re-published', () => {
    store().publishGate('job1', { canMerge: true, busy: false });
    const before = store().gates;

    store().publishGate('job1', { canMerge: true, busy: false });
    expect(store().gates).toBe(before);

    store().publishGate('job1', { canMerge: true, busy: true });
    expect(store().gates).not.toBe(before);
  });

  it('requestMerge requests the default merge method when mergeable', () => {
    store().publishGate('job1', { canMerge: true, busy: false });
    store().requestMerge('job1');
    expect(store().requestedMerge.get('job1')).toBe('merge');
  });

  it('requestMerge honours an explicit method', () => {
    store().publishGate('job1', { canMerge: true, busy: false });
    store().requestMerge('job1', 'squash');
    expect(store().requestedMerge.get('job1')).toBe('squash');
  });

  it('requestMerge no-ops when there is no gate, it is not mergeable, or a merge is busy', () => {
    store().requestMerge('job1'); // no gate published at all
    expect(store().requestedMerge.has('job1')).toBe(false);

    store().publishGate('job1', { canMerge: false, busy: false });
    store().requestMerge('job1');
    expect(store().requestedMerge.has('job1')).toBe(false);

    store().publishGate('job1', { canMerge: true, busy: true });
    store().requestMerge('job1');
    expect(store().requestedMerge.has('job1')).toBe(false);
  });

  it('clearRequest drops a pending request and is a no-op otherwise', () => {
    store().publishGate('job1', { canMerge: true, busy: false });
    store().requestMerge('job1');
    const before = store().requestedMerge;

    store().clearRequest('job2'); // nothing pending for job2
    expect(store().requestedMerge).toBe(before);

    store().clearRequest('job1');
    expect(store().requestedMerge.has('job1')).toBe(false);
  });

  it('takeRequest returns the pending method and removes it in one step', () => {
    store().publishGate('job1', { canMerge: true, busy: false });
    store().requestMerge('job1', 'squash');

    expect(store().takeRequest('job1')).toBe('squash');
    expect(store().requestedMerge.has('job1')).toBe(false);
    expect(store().takeRequest('job1')).toBeNull(); // a second take finds nothing
  });
});
