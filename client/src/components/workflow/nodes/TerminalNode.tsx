import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useNodeRuntimeState } from '../CanvasRuntimeContext';
import { usePrefersReducedMotion } from '../../../hooks/usePrefersReducedMotion';
import { runtimeStateToClass } from './nodeRuntimeClass';
import { NodeFrame, NODE_BODY } from './NodeHeader';

export function TerminalNode({ id, data, selected }: NodeProps) {
  const d = data as {
    command?: string;
    instructions?: string;
    label?: string;
  };
  // Body prefers an explicit label first (friendly user-set name); then
  // Instructions (which describes the agent's goal) since with Instructions
  // the node runs the agent loop and Command just kicks the PTY off; falls
  // back to Command when only Command is set (deterministic mode).
  const label = d.label?.trim();
  const commandText = (d.command ?? '').trim();
  const instructionsText = (d.instructions ?? '').trim();
  const body = label || instructionsText || commandText;
  const truncated = body.length > 30 ? body.slice(0, 28) + '…' : body;

  const runtimeState = useNodeRuntimeState(id);
  const reduced = usePrefersReducedMotion();
  const runtimeClass = runtimeStateToClass(runtimeState, reduced);

  return (
    <NodeFrame nodeId={id} type="terminal" label="Terminal" selected={selected} runtimeClass={runtimeClass}>
      <Handle type="target" position={Position.Left} />
      <span
        className={`${NODE_BODY} ${instructionsText && !label ? 'text-slate-300' : ''}`}
        title={body && body.length > truncated.length ? body : undefined}
      >
        {truncated || '\u00a0'}
      </span>
      <Handle type="source" position={Position.Right} />
    </NodeFrame>
  );
}
