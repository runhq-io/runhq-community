import { describe, it, expect } from 'vitest';
import { buildTemplateEditorAgent, TEMPLATE_EDITOR_AGENT_ID } from './templateEditorAgent.js';

describe('buildTemplateEditorAgent', () => {
  it('clones with editing agent serverId so server-scoped lookups resolve', () => {
    const editing = { id: 'a1', serverId: 's1', name: 'clawd', systemPrompt: '', config: null } as any;
    const meta = buildTemplateEditorAgent(editing);
    expect(meta.id).toBe(TEMPLATE_EDITOR_AGENT_ID);
    expect(meta.serverId).toBe('s1');
    expect(meta.name).toBe('Template Editor');
    expect(meta.systemPrompt && meta.systemPrompt.length).toBeGreaterThan(100);
  });
});

describe('unified loop prompt', () => {
  const p = JSON.stringify(buildTemplateEditorAgent({ serverId: 'x' } as any));
  it('drops "do not run jobs"', () => { expect(p).not.toMatch(/do not run jobs/i); });
  it('covers design + run + never-mutate-running', () => {
    expect(p).toMatch(/modify_workflow/); expect(p).toMatch(/run_workflow/);
    expect(p).toMatch(/never.*(running|in-flight)/i);
  });
  it('forbids a planner/dispatcher node', () => { expect(p).not.toMatch(/planner node/i); });

  // ---- unsolicited auto-run regression (CL12) ----
  it('states that designing/modifying a pipeline does NOT run it in the same turn (build → describe → stop)', () => {
    // Must explicitly tell the agent: after a modify, describe what was built
    // and STOP — do not call run_workflow in the same turn.
    expect(p).toMatch(/do(?:es)? not (?:auto-?)?run|never (?:auto-?)?runs?|describe[^"]*stop|build[^"]*describe[^"]*stop/i);
    expect(p).toMatch(/same turn/i);
  });
  it('scopes run_workflow to an explicit user directive to run an EXISTING pipeline', () => {
    expect(p).toMatch(/existing pipeline/i);
    // The task verb inside a design request is NOT a run directive.
    expect(p).toMatch(/not a run directive|is not a (?:run )?directive/i);
  });
  it('no longer contains the unconditional "modify_workflow first, then run_workflow" auto-chain', () => {
    expect(p).not.toMatch(/modify_workflow first,? then run_workflow/i);
    expect(p).not.toMatch(/add Slack then run it/i);
  });
});
