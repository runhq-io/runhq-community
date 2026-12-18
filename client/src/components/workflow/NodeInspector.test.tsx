// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, fireEvent, screen } from '@testing-library/react';
// The real catalogs, in English: the panel's heading is a translated string,
// and these tests read it as people see it.
import i18n from '../../i18n';
import { NodeInspector } from './NodeInspector';
import type { WorkflowNode, WorkflowEdge } from '@runhq/server-protocol';

const noEdges: WorkflowEdge[] = [];
const noNodes: WorkflowNode[] = [];

beforeAll(async () => { await i18n.changeLanguage('en'); });

describe('NodeInspector', () => {
  it('renders empty state when no node selected', () => {
    const { getByText } = render(
      <NodeInspector node={null} edges={noEdges} nodes={noNodes} onChange={vi.fn()} onEdgesChange={vi.fn()} />,
    );
    expect(getByText(/Select a node/)).toBeTruthy();
  });

  it('hides the Secret Variables panel for trigger and end nodes (even with a project)', () => {
    const trigger: WorkflowNode = { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } };
    const { queryByText, rerender } = render(
      <NodeInspector node={trigger} edges={noEdges} nodes={noNodes} onChange={vi.fn()} onEdgesChange={vi.fn()} projectId="p1" />,
    );
    expect(queryByText('Secret Variables')).toBeNull();

    const end: WorkflowNode = { id: 'e', type: 'end', position: { x: 0, y: 0 }, data: {} };
    rerender(
      <NodeInspector node={end} edges={noEdges} nodes={noNodes} onChange={vi.fn()} onEdgesChange={vi.fn()} projectId="p1" />,
    );
    expect(queryByText('Secret Variables')).toBeNull();
  });

  it('shows the Secret Variables panel for secret-consuming node types when a project is in scope', () => {
    const terminal: WorkflowNode = { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' } };
    const { queryByText } = render(
      <NodeInspector node={terminal} edges={noEdges} nodes={noNodes} onChange={vi.fn()} onEdgesChange={vi.fn()} projectId="p1" />,
    );
    expect(queryByText('Secret Variables')).toBeTruthy();
  });

  it('hides the Secret Variables panel when no project is in scope', () => {
    const terminal: WorkflowNode = { id: 'tm', type: 'terminal', position: { x: 0, y: 0 }, data: { command: 'echo hi' } };
    const { queryByText } = render(
      <NodeInspector node={terminal} edges={noEdges} nodes={noNodes} onChange={vi.fn()} onEdgesChange={vi.fn()} />,
    );
    expect(queryByText('Secret Variables')).toBeNull();
  });

  it('Trigger inspector lets user change kind to cron', () => {
    const onChange = vi.fn();
    const node: WorkflowNode = { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } };
    const { container } = render(
      <NodeInspector node={node} edges={noEdges} nodes={noNodes} onChange={onChange} onEdgesChange={vi.fn()} />,
    );
    const select = container.querySelector('select')!;
    fireEvent.change(select, { target: { value: 'cron' } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      type: 'trigger', data: expect.objectContaining({ kind: 'cron', schedule: '0 9 * * *' }),
    }));
  });

  it('Agent inspector renders only the Instructions field (no Tools/Model/MaxTurns)', () => {
    // 'agent' is a legacy node type removed from WorkflowNode union; cast to keep tests compilable.
    const node = { id: 'a', type: 'agent', position: { x: 0, y: 0 }, data: {} } as unknown as WorkflowNode;
    const { queryByText } = render(
      <NodeInspector node={node} edges={noEdges} nodes={noNodes} onChange={vi.fn()} onEdgesChange={vi.fn()} />,
    );
    // Instructions label survives
    expect(queryByText('Instructions')).not.toBeNull();
    // Deprecated fields are gone
    expect(queryByText(/Tools \(comma-separated/)).toBeNull();
    expect(queryByText('Model override')).toBeNull();
    expect(queryByText('Max turns')).toBeNull();
  });

  it('Agent inspector edits instructions', () => {
    const onChange = vi.fn();
    const node = { id: 'a', type: 'agent', position: { x: 0, y: 0 }, data: {} } as unknown as WorkflowNode;
    const { container } = render(
      <NodeInspector node={node} edges={noEdges} nodes={noNodes} onChange={onChange} onEdgesChange={vi.fn()} />,
    );
    const textarea = container.querySelector('textarea')!;
    fireEvent.change(textarea, { target: { value: 'Be brief' } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ instructions: 'Be brief' }),
    }));
  });

  // Branch inspector test deleted — branch node type no longer exists.
  // Replaced by RouterInspector tests in RouterInspector.test.tsx.

  it('Inspector form fields are disabled when readOnly', () => {
    const node = { id: 'a', type: 'agent', position: { x: 0, y: 0 }, data: { instructions: 'x' } } as unknown as WorkflowNode;
    const { container } = render(
      <NodeInspector node={node} edges={noEdges} nodes={noNodes} onChange={vi.fn()} onEdgesChange={vi.fn()} readOnly />,
    );
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea.disabled).toBe(true);
  });

  it('HttpInspector parses JSON headers on change', () => {
    const onChange = vi.fn();
    const node: WorkflowNode = { id: 'h', type: 'http', position: { x: 0, y: 0 }, data: { method: 'GET', url: 'https://x.com' } };
    const { getByLabelText } = render(
      <NodeInspector node={node} edges={noEdges} nodes={noNodes} onChange={onChange} onEdgesChange={vi.fn()} />,
    );
    // Use the aria-label to target the Headers textarea specifically (Instructions
    // textarea renders before Headers in document order).
    fireEvent.change(getByLabelText('Headers'), { target: { value: '{"Authorization":"Bearer x"}' } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ headers: { Authorization: 'Bearer x' } }),
    }));
  });

  it('clicking an outgoing-path row in a typed inspector calls onSelectNode with the peer id', () => {
    const onSelectNode = vi.fn();
    const trigger: WorkflowNode = { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } };
    // 'agent' is a legacy type removed from the union; cast to allow fixture construction.
    const agent = { id: 'a', type: 'agent', position: { x: 0, y: 0 }, data: {} } as unknown as WorkflowNode;
    const edges: WorkflowEdge[] = [{ id: 'e1', source: 't', target: 'a' }];
    const { getByText } = render(
      <NodeInspector
        node={trigger}
        edges={edges}
        nodes={[trigger, agent]}
        onChange={vi.fn()}
        onEdgesChange={vi.fn()}
        onSelectNode={onSelectNode}
      />,
    );
    // The Trigger inspector renders an outgoing-paths row labelled "Agent #<shortId>".
    fireEvent.click(getByText(/^Agent #/));
    expect(onSelectNode).toHaveBeenCalledWith('a');
  });

  it('clicking an incoming-path row calls onSelectNode with the source id', () => {
    const onSelectNode = vi.fn();
    const trigger: WorkflowNode = { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } };
    // 'agent' is a legacy type removed from the union; cast to allow fixture construction.
    const agent = { id: 'a', type: 'agent', position: { x: 0, y: 0 }, data: {} } as unknown as WorkflowNode;
    const edges: WorkflowEdge[] = [{ id: 'e1', source: 't', target: 'a' }];
    const { getByText } = render(
      <NodeInspector
        node={agent}
        edges={edges}
        nodes={[trigger, agent]}
        onChange={vi.fn()}
        onEdgesChange={vi.fn()}
        onSelectNode={onSelectNode}
      />,
    );
    // The Agent inspector renders an incoming-paths row labelled "Trigger #<shortId>".
    fireEvent.click(getByText(/^Trigger #/));
    expect(onSelectNode).toHaveBeenCalledWith('t');
  });

  it('shows "Added by the agent" for agent-added nodes', () => {
    const node = {
      id: 'n', type: 'agent', position: { x: 0, y: 0 }, data: {},
      addedBy: 'agent', addedInRunId: 'r1',
    } as unknown as WorkflowNode;
    const { getByText } = render(
      <NodeInspector node={node} edges={noEdges} nodes={noNodes} onChange={vi.fn()} onEdgesChange={vi.fn()} />,
    );
    expect(getByText(/Added by the agent/)).toBeTruthy();
    expect(getByText(/run r1/)).toBeTruthy();
  });

  it('says nothing about provenance for human-authored nodes', () => {
    const node = { id: 'n', type: 'agent', position: { x: 0, y: 0 }, data: {} } as unknown as WorkflowNode;
    const { queryByText } = render(
      <NodeInspector node={node} edges={noEdges} nodes={noNodes} onChange={vi.fn()} onEdgesChange={vi.fn()} />,
    );
    expect(queryByText(/Added by/)).toBeNull();
  });

  it('shows "Added by the agent" without run id when addedInRunId is absent', () => {
    const node = {
      id: 'n', type: 'agent', position: { x: 0, y: 0 }, data: {},
      addedBy: 'agent',
    } as unknown as WorkflowNode;
    const { getByText, queryByText } = render(
      <NodeInspector node={node} edges={noEdges} nodes={noNodes} onChange={vi.fn()} onEdgesChange={vi.fn()} />,
    );
    expect(getByText(/Added by the agent/)).toBeTruthy();
    expect(queryByText(/run /)).toBeNull();
  });

  it('Agent inspector renders incoming paths above the instructions field', () => {
    const trigger: WorkflowNode = { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'job-started' } };
    // 'agent' is a legacy type removed from the union; cast to allow fixture construction.
    const agent = { id: 'a', type: 'agent', position: { x: 0, y: 0 }, data: {} } as unknown as WorkflowNode;
    const edges: WorkflowEdge[] = [{ id: 'e1', source: 't', target: 'a' }];
    const { getByText, getByPlaceholderText } = render(
      <NodeInspector
        node={agent}
        edges={edges}
        nodes={[trigger, agent]}
        onChange={vi.fn()}
        onEdgesChange={vi.fn()}
      />,
    );
    const incomingHeader = getByText('Incoming paths');
    // Pin to the Instructions textarea via its unique placeholder so the
    // assertion can't drift to a different textarea if the field set grows.
    const instructionsTextarea = getByPlaceholderText(/Optional — the agent/);
    // eslint-disable-next-line no-bitwise
    expect(incomingHeader.compareDocumentPosition(instructionsTextarea) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('NodeInspector — agentic instructions on tool nodes', () => {
  it.each([
    { type: 'terminal', data: { command: 'echo hi' } },
    { type: 'http',     data: { method: 'GET', url: 'https://x' } },
    { type: 'file',     data: { op: 'read', path: '/x' } },
  ] as const)('surfaces an Instructions textarea for $type nodes', ({ type, data }) => {
    const node = { id: 'n1', type, position: { x: 0, y: 0 }, data } as unknown as WorkflowNode;
    render(
      <NodeInspector node={node} edges={noEdges} nodes={noNodes} onChange={vi.fn()} onEdgesChange={vi.fn()} />,
    );
    expect(screen.getByLabelText(/instructions/i)).toBeTruthy();
  });

  it.each([
    { type: 'terminal', data: { command: '' } },
    { type: 'http',     data: { method: 'GET', url: 'https://x' } },
    { type: 'file',     data: { op: 'read', path: '/x' } },
  ] as const)('saves instructions to node data on change for $type', ({ type, data }) => {
    const onChange = vi.fn();
    const node = { id: 'n1', type, position: { x: 0, y: 0 }, data } as unknown as WorkflowNode;
    render(
      <NodeInspector node={node} edges={noEdges} nodes={noNodes} onChange={onChange} onEdgesChange={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText(/instructions/i), { target: { value: 'do the thing' } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ instructions: 'do the thing' }),
    }));
  });
});
