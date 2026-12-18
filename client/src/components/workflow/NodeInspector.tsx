import type { WorkflowNode, WorkflowEdge, WorkflowDefinition } from '@runhq/server-protocol';
import { useMemo } from 'react';
import { TriggerInspector } from './inspectors/TriggerInspector';
import { AgentInspector } from './inspectors/AgentInspector';
import { TerminalInspector } from './inspectors/TerminalInspector';
import { HttpInspector } from './inspectors/HttpInspector';
import { FileInspector } from './inspectors/FileInspector';
import { ChatInspector } from './inspectors/ChatInspector';
import { RouterInspector } from './inspectors/RouterInspector';
import { WorktreeInspector } from './inspectors/WorktreeInspector';
import { LiveCoderInspector } from './inspectors/LiveCoderInspector';
import { EndInspector } from './inspectors/EndInspector';
import { NodeSecretsPanel } from './NodeSecretsPanel';

interface Props {
  node: WorkflowNode | null;
  edges: WorkflowEdge[];
  nodes: WorkflowNode[];
  onChange: (n: WorkflowNode) => void;
  onEdgesChange: (edges: WorkflowEdge[]) => void;
  readOnly?: boolean;
  agentId?: string;
  onSelectNode?: (id: string) => void;
  /** Parent project/agent's home folder — passed to nodes that surface a folder picker. */
  homePath?: string;
  /**
   * Dot-paths the surrounding editor wants spotlighted in the active
   * inspector (credential-request flow). Only the HTTP inspector consumes
   * structured field paths today.
   */
  highlightFields?: string[];
  /**
   * The project this workflow belongs to, when known. When set, secret-consuming
   * node types render a `NodeSecretsPanel` editing the PROJECT's Secret Variables
   * (`<projectFolder>/.env`, shared across the project). Callers without a project
   * context (e.g. server-wide agent graph templates) leave this undefined and the
   * panel simply does not render.
   */
  projectId?: string;
  /**
   * When set, the trigger inspector renders a "Run" button that fires that
   * specific trigger node. The handler (owned by the job workspace) takes the
   * trigger node id and drives confirmation + run navigation. Only meaningful
   * for job-bound graphs; agent-template editors leave it undefined.
   */
  onRunTrigger?: (triggerNodeId: string) => void;
  /** True while a manual run is being created — spins/disables the Run button. */
  running?: boolean;
  /** Disable the Run button (e.g. unsaved/invalid graph). */
  runDisabled?: boolean;
  /** Tooltip explaining why Run is disabled. */
  runDisabledReason?: string;
}

/**
 * Provenance, said only when it is news: a node the agent added (a node a
 * person made needs no label — and a person's edit hands an agent node over
 * to them, see WorkflowEditor.handleNodeChange).
 */
function ProvenanceLine({ node }: { node: WorkflowNode }): JSX.Element | null {
  if (node.addedBy !== 'agent') return null;
  return (
    <p className="pr-8 text-xs text-slate-400">
      Added by the agent
      {node.addedInRunId && <span className="text-slate-500"> · run {node.addedInRunId}</span>}
    </p>
  );
}

/**
 * Node types whose executors consume project Secret Variables (via
 * `{{secret.NAME}}` templating, env injection, or the chat `read_secret` tool).
 * The `NodeSecretsPanel` is only shown for these — `trigger`/`end` just
 * fire/terminate the graph and `file` does not draw on secrets.
 */
const SECRET_CONSUMING_TYPES = new Set(['http', 'terminal', 'chat']);

/**
 * Renders the appropriate type-specific inspector for the selected node and
 * appends a project-scoped `NodeSecretsPanel` below it for the node types whose
 * executors consume Secret Variables (when a project context is available).
 */
export function NodeInspector({
  node,
  edges,
  nodes,
  onChange,
  onEdgesChange,
  readOnly,
  agentId,
  onSelectNode,
  homePath,
  highlightFields,
  projectId,
  onRunTrigger,
  running,
  runDisabled,
  runDisabledReason,
}: Props) {
  // Memoised so the typed inspectors re-render only when the static graph
  // shape actually changes — connected paths / reference warnings all
  // derive from this.
  const def = useMemo<WorkflowDefinition>(() => ({ nodes, edges }), [nodes, edges]);

  if (!node) {
    return <div className="p-5 text-sm text-slate-400">Select a node to edit.</div>;
  }

  // Cast to `any` for the legacy-type switch arms below. The `WorkflowNode`
  // discriminated union no longer includes 'agent' or 'router' (removed in
  // Task 16/17), but persisted workflow JSON may still contain those types
  // until a migration runs. We keep the render arms so those workflows can
  // still be displayed and edited without crashing the inspector.
  const nodeType = (node as any).type as string;

  /** Per-type inspector body (rendered above the shared NodeSecretsPanel). */
  function renderTypeBody() {
    switch (nodeType) {
      case 'trigger':
        return (
          <TriggerInspector
            node={node as Extract<WorkflowNode, { type: 'trigger' }>}
            def={def}
            onChange={onChange}
            onEdgesChange={onEdgesChange}
            readOnly={readOnly}
            agentId={agentId}
            onSelectNode={onSelectNode}
            onRun={onRunTrigger}
            running={running}
            runDisabled={runDisabled}
            runDisabledReason={runDisabledReason}
          />
        );
      case 'agent':
        return (
          <AgentInspector
            node={node as any}
            def={def}
            onChange={onChange as any}
            onEdgesChange={onEdgesChange}
            readOnly={readOnly}
            onSelectNode={onSelectNode}
          />
        );
      case 'terminal':
        return (
          <TerminalInspector
            node={node as Extract<WorkflowNode, { type: 'terminal' }>}
            def={def}
            onChange={onChange}
            onEdgesChange={onEdgesChange}
            readOnly={readOnly}
            onSelectNode={onSelectNode}
            allNodes={nodes}
            homePath={homePath}
          />
        );
      case 'http':
        return (
          <HttpInspector
            node={node as Extract<WorkflowNode, { type: 'http' }>}
            def={def}
            onChange={onChange}
            onEdgesChange={onEdgesChange}
            readOnly={readOnly}
            onSelectNode={onSelectNode}
            highlightFields={highlightFields}
          />
        );
      case 'file':
        return (
          <FileInspector
            node={node as Extract<WorkflowNode, { type: 'file' }>}
            def={def}
            onChange={onChange}
            onEdgesChange={onEdgesChange}
            readOnly={readOnly}
            onSelectNode={onSelectNode}
          />
        );
      case 'chat':
        return (
          <ChatInspector
            node={node as Extract<WorkflowNode, { type: 'chat' }>}
            def={def}
            onChange={onChange}
            onEdgesChange={onEdgesChange}
            readOnly={readOnly}
            onSelectNode={onSelectNode}
          />
        );
      case 'router':
        return (
          <RouterInspector
            node={node as any}
            def={def}
            edges={edges}
            onChange={onChange as any}
            onEdgesChange={onEdgesChange}
            readOnly={readOnly}
            onSelectNode={onSelectNode}
          />
        );
      case 'worktree':
        return (
          <WorktreeInspector
            node={node as Extract<WorkflowNode, { type: 'worktree' }>}
            def={def}
            onChange={onChange}
            onEdgesChange={onEdgesChange}
            readOnly={readOnly}
            onSelectNode={onSelectNode}
          />
        );
      case 'live-coder':
        return (
          <LiveCoderInspector
            node={node as Extract<WorkflowNode, { type: 'live-coder' }>}
            def={def}
            onChange={onChange}
            onEdgesChange={onEdgesChange}
            readOnly={readOnly}
            onSelectNode={onSelectNode}
          />
        );
      case 'end':
        return (
          <EndInspector
            node={node as Extract<WorkflowNode, { type: 'end' }>}
            def={def}
            onChange={onChange}
            onEdgesChange={onEdgesChange}
            readOnly={readOnly}
            onSelectNode={onSelectNode}
          />
        );
      default:
        return <div className="text-sm text-slate-400">Unknown node type: {nodeType}</div>;
    }
  }

  return (
    <div className="space-y-4 p-5">
      <ProvenanceLine node={node} />
      {renderTypeBody()}
      {/* Project Secret Variables — only for node types whose executors consume
          secrets, and only when a project context is known. */}
      {SECRET_CONSUMING_TYPES.has(nodeType) && projectId && (
        <>
          <hr className="border-slate-700/70" />
          <NodeSecretsPanel projectId={projectId} />
        </>
      )}
    </div>
  );
}
