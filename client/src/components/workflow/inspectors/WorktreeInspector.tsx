import type { WorkflowNode, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';
import { Field, FIELD_INPUT, FIELD_MONO } from './Field';
import { useInspectorScaffolding } from './InspectorScaffolding';
import { InspectorTitle } from './InspectorTitle';

type WorktreeNode = Extract<WorkflowNode, { type: 'worktree' }>;

interface Props {
  node: WorktreeNode;
  def: WorkflowDefinition;
  onChange: (n: WorktreeNode) => void;
  onEdgesChange?: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
  onSelectNode?: (id: string) => void;
}

export function WorktreeInspector({ node, def, onChange, onEdgesChange, readOnly, onSelectNode }: Props) {
  const scaffolding = useInspectorScaffolding({
    node, def,
    // baseBranch + branchName support {{$job.*}} templating — spotlight them.
    templatedStrings: [node.data.baseBranch ?? '', node.data.branchName ?? ''],
    onSelectNode, onEdgesChange, readOnly,
  });

  const update = (data: Partial<WorktreeNode['data']>) =>
    onChange({ ...node, data: { ...node.data, ...data } });

  return (
    <div className="space-y-4 text-sm">
      <InspectorTitle title="Worktree" nodeId={node.id} type="worktree" />
      {scaffolding.warnings}

      <p className="text-xs text-slate-400">
        Gives the job its own branch and worktree; later terminals run inside it. Branch: <code className="text-slate-300">{'{{$job.gitBranch}}'}</code>.
      </p>

      <Field label="Label">
        <input
          type="text"
          aria-label="Label"
          className={FIELD_INPUT}
          value={node.data.label ?? ''}
          disabled={readOnly}
          maxLength={200}
          placeholder="Branch + worktree"
          onChange={e => update({ label: e.target.value || undefined })}
        />
      </Field>

      <Field label="Base branch" hint={<>Blank uses the project’s default branch. Supports <code>{'{{$job.*}}'}</code>.</>}>
        <input
          type="text"
          aria-label="Base branch"
          className={FIELD_MONO}
          value={node.data.baseBranch ?? ''}
          disabled={readOnly}
          maxLength={200}
          placeholder="main"
          onChange={e => update({ baseBranch: e.target.value || undefined })}
        />
      </Field>

      <Field label="Branch name" help="The default, ticket-<task id>, is how RunHQ links the pull request to its task — change it with care. Supports {{$job.*}}.">
        <input
          type="text"
          aria-label="Branch name"
          className={FIELD_MONO}
          value={node.data.branchName ?? ''}
          disabled={readOnly}
          maxLength={200}
          placeholder="ticket-<task id>"
          onChange={e => update({ branchName: e.target.value || undefined })}
        />
      </Field>

      {scaffolding.incomingPaths}
      {scaffolding.outgoingPaths}
    </div>
  );
}
