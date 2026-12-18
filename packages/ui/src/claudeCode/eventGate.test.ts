import { describe, it, expect } from 'vitest';
import { createClaudeEventGate } from './eventGate';
import { reduceClaudeEvents, reduceClaudeEvent, initialClaudeState } from './reducer';

describe('createClaudeEventGate', () => {
  it('accepts each sequence once, in order', () => {
    const gate = createClaudeEventGate();
    expect([0, 1, 2].map((runhqSeq) => gate.accept({ runhqSeq }))).toEqual([true, true, true]);
    expect(gate.lastSeq).toBe(2);
  });

  it('drops an event the surface already applied', () => {
    const gate = createClaudeEventGate();
    gate.accept({ runhqSeq: 5 });
    expect(gate.accept({ runhqSeq: 5 })).toBe(false);
    expect(gate.accept({ runhqSeq: 4 })).toBe(false);
    expect(gate.accept({ runhqSeq: 6 })).toBe(true);
  });

  it('applies an unstamped event rather than silently dropping it', () => {
    const gate = createClaudeEventGate();
    gate.accept({ runhqSeq: 3 });
    expect(gate.accept({})).toBe(true);
    expect(gate.accept({ runhqSeq: 'nope' })).toBe(true);
  });

  it('starts from a replay that was trimmed at the front', () => {
    const gate = createClaudeEventGate();
    expect(gate.accept({ runhqSeq: 900 })).toBe(true);
    expect(gate.accept({ runhqSeq: 901 })).toBe(true);
    expect(gate.accept({ runhqSeq: 900 })).toBe(false);
  });
});

describe('the duplicate this gate exists for', () => {
  // A user turn echoed live by --replay-user-messages carries no uuid, so the
  // reducer cannot tell the live copy from the replayed one.
  const echo = { type: 'user', runhqSeq: 7, message: { role: 'user', content: 'ship it' } };

  it('renders twice without the gate', () => {
    const state = reduceClaudeEvents([echo, echo]);
    expect(state.turns).toHaveLength(2);
  });

  it('renders once through the gate', () => {
    const gate = createClaudeEventGate();
    const state = [echo, echo]
      .filter((e) => gate.accept(e))
      .reduce(reduceClaudeEvent, initialClaudeState);
    expect(state.turns).toHaveLength(1);
    expect(state.turns[0].blocks).toEqual([{ kind: 'text', text: 'ship it' }]);
  });
});
