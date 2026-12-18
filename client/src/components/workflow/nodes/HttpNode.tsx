import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useNodeRuntimeState } from '../CanvasRuntimeContext';
import { usePrefersReducedMotion } from '../../../hooks/usePrefersReducedMotion';
import { runtimeStateToClass } from './nodeRuntimeClass';
import { NodeFrame, NODE_BODY } from './NodeHeader';

export function HttpNode({ id, data, selected }: NodeProps) {
  const d = data as { method?: string; url?: string; label?: string };
  // Prefer the friendly label when set so users see "Publish to Website"
  // instead of `POST https://blog.example.com/…`. Mirrors ChatNode / EndNode.
  const label = d.label?.trim();
  const body = label || `${d.method ?? ''} ${d.url ?? ''}`.trim();
  const truncated = body.length > 30 ? body.slice(0, 28) + '…' : body;

  const runtimeState = useNodeRuntimeState(id);
  const reduced = usePrefersReducedMotion();
  const runtimeClass = runtimeStateToClass(runtimeState, reduced);

  return (
    <NodeFrame nodeId={id} type="http" label="HTTP" selected={selected} runtimeClass={runtimeClass}>
      <Handle type="target" position={Position.Left} />
      <span className={NODE_BODY}>{truncated || '\u00a0'}</span>
      <Handle type="source" position={Position.Right} />
    </NodeFrame>
  );
}
