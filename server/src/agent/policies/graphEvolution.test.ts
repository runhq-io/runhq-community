import { describe, it, expect } from 'vitest';
import { defaultGraphEvolutionPolicy } from './graphEvolution.js';

describe('graphEvolution is planner-free', () => {
  const p = defaultGraphEvolutionPolicy();
  it('drops keep-planner / additive-only / current-node-is-planner', () => {
    expect(p).not.toMatch(/job-started.*MUST stay/i);
    expect(p).not.toMatch(/ADD_NODE \+ ADD_EDGE only/i);
    expect(p).not.toMatch(/CURRENT chat node you are executing is the PLANNER/i);
  });
  it('mandates clean executable end-state + the master/in-flight invariant', () => {
    expect(p).toMatch(/trigger.*(→|->).*end/i);
    expect(p).toMatch(/never.*(running|in-flight)/i);
  });
  it('makes feedback-driven prompt refinement first-class (update_node in place, no rebuild)', () => {
    // Output-quality feedback on a built pipeline → refine the responsible
    // node's prompt IN PLACE; don't add a parallel node or rebuild.
    expect(p).toMatch(/OUTPUT QUALITY/i);
    expect(p).toMatch(/update_node.*in place|IN PLACE/i);
    expect(p).toMatch(/do NOT add a parallel node/i);
    expect(p).toMatch(/do NOT delete-and-rebuild/i);
  });
});
