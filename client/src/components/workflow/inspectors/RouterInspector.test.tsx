// @vitest-environment jsdom
import { render, fireEvent, screen, cleanup } from '@testing-library/react';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { RouterInspector } from './RouterInspector';
import type { WorkflowEdge, WorkflowNode, WorkflowDefinition } from '@runhq/server-protocol';

afterEach(() => cleanup());

// Router and Agent are legacy node types removed from the protocol union.
// We use `as any` to construct fixtures for testing the RouterInspector which
// still handles persisted legacy workflows.
const routerNode = (data: Record<string, unknown> = {}): any => ({
  id: 'r', type: 'router', position: { x: 0, y: 0 }, data,
});

const agentNode = (id: string): any => ({
  id, type: 'agent', position: { x: 0, y: 0 }, data: {},
});

const terminalNode = (id: string): Extract<WorkflowNode, { type: 'terminal' }> => ({
  id, type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'exit' },
});

const triggerNode = (id: string): Extract<WorkflowNode, { type: 'trigger' }> => ({
  id, type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } as any,
});

const edge = (
  id: string,
  source: string,
  target: string,
  description = '',
  isDefault = false,
  condition?: string,
): WorkflowEdge => ({
  id, source, target, data: { description, isDefault, ...(condition !== undefined ? { condition } : {}) },
});

describe('RouterInspector', () => {
  it('renders one row per outgoing edge with target label and description', () => {
    const r = routerNode();
    const a = agentNode('a');
    const t = terminalNode('t');
    const edges = [edge('e1', 'r', 'a', 'first path'), edge('e2', 'r', 't', 'second path')];
    const def: WorkflowDefinition = { nodes: [r, a, t], edges };
    render(
      <RouterInspector
        node={r}
        def={def}
        edges={edges}
        onChange={vi.fn()}
        onEdgesChange={vi.fn()}
      />,
    );
    expect(screen.getByDisplayValue('first path')).toBeTruthy();
    expect(screen.getByDisplayValue('second path')).toBeTruthy();
    // Inline outgoing-paths UI shows labels for each target, sourced from labelForNode.
    expect(screen.getByText(/Agent/)).toBeTruthy();
    expect(screen.getByText(/Terminal/)).toBeTruthy();
  });

  it('emits onEdgesChange when a description is edited', () => {
    const onEdgesChange = vi.fn();
    const r = routerNode();
    const a = agentNode('a');
    const edges = [edge('e1', 'r', 'a', 'orig')];
    const def: WorkflowDefinition = { nodes: [r, a], edges };
    render(
      <RouterInspector
        node={r}
        def={def}
        edges={edges}
        onChange={vi.fn()}
        onEdgesChange={onEdgesChange}
      />,
    );
    const ta = screen.getByDisplayValue('orig') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: 'updated' } });
    expect(onEdgesChange).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'e1', data: expect.objectContaining({ description: 'updated' }) })]),
    );
  });

  it('toggles isDefault on an edge when checkbox clicked', () => {
    const onEdgesChange = vi.fn();
    const r = routerNode();
    const a = agentNode('a');
    const t = terminalNode('t');
    const edges = [edge('e1', 'r', 'a', 'a'), edge('e2', 'r', 't', 'b')];
    const def: WorkflowDefinition = { nodes: [r, a, t], edges };
    render(
      <RouterInspector
        node={r}
        def={def}
        edges={edges}
        onChange={vi.fn()}
        onEdgesChange={onEdgesChange}
      />,
    );
    const checkbox = screen.getAllByRole('checkbox', { name: /default/i })[0] as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(onEdgesChange).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ id: 'e1', data: expect.objectContaining({ isDefault: true }) })]),
    );
  });

  it('shows the inline empty-state copy when there are zero outgoing edges', () => {
    const r = routerNode();
    const def: WorkflowDefinition = { nodes: [r], edges: [] };
    render(
      <RouterInspector
        node={r}
        def={def}
        edges={[]}
        onChange={vi.fn()}
        onEdgesChange={vi.fn()}
      />,
    );
    expect(screen.getByText(/No outgoing paths/i)).toBeTruthy();
  });

  it('updates instructions on the node via onChange', () => {
    const onChange = vi.fn();
    const r = routerNode({ instructions: 'orig' });
    const def: WorkflowDefinition = { nodes: [r], edges: [] };
    render(
      <RouterInspector
        node={r}
        def={def}
        edges={[]}
        onChange={onChange}
        onEdgesChange={vi.fn()}
      />,
    );
    const ta = screen.getByLabelText(/instructions/i) as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: 'new instructions' } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ instructions: 'new instructions' }) }),
    );
  });

  it('renders incoming-paths section listing the source node', () => {
    const r = routerNode();
    const t = triggerNode('t');
    const incomingEdge = edge('e1', 't', 'r');
    const def: WorkflowDefinition = { nodes: [r, t], edges: [incomingEdge] };
    render(
      <RouterInspector
        node={r}
        def={def}
        edges={[incomingEdge]}
        onChange={vi.fn()}
        onEdgesChange={vi.fn()}
      />,
    );
    expect(screen.getByText('Incoming paths')).toBeTruthy();
    // The source-node label appears as a row in the incoming-paths section.
    expect(screen.getByText(/^Trigger #/)).toBeTruthy();
  });
});

describe('RouterInspector — edge condition field', () => {
  it('surfaces a Condition input on each outgoing edge card', () => {
    const r = routerNode();
    const a = agentNode('a');
    const edges = [edge('e1', 'r', 'a', 'send to agent')];
    const def: WorkflowDefinition = { nodes: [r, a], edges };
    render(
      <RouterInspector
        node={r}
        def={def}
        edges={edges}
        onChange={vi.fn()}
        onEdgesChange={vi.fn()}
      />,
    );
    expect(screen.getByLabelText(/condition for path to/i)).toBeTruthy();
  });

  it('pre-fills the condition input from edge data', () => {
    const r = routerNode();
    const a = agentNode('a');
    const edges = [edge('e1', 'r', 'a', 'urgent', false, 'priority == "high"')];
    const def: WorkflowDefinition = { nodes: [r, a], edges };
    render(
      <RouterInspector
        node={r}
        def={def}
        edges={edges}
        onChange={vi.fn()}
        onEdgesChange={vi.fn()}
      />,
    );
    expect((screen.getByLabelText(/condition for path to/i) as HTMLInputElement).value).toBe('priority == "high"');
  });

  it('emits onEdgesChange with updated condition when input changes', () => {
    const onEdgesChange = vi.fn();
    const r = routerNode();
    const a = agentNode('a');
    const edges = [edge('e1', 'r', 'a', 'send')];
    const def: WorkflowDefinition = { nodes: [r, a], edges };
    render(
      <RouterInspector
        node={r}
        def={def}
        edges={edges}
        onChange={vi.fn()}
        onEdgesChange={onEdgesChange}
      />,
    );
    fireEvent.change(screen.getByLabelText(/condition for path to/i), { target: { value: 'score > 0.8' } });
    expect(onEdgesChange).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: 'e1', data: expect.objectContaining({ condition: 'score > 0.8' }) }),
      ]),
    );
  });
});
