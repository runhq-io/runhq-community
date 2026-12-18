import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useNodeRuntimeState } from '../CanvasRuntimeContext';
import { usePrefersReducedMotion } from '../../../hooks/usePrefersReducedMotion';
import { runtimeStateToClass } from './nodeRuntimeClass';
import { NodeFrame, NODE_BODY } from './NodeHeader';

export function FileNode({ id, data, selected }: NodeProps) {
  const d = data as { op?: string; path?: string; label?: string };
  // Prefer the friendly label when set; mirrors ChatNode / EndNode contract.
  const label = d.label?.trim();
  const body = label || `${d.op ?? ''} ${d.path ?? ''}`.trim();
  const truncated = body.length > 30 ? body.slice(0, 28) + '…' : body;

  const runtimeState = useNodeRuntimeState(id);
  const reduced = usePrefersReducedMotion();
  const runtimeClass = runtimeStateToClass(runtimeState, reduced);

  return (
    <NodeFrame nodeId={id} type="file" label="File" selected={selected} runtimeClass={runtimeClass}>
      <Handle type="target" position={Position.Left} />
      <span className={NODE_BODY}>{truncated || '\u00a0'}</span>
      <Handle type="source" position={Position.Right} />
    </NodeFrame>
  );
}
