import { describe, it, expect, beforeEach } from 'vitest';
import { runControlLabel, useWorkflowRunControlStore } from './workflowRunControlStore';

const reset = () =>
  useWorkflowRunControlStore.setState({ gates: new Map(), requestedTrigger: new Map() });

const store = () => useWorkflowRunControlStore.getState();

describe('workflowRunControlStore', () => {
  beforeEach(reset);

  it('publishes and retracts a gate', () => {
    store().publishGate('job1', { triggerNodeId: 't1', busy: false });
    expect(store().gates.get('job1')).toEqual({ triggerNodeId: 't1', busy: false });

    store().publishGate('job1', null);
    expect(store().gates.has('job1')).toBe(false);
  });

  it('keeps map identity stable when an equal gate is re-published', () => {
    store().publishGate('job1', { triggerNodeId: 't1', busy: false });
    const before = store().gates;

    store().publishGate('job1', { triggerNodeId: 't1', busy: false });
    expect(store().gates).toBe(before);

    store().publishGate('job1', { triggerNodeId: 't1', busy: true });
    expect(store().gates).not.toBe(before);
  });

  it('re-publishes when only the resume answer changed — the label depends on it', () => {
    store().publishGate('job1', { triggerNodeId: 't1', busy: false, resumes: false });
    const before = store().gates;

    store().publishGate('job1', { triggerNodeId: 't1', busy: false, resumes: true });
    expect(store().gates).not.toBe(before);
    expect(store().gates.get('job1')?.resumes).toBe(true);
  });

  it('requestRun requests the gate trigger', () => {
    store().publishGate('job1', { triggerNodeId: 't1', busy: false });
    store().requestRun('job1');
    expect(store().requestedTrigger.get('job1')).toBe('t1');
  });

  it('requestRun no-ops when the graph has no trigger, is disabled, or is busy', () => {
    store().requestRun('job1'); // no gate published at all
    expect(store().requestedTrigger.has('job1')).toBe(false);

    store().publishGate('job1', { busy: false });
    store().requestRun('job1');
    expect(store().requestedTrigger.has('job1')).toBe(false);

    store().publishGate('job1', { triggerNodeId: 't1', disabledReason: 'invalid', busy: false });
    store().requestRun('job1');
    expect(store().requestedTrigger.has('job1')).toBe(false);

    store().publishGate('job1', { triggerNodeId: 't1', busy: true });
    store().requestRun('job1');
    expect(store().requestedTrigger.has('job1')).toBe(false);
  });

  it('requestRunTrigger fires a specific trigger regardless of the default', () => {
    store().publishGate('job1', { triggerNodeId: 't1', busy: false });
    store().requestRunTrigger('job1', 't2');
    expect(store().requestedTrigger.get('job1')).toBe('t2');
  });

  it('scopes requested runs per job', () => {
    store().requestRunTrigger('job1', 't1');
    store().requestRunTrigger('job2', 't9');
    store().clearRequest('job1');

    expect(store().requestedTrigger.has('job1')).toBe(false);
    expect(store().requestedTrigger.get('job2')).toBe('t9');
  });
});

describe('runControlLabel', () => {
  it('says Run until the server says a press would resume the coder', () => {
    expect(runControlLabel(undefined)).toBe('Run');
    expect(runControlLabel({ resumes: false })).toBe('Run');
    expect(runControlLabel({ resumes: true })).toBe('Resume');
  });
});
