import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useNodeRuntimeState } from '../CanvasRuntimeContext';
import { usePrefersReducedMotion } from '../../../hooks/usePrefersReducedMotion';
import { runtimeStateToClass } from './nodeRuntimeClass';
import { NodeFrame, NODE_BODY } from './NodeHeader';

export function AgentNode({ id, data, selected }: NodeProps) {
  const d = data as { instructions?: string };
  const summary = d.instructions ?? '(uses agent default)';
  const truncated = summary.length > 30 ? summary.slice(0, 28) + '…' : summary;

  const runtimeState = useNodeRuntimeState(id);
  const reduced = usePrefersReducedMotion();
  const runtimeClass = runtimeStateToClass(runtimeState, reduced);

  return (
    <NodeFrame nodeId={id} type="agent" label="Agent" selected={selected} runtimeClass={runtimeClass}>
      <Handle type="target" position={Position.Left} />
      <span className={NODE_BODY}>{truncated}</span>
      <Handle type="source" position={Position.Right} />
    </NodeFrame>
  );
}
