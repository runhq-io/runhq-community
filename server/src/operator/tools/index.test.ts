import { describe, it, expect } from 'vitest';
import {
  READ_ONLY_TOOLS,
  GRAPH_MUTATION_TOOLS,
  COOPERATION_TOOLS,
} from './index.js';
import { OperatorToolRegistry } from '../OperatorToolRegistry.js';
import type { OperatorServices } from './ToolDefinition.js';

/**
 * Smoke test for the cooperation tool catalog (Task 20 wiring). The
 * production bootstrap iterates each export and registers it on the shared
 * {@link OperatorToolRegistry}; if a tool is missing from a catalog the
 * model can't call it (silent regression), and if a duplicate is added the
 * registry throws at boot. Both failure modes are caught here.
 *
 * We don't exercise tool execution from this file — the per-tool test
 * suites (`setPlan.test.ts`, etc.) already cover behavior. The contract
 * under test is purely: "every tool the spec promises is registrable from
 * the catalog without collision."
 */
describe('operator tool catalog', () => {
  it('COOPERATION_TOOLS exposes all five M8 cooperation primitives', () => {
    const names = COOPERATION_TOOLS.map((t) => t.definition.name).sort();
    expect(names).toEqual(
      [
        'ask_user',
        'clear_active_goal',
        'set_active_goal',
        'set_plan',
        'update_plan_step',
      ].sort(),
    );
  });

  it('every catalog tool registers without collision on a fresh registry', () => {
    // The production bootstrap (server.ts) iterates each catalog in order
    // and calls `register`, which throws on duplicate names. This is the
    // exact code path that would fail if a tool is in two catalogs.
    const services = {} as OperatorServices;
    const reg = new OperatorToolRegistry(services);
    for (const t of READ_ONLY_TOOLS) reg.register(t);
    for (const t of GRAPH_MUTATION_TOOLS) reg.register(t);
    for (const t of COOPERATION_TOOLS) reg.register(t);

    const definitions = reg.list({
      channelId: 'ch_smoke',
      workflowId: 'wf_smoke',
      turnId: 'ot_smoke',
      callerId: 'u_smoke',
    });

    // Five new M8 tools + three M6 mutation tools + five M5 read-only tools
    // == 13 total. Asserting the precise count surfaces accidental catalog
    // additions early.
    expect(definitions).toHaveLength(13);
    const all = definitions.map((d) => d.name).sort();
    expect(all).toEqual(
      [
        'apply_graph_patch_safe',
        'ask_user',
        'clear_active_goal',
        'graph_inspect',
        'graph_revert',
        'graph_validate',
        'propose_graph_patch',
        'run_history',
        'run_inspect',
        'run_inspect_node',
        'set_active_goal',
        'set_plan',
        'update_plan_step',
      ].sort(),
    );
  });
});
