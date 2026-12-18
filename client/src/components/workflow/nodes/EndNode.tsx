import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useNodeRuntimeState } from '../CanvasRuntimeContext';
import { usePrefersReducedMotion } from '../../../hooks/usePrefersReducedMotion';
import { runtimeStateToClass } from './nodeRuntimeClass';
import { NodeFrame, NODE_BODY } from './NodeHeader';

export function EndNode({ id, data, selected }: NodeProps) {
  const d = data as { label?: string };
  const label = d.label?.trim() || 'End';

  const runtimeState = useNodeRuntimeState(id);
  const reduced = usePrefersReducedMotion();
  const runtimeClass = runtimeStateToClass(runtimeState, reduced);

  return (
    <NodeFrame nodeId={id} type="end" label="End" selected={selected} runtimeClass={runtimeClass}>
      <Handle type="target" position={Position.Left} />
      <span className={NODE_BODY}>{label}</span>
    </NodeFrame>
  );
}
