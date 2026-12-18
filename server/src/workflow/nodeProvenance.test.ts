import { describe, it, expect } from 'vitest';
import { isLegacyBootstrapPlanner } from './nodeProvenance.js';

describe('isLegacyBootstrapPlanner', () => {
  it('matches the old seed planner', () => {
    expect(isLegacyBootstrapPlanner({ id: 'c', type: 'chat',
      data: { instructions: "Read the user's goal. Decide one-shot vs. structured.\nONE-SHOT..." } } as any)).toBe(true);
  });
  it('does not match a real content/review chat node', () => {
    expect(isLegacyBootstrapPlanner({ id: 'c', type: 'chat',
      data: { instructions: 'Claude finished in the worktree. Use ask_user [Approve, Rework]...' } } as any)).toBe(false);
  });
  it('does not match non-chat', () => {
    expect(isLegacyBootstrapPlanner({ id: 't', type: 'trigger', data: { kind: 'job-started' } } as any)).toBe(false);
  });
});
