import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useNodeRuntimeState } from '../CanvasRuntimeContext';
import { usePrefersReducedMotion } from '../../../hooks/usePrefersReducedMotion';
import { runtimeStateToClass } from './nodeRuntimeClass';
import { NodeFrame, NODE_BODY } from './NodeHeader';

export function LiveCoderNode({ id, data, selected }: NodeProps) {
  const d = data as { kind?: 'claude' | 'codex'; label?: string };
  const subtitle = d.label?.trim() || `Deliver to ${d.kind === 'codex' ? 'Codex' : 'Claude'}`;

  const runtimeState = useNodeRuntimeState(id);
  const reduced = usePrefersReducedMotion();
  const runtimeClass = runtimeStateToClass(runtimeState, reduced);

  return (
    <NodeFrame nodeId={id} type="live-coder" label="Live coder" selected={selected} runtimeClass={runtimeClass} wide>
      <Handle type="target" position={Position.Left} />
      <span className={NODE_BODY}>{subtitle}</span>
      <Handle type="source" position={Position.Right} />
    </NodeFrame>
  );
}
