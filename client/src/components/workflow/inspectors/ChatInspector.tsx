import type { WorkflowNode, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';
import { Field, FIELD_INPUT, FIELD_TEXTAREA, tag } from './Field';
import { useInspectorScaffolding } from './InspectorScaffolding';
import { InspectorTitle } from './InspectorTitle';

type ChatNode = Extract<WorkflowNode, { type: 'chat' }>;

interface Props {
  node: ChatNode;
  def: WorkflowDefinition;
  onChange: (n: ChatNode) => void;
  onEdgesChange?: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
  onSelectNode?: (id: string) => void;
}

/**
 * Inspector for the pure-reasoning `chat` node. Instructions are required by
 * the schema — the node has no other configurable surface. Routing happens
 * via outgoing edges like every other node.
 */
export function ChatInspector({ node, def, onChange, onEdgesChange, readOnly, onSelectNode }: Props) {
  const update = (data: Partial<ChatNode['data']>) => onChange({ ...node, data: { ...node.data, ...data } });
  const scaffolding = useInspectorScaffolding({
    node, def,
    templatedStrings: [node.data.instructions ?? ''],
    onSelectNode, onEdgesChange, readOnly,
  });

  return (
    <div className="space-y-4 text-sm">
      <InspectorTitle title="Chat" nodeId={node.id} type="chat" />
      {scaffolding.warnings}
      {scaffolding.incomingPaths}
      <Field label="Label">
        <input
          type="text"
          aria-label="Label"
          className={FIELD_INPUT}
          value={node.data.label ?? ''}
          placeholder="Shown on the canvas"
          disabled={readOnly}
          maxLength={200}
          onChange={e => update({ label: e.target.value || undefined })}
        />
      </Field>
      <Field
        label="Instructions"
        aside={
          <span
            title="Chat is always an agent loop. It has no work tools — it thinks, may ask_user / modify_workflow, and routes."
            className={tag(true)}
          >
            Agent loop
          </span>
        }
        help="Required. The model reasons over these instructions with no shell, HTTP or file tools — for those, use a typed node and give it instructions."
      >
        <textarea
          aria-label="Instructions"
          rows={8}
          className={FIELD_TEXTAREA}
          value={node.data.instructions ?? ''}
          disabled={readOnly}
          placeholder="What to reason about. Use {{nodeId.field}} for upstream values."
          onChange={e => update({ instructions: e.target.value })}
        />
      </Field>
      {scaffolding.outgoingPaths}
    </div>
  );
}
