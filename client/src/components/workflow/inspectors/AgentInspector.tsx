import type { WorkflowNode, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';
import { Field, FIELD_TEXTAREA } from './Field';
import { useInspectorScaffolding } from './InspectorScaffolding';
import { InspectorTitle } from './InspectorTitle';

// Agent node type is no longer in the protocol union, but persisted workflows
// may still contain agent nodes. We use a local structural type instead of
// Extract<WorkflowNode, { type: 'agent' }> (which resolves to never).
type AgentNode = {
  id: string;
  type: 'agent';
  position: { x: number; y: number };
  data: { instructions?: string };
  addedBy?: 'human' | 'agent';
  addedInRunId?: string;
};

interface Props {
  node: AgentNode;
  def: WorkflowDefinition;
  onChange: (n: AgentNode) => void;
  onEdgesChange?: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
  onSelectNode?: (id: string) => void;
}

export function AgentInspector({
  node,
  def,
  onChange,
  onEdgesChange,
  readOnly,
  onSelectNode,
}: Props) {
  const update = (data: Partial<AgentNode['data']>) =>
    onChange({ ...node, data: { ...node.data, ...data } });

  const scaffolding = useInspectorScaffolding({
    node: node as unknown as WorkflowNode,
    def,
    templatedStrings: [node.data.instructions ?? ''],
    onSelectNode,
    onEdgesChange,
    readOnly,
  });

  return (
    <div className="space-y-4 text-sm">
      <InspectorTitle title="Agent" nodeId={node.id} type="agent" />
      {scaffolding.warnings}
      {scaffolding.incomingPaths}
      <Field label="Instructions">
        <textarea
          rows={12}
          className={FIELD_TEXTAREA}
          value={node.data.instructions ?? ''}
          disabled={readOnly}
          onChange={e => update({ instructions: e.target.value || undefined })}
          placeholder="Optional — the agent’s default otherwise. Use {{nodeId.field}} for upstream values."
        />
      </Field>
      {scaffolding.outgoingPaths}
    </div>
  );
}
