import { useEffect, useRef, useState } from 'react';
import { Folder } from 'lucide-react';
import type { WorkflowNode, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';
import { Field, FIELD_INPUT, FIELD_MONO, FieldSelect, FIELD_TEXTAREA, FIELD_TEXTAREA_MONO, tag } from './Field';
import { SwitchRow } from '../../settings/settingsForm';
import { FolderPickerModal } from './FolderPickerModal';
import { useInspectorScaffolding } from './InspectorScaffolding';
import { InspectorTitle } from './InspectorTitle';
import { nextTerminalId } from './nextTerminalId';
import { TemplateHelpers, type TemplatePreset, type TemplateVariable } from './TemplateHelpers';

type TerminalNode = Extract<WorkflowNode, { type: 'terminal' }>;

// Quick-fill recipes for the most common interactive CLIs. Keep this list
// short — the inspector's primary surface should stay minimal. The strings
// here must use the dot-path placeholder syntax that the workflow's
// `resolveShellCommand` understands (see server/src/workflow/templating.ts).
const CLAUDE_COMMAND =
  'claude {{$job.allTaskDetails}} --dangerously-skip-permissions --name task:{{$job.taskId}}';

// Start-or-resume, mirroring server/src/workflow/templates.ts (buildCodexKickoffCommand).
// Codex has no named sessions, so the engine pins the task's session id and hands it over
// as {{$coder.sessionId}} — empty on the first launch, the task's own session after that.
// A flat `codex {{$job.allTaskDetails}}` restarts the work from the ticket on every restart.
const CODEX_COMMAND =
  'S={{$coder.sessionId}}; if [ -n "$S" ]; then codex resume "$S" --sandbox danger-full-access --ask-for-approval never; ' +
  'else codex --sandbox danger-full-access --ask-for-approval never {{$job.allTaskDetails}}; fi';

const COMMAND_PRESETS: ReadonlyArray<TemplatePreset> = [
  {
    label: 'claude',
    value: CLAUDE_COMMAND,
    hint: 'Claude Code with the task block as the seed prompt',
  },
  {
    label: 'codex',
    value: CODEX_COMMAND,
    hint: 'OpenAI Codex CLI — resumes the task’s session, or starts fresh on the first run',
  },
];

/**
 * Which coder a preset launches. Picking a preset sets the node's `liveCoder.kind`
 * along with the command, so the two can't drift apart — a codex command tagged
 * `claude` would make the engine watch for the wrong process and leave
 * `{{$coder.sessionId}}` unresolvable. This is an exact match on our own preset
 * strings (the user clicked the button), never a guess at a hand-written command.
 */
const PRESET_CODER: ReadonlyMap<string, 'claude' | 'codex'> = new Map([
  [CLAUDE_COMMAND, 'claude' as const],
  [CODEX_COMMAND, 'codex' as const],
]);

// Starter prompts for the agentic loop. Kept short — they're templates a user
// can paste and edit, not finished recipes.
const INSTRUCTION_PRESETS: ReadonlyArray<TemplatePreset> = [
  {
    label: 'implement task',
    value:
      'Implement the following task end-to-end. Use the task block as the spec, run whatever shell commands you need, and stop when it is fully done.\n\n{{$job.allTaskDetails}}',
    hint: 'Seed the agent loop with the full task block and let it drive',
  },
  {
    label: 'investigate',
    value:
      'Investigate "{{$job.taskTitle}}" using the terminal. Do NOT make changes — read files, run grep/ls/cat, and report findings.',
    hint: 'Read-only diagnostic loop',
  },
  {
    label: 'run tests',
    value:
      'Run the project test suite. Route to the "passed" edge if everything is green, otherwise route to "failed" with a summary of what broke.',
    hint: 'CI-style routing based on test outcome',
  },
];

// Variables exposed by the run's `$job` context — see JobContextResolver in
// server/src/workflow/jobContextResolver.ts. Mirror that list here so the
// inspector and the runtime stay in sync; if a key is added there, add it
// here too (this is the only place users can discover them).
const JOB_VARIABLES: ReadonlyArray<TemplateVariable> = [
  { path: '$job.allTaskDetails',  desc: 'Full task block (title + description + comments)' },
  { path: '$job.taskTitle',       desc: 'Todo title' },
  { path: '$job.taskDescription', desc: 'Todo description' },
  { path: '$job.taskId',          desc: 'Todo id (canonical UUID)' },
  { path: '$job.jobId',           desc: 'Job id' },
  { path: '$job.agentName',       desc: "Agent's display name" },
  { path: '$job.projectPath',     desc: "Project's starting folder" },
  { path: '$job.channelId',       desc: 'Backing chat channel id' },
];

interface Props {
  node: TerminalNode;
  def: WorkflowDefinition;
  onChange: (n: TerminalNode) => void;
  onEdgesChange?: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
  onSelectNode?: (id: string) => void;
  /** All workflow nodes — used to compute the next available terminal_<N> id. */
  allNodes?: WorkflowNode[];
  /** Project/agent home folder, used as the picker's default and "Home" target. */
  homePath?: string;
}

export function TerminalInspector({
  node,
  def,
  onChange,
  onEdgesChange,
  readOnly,
  onSelectNode,
  allNodes = [],
  homePath,
}: Props) {
  const update = (data: Partial<TerminalNode['data']>) =>
    onChange({ ...node, data: { ...node.data, ...data } });

  /**
   * Set the command, and — when it is one of our coder presets — tag the node with
   * the coder that preset launches. Without the tag the engine would not resolve
   * `{{$coder.sessionId}}` (the codex preset would fail at launch) and would watch
   * the process tree for the wrong CLI.
   */
  const applyCommand = (next: string) => {
    const presetKind = PRESET_CODER.get(next);
    update(presetKind ? { command: next, liveCoder: { kind: presetKind } } : { command: next });
  };

  // Mode signals (mirrors server/src/workflow/executors/terminal.ts):
  //   Instructions blank             → deterministic — Command is written and the node completes.
  //   Instructions set               → agentic loop with terminal_run/terminal_read + route.
  //   Instructions + Command both set→ Command is written first, then the agentic loop runs.
  const hasCommand      = !!(node.data.command      ?? '').trim();
  const hasInstructions = !!(node.data.instructions ?? '').trim();
  const willRunAgentLoop = hasInstructions;

  const [pickerOpen, setPickerOpen] = useState(false);
  const commandInputRef = useRef<HTMLTextAreaElement | null>(null);
  const instructionsInputRef = useRef<HTMLTextAreaElement | null>(null);

  const scaffolding = useInspectorScaffolding({
    node,
    def,
    // The Command is the node's most heavily templated string — and it was the one
    // string NOT being checked, so a typo'd `{{...}}` in it sailed past the save-time
    // validator and died at run time with UnresolvedReferenceError instead.
    templatedStrings: [node.data.command ?? '', node.data.instructions ?? '', node.data.cwd ?? ''],
    onSelectNode,
    onEdgesChange,
    readOnly,
  });

  useEffect(() => {
    if (node.data.terminalId !== undefined) return;
    const otherIds = allNodes
      .filter(n => n.type === 'terminal' && n.id !== node.id)
      .map(n => (n.data as TerminalNode['data']).terminalId);
    update({ terminalId: nextTerminalId(otherIds) });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <div className="space-y-4 text-sm">
      <InspectorTitle title="Terminal" nodeId={node.id} type="terminal" />
      {scaffolding.warnings}
      {scaffolding.incomingPaths}

      <Field label="Label">
        <input
          aria-label="Label"
          className={FIELD_INPUT}
          value={(node.data as { label?: string }).label ?? ''}
          disabled={readOnly}
          maxLength={200}
          placeholder="Shown on the canvas"
          onChange={e => update({ label: e.target.value || undefined } as Partial<TerminalNode['data']>)}
        />
      </Field>

      <Field
        label="Instructions"
        aside={willRunAgentLoop && (
          <span
            title="With instructions, this node runs an agent loop (terminal_run / terminal_read) and picks its own outgoing path. A Command, if set, is typed first. Costs more tokens than a plain command."
            className={tag(true)}
          >
            Agent loop
          </span>
        )}
        hint={hasCommand && hasInstructions ? 'The command runs first, then the agent takes over.' : undefined}
      >
        <textarea
          ref={instructionsInputRef}
          aria-label="Instructions"
          rows={4}
          className={FIELD_TEXTAREA}
          value={node.data.instructions ?? ''}
          disabled={readOnly}
          placeholder="What the agent should do. Leave blank to just run the command."
          onChange={e => update({ instructions: e.target.value || undefined })}
        />
        <TemplateHelpers
          value={node.data.instructions ?? ''}
          onChange={next => update({ instructions: next || undefined })}
          inputRef={instructionsInputRef}
          presets={INSTRUCTION_PRESETS}
          variables={JOB_VARIABLES}
          readOnly={readOnly}
        />
      </Field>

      <Field
        label="Command"
        aside={
          hasCommand && !hasInstructions ? (
            <span title="Typed into the terminal as is. The node moves on once it is sent; it does not wait for the command to finish." className={tag()}>
              runs as typed
            </span>
          ) : hasCommand && hasInstructions ? (
            <span title="Typed into the terminal first, then the agent loop takes over." className={tag(true)}>
              runs first
            </span>
          ) : undefined
        }
      >
        <textarea
          ref={commandInputRef}
          aria-label="Command"
          rows={4}
          className={FIELD_TEXTAREA_MONO}
          value={node.data.command ?? ''}
          disabled={readOnly}
          placeholder="claude, npm run dev, ./scripts/test.sh"
          onChange={e => {
            // Store the literal shell command source. The server's terminal
            // executor template-expands `{{...}}` placeholders with shell
            // escaping inline and types the result into the PTY, so flags,
            // pipes, and `&&` stay shell-syntax — see `resolveShellCommand`.
            update({ command: e.target.value });
          }}
        />
        <TemplateHelpers
          value={node.data.command ?? ''}
          onChange={applyCommand}
          inputRef={commandInputRef}
          presets={COMMAND_PRESETS}
          variables={JOB_VARIABLES}
          readOnly={readOnly}
        />
      </Field>

      <Field
        label="Coder"
        hint="Must match the CLI the command starts."
        help={<>Lets the engine skip the launch when that coder is already running here, and resolve <code>{'{{$coder.sessionId}}'}</code> — the session to resume, which is how a Codex job keeps its conversation across restarts. Leave <em>None</em> for an ordinary command.</>}
      >
        <FieldSelect
          aria-label="Coder"
          value={node.data.liveCoder?.kind ?? ''}
          disabled={readOnly}
          onChange={e => {
            const kind = e.target.value as '' | 'claude' | 'codex';
            update({ liveCoder: kind ? { kind } : undefined });
          }}
        >
          <option value="">None</option>
          <option value="claude">Claude Code</option>
          <option value="codex">Codex</option>
        </FieldSelect>
      </Field>

      <SwitchRow
        label="Wait and capture output"
        hint={<>Exposes <code className="text-slate-300">{'{{node.output}}'}</code> and <code className="text-slate-300">{'{{node.exitCode}}'}</code> downstream.</>}
        help="Off: launch and move on — for interactive or long-running sessions (Claude Code, dev servers). On: wait for the command to exit — for short checks you branch on."
        on={node.data.captureOutput ?? false}
        disabled={readOnly}
        onToggle={on => update({ captureOutput: on })}
      />

      <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] gap-3">
        <Field label="Terminal ID">
          <input
            aria-label="Terminal ID"
            type="text"
            className={FIELD_MONO}
            value={node.data.terminalId ?? ''}
            disabled={readOnly}
            onChange={e => update({ terminalId: e.target.value })}
          />
        </Field>

        <Field label="Working directory">
          <div className="flex items-center gap-1">
            <input
              aria-label="Working Directory"
              type="text"
              className={`${FIELD_MONO} min-w-0`}
              value={node.data.cwd ?? ''}
              disabled={readOnly}
              onChange={e => update({ cwd: e.target.value || undefined })}
            />
            {!readOnly && (
              <button
                type="button"
                aria-label="folder picker"
                title="Pick a folder"
                onClick={() => setPickerOpen(true)}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-700/60 hover:text-slate-100"
              >
                <Folder className="h-4 w-4" />
              </button>
            )}
          </div>
        </Field>
      </div>

      {scaffolding.outgoingPaths}

      <FolderPickerModal
        open={pickerOpen}
        initialPath={node.data.cwd ?? ''}
        homePath={homePath}
        onPick={picked => {
          update({ cwd: picked });
          setPickerOpen(false);
        }}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );
}
