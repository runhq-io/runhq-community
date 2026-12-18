import type { WorkflowNode, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';
import { Field, FIELD_MONO, FIELD_TEXTAREA } from './Field';
import { useInspectorScaffolding } from './InspectorScaffolding';
import { labelForNode } from './nodeLabel';
import { InspectorTitle } from './InspectorTitle';

// Router node type is no longer in the protocol union, but persisted workflows
// may still contain router nodes. We use a local structural type instead of
// Extract<WorkflowNode, { type: 'router' }> (which resolves to never).
type RouterNode = {
  id: string;
  type: 'router';
  position: { x: number; y: number };
  data: { instructions?: string };
  addedBy?: 'human' | 'agent';
  addedInRunId?: string;
};

interface Props {
  node: RouterNode;
  def: WorkflowDefinition;
  edges: WorkflowEdge[];
  onChange: (n: RouterNode) => void;
  /** Replace the full edge list (caller diffs and applies). */
  onEdgesChange: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
  onSelectNode?: (id: string) => void;
}

export function RouterInspector({ node, def, edges, onChange, onEdgesChange, readOnly, onSelectNode }: Props) {
  const outgoing = edges.filter(e => e.source === node.id);

  // Router routes by interpolating each outgoing edge's `description` with
  // run ctx (via safeInterpolate), plus its own `instructions`. Both are
  // templated strings — feed both into the warnings checker.
  const edgeDescriptions = outgoing.map(e => e.data?.description ?? '');
  const scaffolding = useInspectorScaffolding({
    node: node as unknown as WorkflowNode,
    def,
    templatedStrings: [node.data.instructions ?? '', ...edgeDescriptions],
    suppressOutgoingPaths: true,
    onSelectNode,
  });

  const updateEdge = (edgeId: string, patch: Partial<NonNullable<WorkflowEdge['data']>>) => {
    onEdgesChange(
      edges.map(e =>
        e.id === edgeId
          ? { ...e, data: { ...e.data, ...patch } }
          : e,
      ),
    );
  };

  return (
    <div className="space-y-4 text-sm">
      <InspectorTitle title="Router" nodeId={node.id} type="router" />
      {scaffolding.warnings}
      {scaffolding.incomingPaths}

      <Field label="Instructions">
        <textarea
          rows={3}
          aria-label="Instructions"
          className={FIELD_TEXTAREA}
          value={node.data.instructions ?? ''}
          disabled={readOnly}
          placeholder="Optional context for the choice, e.g. prioritise speed over cost."
          onChange={e => onChange({ ...node, data: { ...node.data, instructions: e.target.value } })}
        />
      </Field>

      <div className="border-t border-slate-700/70 pt-4">
        <h4 className="mb-1.5 text-xs font-medium text-slate-300">Outgoing paths</h4>
        {outgoing.length === 0 ? (
          <p className="text-xs text-slate-400">No outgoing paths yet — drag from this node to add one.</p>
        ) : (
          <ul className="space-y-2">
            {outgoing.map(e => {
              const peer = def.nodes.find(n => n.id === e.target);
              const label = peer ? labelForNode(peer) : '(deleted node)';
              const isDefault = e.data?.isDefault === true;
              return (
                <li key={e.id} className="space-y-2 rounded-lg border border-slate-700 bg-slate-900/60 p-3">
                  <div className="text-sm text-slate-200">→ {label}</div>
                  <textarea
                    rows={2}
                    aria-label={`Description for path to ${label}`}
                    className={FIELD_TEXTAREA}
                    value={e.data?.description ?? ''}
                    disabled={readOnly}
                    placeholder={`When to take this path. Use {{nodeId.field}} for run data.`}
                    onChange={ev => updateEdge(e.id, { description: ev.target.value })}
                  />
                  <div>
                    <label className="mb-1 block text-xs font-medium text-slate-300">Condition</label>
                    <input
                      type="text"
                      aria-label={`Condition for path to ${label}`}
                      className={FIELD_MONO}
                      value={e.data?.condition ?? ''}
                      disabled={readOnly}
                      placeholder={`priority == "high"`}
                      onChange={ev => updateEdge(e.id, { condition: ev.target.value || undefined })}
                    />
                    <p className="mt-1 text-xs text-slate-400">Optional. When true, this path is taken without asking the model.</p>
                  </div>
                  <label className="flex items-center gap-2 text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={isDefault}
                      disabled={readOnly}
                      onChange={ev => updateEdge(e.id, { isDefault: ev.target.checked })}
                    />
                    <span>Default — taken when no other path fits</span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
