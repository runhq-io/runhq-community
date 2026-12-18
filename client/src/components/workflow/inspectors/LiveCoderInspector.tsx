import type { WorkflowNode, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';
import { Field, FIELD_INPUT, FIELD_MONO, FieldSelect, FIELD_TEXTAREA_MONO } from './Field';
import { useInspectorScaffolding } from './InspectorScaffolding';
import { InspectorTitle } from './InspectorTitle';

type LiveCoderNode = Extract<WorkflowNode, { type: 'live-coder' }>;

interface Props {
  node: LiveCoderNode;
  def: WorkflowDefinition;
  onChange: (n: LiveCoderNode) => void;
  onEdgesChange?: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
  onSelectNode?: (id: string) => void;
}

export function LiveCoderInspector({ node, def, onChange, onEdgesChange, readOnly, onSelectNode }: Props) {
  const scaffolding = useInspectorScaffolding({
    node, def,
    templatedStrings: [node.data.command ?? ''],
    onSelectNode, onEdgesChange, readOnly,
  });

  const update = (data: Partial<LiveCoderNode['data']>) =>
    onChange({ ...node, data: { ...node.data, ...data } });

  return (
    <div className="space-y-4 text-sm">
      <InspectorTitle title="Live coder" nodeId={node.id} type="live-coder" />
      {scaffolding.warnings}

      <p className="text-xs text-slate-400">Passes a live-chat message to the running coder, or starts it with the message.</p>

      <Field
        label="Coder"
        help="How a message is typed into the already-running coder (Claude: a line + Enter; Codex: bracketed paste + Enter)."
      >
        <FieldSelect
          aria-label="Coder"
          value={node.data.kind}
          disabled={readOnly}
          onChange={e => update({ kind: e.target.value as 'claude' | 'codex' })}
        >
          <option value="claude">Claude Code</option>
          <option value="codex">Codex</option>
        </FieldSelect>
      </Field>

      <Field
        label="Start command"
        hint="Used when the coder isn’t running. Blank uses the default."
        help={<>Wakes the coder with the message inline so it submits on launch. Variables: <code>{'{{$trigger.message}}'}</code> (the message), <code>{'{{$job.taskId}}'}</code>, <code>{'{{$job.gitWorktreePath}}'}</code>, <code>{'{{$coder.sessionId}}'}</code> (Codex resume id). The <code>cd</code> into the worktree is added for you.</>}
      >
        <textarea
          aria-label="Start command"
          rows={3}
          className={FIELD_TEXTAREA_MONO}
          value={node.data.command ?? ''}
          disabled={readOnly}
          maxLength={8000}
          placeholder="claude --resume task:{{$job.taskId}} {{$trigger.message}} --dangerously-skip-permissions"
          onChange={e => update({ command: e.target.value || undefined })}
        />
      </Field>

      <div className="grid grid-cols-2 gap-3">
        <Field label="Terminal ID" help="The terminal to deliver into — match the Terminal node that starts the coder.">
          <input
            type="text"
            aria-label="Terminal ID"
            className={FIELD_MONO}
            value={node.data.terminalId ?? ''}
            disabled={readOnly}
            maxLength={64}
            placeholder="terminal_1"
            onChange={e => update({ terminalId: e.target.value || undefined })}
          />
        </Field>

        <Field label="Label">
          <input
            type="text"
            aria-label="Label"
            className={FIELD_INPUT}
            value={node.data.label ?? ''}
            disabled={readOnly}
            maxLength={200}
            placeholder="Live coder"
            onChange={e => update({ label: e.target.value || undefined })}
          />
        </Field>
      </div>

      {scaffolding.incomingPaths}
      {scaffolding.outgoingPaths}
    </div>
  );
}
