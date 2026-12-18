import { describe, it, expect } from 'vitest';
import { TurnQuotaTracker, QuotaExceededError } from './quotas.js';

describe('TurnQuotaTracker', () => {
  it('allows up to MAX_TOOL_CALLS_PER_TURN total', () => {
    const t = new TurnQuotaTracker();
    for (let i = 0; i < 30; i++) t.recordToolCall(false);
    expect(() => t.recordToolCall(false)).toThrow(QuotaExceededError);
  });

  it('allows up to MAX_DESTRUCTIVE_OPS_PER_TURN destructive', () => {
    const t = new TurnQuotaTracker();
    for (let i = 0; i < 5; i++) t.recordToolCall(true);
    expect(() => t.recordToolCall(true)).toThrow(QuotaExceededError);
  });

  it('separate counters for total and destructive', () => {
    const t = new TurnQuotaTracker();
    for (let i = 0; i < 5; i++) t.recordToolCall(true);
    // Still within total quota for non-destructive
    for (let i = 0; i < 25; i++) t.recordToolCall(false);
    expect(() => t.recordToolCall(false)).toThrow(QuotaExceededError);
  });
});
