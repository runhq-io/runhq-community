import { describe, it, expect } from 'vitest';
import { AGENT_TOOLS, TOOL_CATEGORIES, getTool, getToolCategory } from './tools.js';

describe('modify_workflow tool registration', () => {
  it('declares modify_workflow in AGENT_TOOLS', () => {
    const t = getTool('modify_workflow');
    expect(t).toBeDefined();
    expect(t!.input_schema).toBeDefined();
  });

  it('categorizes modify_workflow under graph', () => {
    expect(getToolCategory('modify_workflow')).toBe('graph');
  });

  it('does not declare the legacy five graph_* tools', () => {
    for (const name of ['graph_add_node', 'graph_add_edge', 'graph_update_node', 'graph_delete_node', 'graph_delete_edge']) {
      expect(getTool(name)).toBeUndefined();
    }
  });

  it('TOOL_CATEGORIES.graph contains modify_workflow and inspect_workflow', () => {
    expect([...TOOL_CATEGORIES.graph]).toEqual(['modify_workflow', 'inspect_workflow']);
  });

  it('modify_workflow input schema requires ops and reason', () => {
    const t = getTool('modify_workflow')!;
    const props = (t.input_schema as any).properties;
    const required = (t.input_schema as any).required;
    expect(props).toHaveProperty('ops');
    expect(props).toHaveProperty('reason');
    expect(props).toHaveProperty('thenTakeEdgeId');
    expect(props).toHaveProperty('pendingApprovalToken');
    expect(props).not.toHaveProperty('confirmed');
    expect(required).toContain('ops');
    expect(required).toContain('reason');
  });

  it('add_node op documents the Secret Variable model ({{secret.NAME}}, no per-node credential attach)', () => {
    const t = getTool('modify_workflow')!;
    const addNode = (t.input_schema as any).properties.ops.items.oneOf
      .find((o: any) => o.properties?.kind?.const === 'add_node');
    expect(addNode).toBeDefined();
    const nodeProps = addNode.properties.node.properties;
    // The deleted per-node credential-attach machinery must be gone.
    expect(nodeProps).not.toHaveProperty('credentials');
    expect(nodeProps).not.toHaveProperty('pendingCredentialFields');
    // Secrets are referenced inline as {{secret.NAME}}. The agent must be
    // told to ask the user to add the named Secret Variable.
    expect(nodeProps.type.description).toContain('{{secret.NAME}}');
    expect(nodeProps.type.description).toMatch(/Secret Variable/i);
    // No leftover credential/auth attach concepts.
    expect(nodeProps.type.description).not.toContain('__PENDING__');
    expect(nodeProps.type.description).not.toMatch(/type:\s*"credential"/);
  });
});

describe('inspect_workflow tool registration', () => {
  it('declares inspect_workflow in AGENT_TOOLS', () => {
    const t = getTool('inspect_workflow');
    expect(t).toBeDefined();
    expect(t!.input_schema).toBeDefined();
  });

  it('categorizes inspect_workflow under graph', () => {
    expect(getToolCategory('inspect_workflow')).toBe('graph');
  });

  it('inspect_workflow is registered alongside modify_workflow in AGENT_TOOLS', () => {
    expect(AGENT_TOOLS.some(t => t.name === 'inspect_workflow')).toBe(true);
  });
});
