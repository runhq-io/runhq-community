import { useRef } from 'react';
import type { WorkflowNode, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';
import { Field, FIELD_INPUT, FIELD_MONO, FIELD_TEXTAREA, tag } from './Field';
import { useInspectorScaffolding } from './InspectorScaffolding';
import { InspectorTitle } from './InspectorTitle';
import { TemplateHelpers, type TemplatePreset } from './TemplateHelpers';
import { availableTemplateVariables } from './availableVariables';

type FileNode = Extract<WorkflowNode, { type: 'file' }>;

// File-domain path presets. Daily-cron pipelines (the production shape) want a
// dated leaf so each scheduled run writes to its own file instead of clobbering
// yesterday's; both presets rely on the engine-seeded `{{$date}}` builtin (see
// `server/src/workflow/engine.ts`). Keep this list short — the inspector's job
// is a kickstart, not a recipe book.
const PATH_PRESETS: ReadonlyArray<TemplatePreset> = [
  {
    label: 'dated draft',
    value: 'drafts/{{$date}}-untitled.md',
    hint: 'One Markdown draft per day, named by today\'s UTC date',
  },
  {
    label: 'dated log',
    value: 'logs/{{$date}}.log',
    hint: 'Append-style log, partitioned by UTC date',
  },
];

interface Props {
  node: FileNode;
  def: WorkflowDefinition;
  onChange: (n: FileNode) => void;
  onEdgesChange?: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
  onSelectNode?: (id: string) => void;
}

export function FileInspector({ node, def, onChange, onEdgesChange, readOnly, onSelectNode }: Props) {
  const update = (data: Partial<FileNode['data']>) => onChange({ ...node, data: { ...node.data, ...data } });
  const hasInstructions = !!(node.data.instructions ?? '').trim();
  const scaffolding = useInspectorScaffolding({
    node, def,
    templatedStrings: [node.data.instructions ?? '', node.data.path],
    onSelectNode,
    onEdgesChange,
    readOnly,
  });

  // Picker variables — derived from the canvas's reachability analysis so
  // upstream-node fields (e.g. {{wnode_X.title}} from a chat node) show up
  // alongside the well-known builtins ($date, $now, $job.*). Single source
  // of truth shared with the inspector validator (`findUnresolvedReferences`).
  const variables = availableTemplateVariables(def, node.id);

  const instructionsInputRef = useRef<HTMLTextAreaElement>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);

  return (
    <div className="space-y-4 text-sm">
      <InspectorTitle title="File" nodeId={node.id} type="file" />
      {scaffolding.warnings}
      {scaffolding.incomingPaths}
      <Field label="Label">
        <input
          aria-label="Label"
          className={FIELD_INPUT}
          value={node.data.label ?? ''}
          disabled={readOnly}
          maxLength={200}
          placeholder="Shown on the canvas"
          onChange={e => update({ label: e.target.value || undefined })}
        />
      </Field>
      <Field
        label="Instructions"
        aside={hasInstructions && (
          <span title="With instructions, this node runs an agent loop with its tools and picks its own outgoing path. Costs more tokens than a plain step." className={tag(true)}>
            Agent loop
          </span>
        )}
      >
        <textarea
          ref={instructionsInputRef}
          aria-label="Instructions"
          rows={6}
          className={FIELD_TEXTAREA}
          value={node.data.instructions ?? ''}
          disabled={readOnly}
          placeholder="What to do with the file and how to route on the result. Use {{nodeId.field}} for upstream values."
          onChange={e => update({ instructions: e.target.value || undefined })}
        />
        <TemplateHelpers
          value={node.data.instructions ?? ''}
          onChange={next => update({ instructions: next || undefined })}
          inputRef={instructionsInputRef}
          presets={[]}
          variables={variables}
          readOnly={readOnly}
        />
      </Field>
      <Field label="Path" hint="Relative to the project. Supports {{nodeId.field}}.">
        <input
          ref={pathInputRef}
          aria-label="Path"
          className={FIELD_MONO}
          value={node.data.path}
          disabled={readOnly}
          onChange={e => update({ path: e.target.value })}
          placeholder="src/index.ts"
        />
        <TemplateHelpers
          value={node.data.path}
          onChange={next => update({ path: next })}
          inputRef={pathInputRef}
          presets={PATH_PRESETS}
          variables={variables}
          readOnly={readOnly}
        />
      </Field>
      {scaffolding.outgoingPaths}
    </div>
  );
}
