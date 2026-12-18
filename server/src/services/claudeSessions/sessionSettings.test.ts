import { describe, it, expect } from 'vitest';
import { appliedEffortFrom } from './sessionSettings.js';

describe('appliedEffortFrom — the effort a get_settings answer reports', () => {
  it('adopts a level the CLI resolved', () => {
    expect(appliedEffortFrom({ applied: { model: 'claude-opus-5[1m]', effort: 'high', advisor: null, ultracode: false } })).toBe('high');
    expect(appliedEffortFrom({ applied: { effort: 'xhigh' } })).toBe('xhigh');
  });

  it('reports none for a model without effort levels', () => {
    expect(appliedEffortFrom({ applied: { model: 'claude-haiku-4-5-20251001', effort: null } })).toBeNull();
  });

  it('keeps what is known when the answer carries no level', () => {
    // An older CLI answering a request it does not know, or a bare success.
    expect(appliedEffortFrom({})).toBeUndefined();
    expect(appliedEffortFrom({ applied: null })).toBeUndefined();
    expect(appliedEffortFrom({ applied: 'high' })).toBeUndefined();
    expect(appliedEffortFrom({ applied: {} })).toBeUndefined();
    // A level this build does not know is not adopted either.
    expect(appliedEffortFrom({ applied: { effort: 'ultracode' } })).toBeUndefined();
    expect(appliedEffortFrom({ applied: { effort: 7 } })).toBeUndefined();
  });
});
