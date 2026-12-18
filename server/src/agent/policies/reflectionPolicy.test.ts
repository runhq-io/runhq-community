import { describe, it, expect } from 'vitest';
import { defaultReflectionPolicy } from './reflectionPolicy.js';

describe('defaultReflectionPolicy', () => {
  it('explains [REFLECTION:STALL]', () => {
    const p = defaultReflectionPolicy();
    expect(p).toMatch(/\[REFLECTION:STALL\]/);
  });
  it('explains [REFLECTION:TOOL_FAILURE]', () => {
    const p = defaultReflectionPolicy();
    expect(p).toMatch(/\[REFLECTION:TOOL_FAILURE\]/);
  });
  it('clarifies these are system-injected, not user messages', () => {
    const p = defaultReflectionPolicy();
    expect(p).toMatch(/not.*from the user|system message|engine/i);
  });
  it('warns against reflection spirals / re-planning every signal', () => {
    const p = defaultReflectionPolicy();
    expect(p).toMatch(/(don.?t|never|avoid).*(spiral|every signal|re-?plan)/i);
  });
  it('returns a non-trivial multi-line string', () => {
    const p = defaultReflectionPolicy();
    expect(p.split('\n').length).toBeGreaterThan(3);
    expect(p.length).toBeGreaterThan(200);
  });
});
