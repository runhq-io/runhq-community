import type { WorkflowNode, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';
import { Field, FIELD_INPUT } from './Field';
import { useInspectorScaffolding } from './InspectorScaffolding';
import { InspectorTitle } from './InspectorTitle';

type EndNode = Extract<WorkflowNode, { type: 'end' }>;

interface Props {
  node: EndNode;
  def: WorkflowDefinition;
  onChange: (n: EndNode) => void;
  onEdgesChange?: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
  onSelectNode?: (id: string) => void;
}

export function EndInspector({ node, def, onChange, onEdgesChange, readOnly, onSelectNode }: Props) {
  const scaffolding = useInspectorScaffolding({
    node, def, templatedStrings: [],
    // End nodes can never have outgoing edges by contract — suppress the
    // outgoing-paths slot so the inspector doesn't render an empty section.
    suppressOutgoingPaths: true,
    onSelectNode, onEdgesChange, readOnly,
  });

  return (
    <div className="space-y-4 text-sm">
      <InspectorTitle title="End" nodeId={node.id} type="end" />
      {scaffolding.warnings}
      <Field label="Label" hint="Names this outcome, e.g. Success or Cancelled.">
        <input
          type="text"
          aria-label="Label"
          className={FIELD_INPUT}
          value={node.data.label ?? ''}
          placeholder="End"
          disabled={readOnly}
          maxLength={200}
          onChange={e => onChange({ ...node, data: { label: e.target.value } })}
        />
      </Field>
      {scaffolding.incomingPaths}
    </div>
  );
}
