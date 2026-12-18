import { describe, it, expect } from 'vitest';
import { reconcileInstances, SwitchLedger } from './instanceList';

const inst = (instanceId: string) => ({ instanceId });

describe('reconcileInstances', () => {
  it('drops everything the server no longer names — a restart gives every pane a new id', () => {
    // Before the restart the channel had terminal-2 and a chat bound to it;
    // after it the server restored the terminal as terminal-4 and nothing else.
    const previous = [inst('terminal-2'), inst('claude-7')];
    const fromServer = [inst('terminal-4')];
    expect(reconcileInstances(fromServer, previous, new Set())).toEqual([inst('terminal-4')]);
  });

  it('keeps an instance whose creation event landed while the read was in flight', () => {
    const previous = [inst('terminal-1'), inst('claude-3')];
    const fromServer = [inst('terminal-1')];
    expect(reconcileInstances(fromServer, previous, new Set(['claude-3']))).toEqual([inst('terminal-1'), inst('claude-3')]);
  });

  it('does not keep an id that arrived recently but the server already lists (no duplicates)', () => {
    const previous = [inst('terminal-1'), inst('claude-3')];
    const fromServer = [inst('terminal-1'), inst('claude-3')];
    expect(reconcileInstances(fromServer, previous, new Set(['claude-3']))).toEqual(fromServer);
  });

  it('does not resurrect a stale id just because it happens to be in the arrivals set', () => {
    // An id that arrived, was closed (and removed from the list), and is not
    // in the server's reply stays gone: only what is still in `previous` can
    // be kept.
    const previous = [inst('terminal-1')];
    expect(reconcileInstances([inst('terminal-1')], previous, new Set(['claude-9']))).toEqual([inst('terminal-1')]);
  });

  it('puts the server list first, arrivals after, in their previous order', () => {
    const previous = [inst('claude-5'), inst('terminal-1'), inst('claude-6')];
    const fromServer = [inst('terminal-1'), inst('terminal-2')];
    expect(reconcileInstances(fromServer, previous, new Set(['claude-5', 'claude-6']))).toEqual([
      inst('terminal-1'),
      inst('terminal-2'),
      inst('claude-5'),
      inst('claude-6'),
    ]);
  });
});

describe('SwitchLedger', () => {
  it('a lone switch settles and speaks for the pane', () => {
    const ledger = new SwitchLedger();
    const t = ledger.begin('terminal-4');
    expect(ledger.pending('terminal-4')).toBe(true);
    expect(ledger.end(t)).toEqual({ settled: true, latest: true });
    expect(ledger.pending('terminal-4')).toBe(false);
  });

  it('stays pending until the last of two overlapping switches ends', () => {
    const ledger = new SwitchLedger();
    const first = ledger.begin('terminal-4');
    const second = ledger.begin('terminal-4');
    expect(ledger.end(first).settled).toBe(false);
    expect(ledger.pending('terminal-4')).toBe(true);
    expect(ledger.end(second).settled).toBe(true);
    expect(ledger.pending('terminal-4')).toBe(false);
  });

  it('only the most recently started switch speaks, whichever order they finish in', () => {
    // The live case: a slow refusal (the job's conversation was taken by
    // someone else between the listing and the create) finishing AFTER a
    // faster fresh chat had already opened in the same pane.
    const ledger = new SwitchLedger();
    const slowRefusal = ledger.begin('terminal-4');
    const fastSuccess = ledger.begin('terminal-4');
    expect(ledger.end(fastSuccess).latest).toBe(true);
    expect(ledger.end(slowRefusal).latest).toBe(false);
  });

  it('keeps terminals apart', () => {
    const ledger = new SwitchLedger();
    const a = ledger.begin('terminal-1');
    ledger.begin('terminal-2');
    expect(ledger.end(a)).toEqual({ settled: true, latest: true });
    expect(ledger.pending('terminal-1')).toBe(false);
    expect(ledger.pending('terminal-2')).toBe(true);
  });
});
