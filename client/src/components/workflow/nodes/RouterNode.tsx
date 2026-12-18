import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useNodeRuntimeState } from '../CanvasRuntimeContext';
import { usePrefersReducedMotion } from '../../../hooks/usePrefersReducedMotion';
import { runtimeStateToClass } from './nodeRuntimeClass';
import { NodeFrame, NODE_BODY } from './NodeHeader';

export function RouterNode({ id, data, selected }: NodeProps) {
  const d = data as {
    instructions?: string;
  };
  const preview = (d.instructions ?? '').trim();
  const truncated = preview.length > 36 ? preview.slice(0, 34) + '…' : preview;

  const runtimeState = useNodeRuntimeState(id);
  const reduced = usePrefersReducedMotion();
  const runtimeClass = runtimeStateToClass(runtimeState, reduced);

  return (
    <NodeFrame nodeId={id} type="router" label="Router" selected={selected} runtimeClass={runtimeClass} wide>
      <Handle type="target" position={Position.Left} />
      <span className={`${NODE_BODY} text-slate-300`}>
        {truncated || <span className="italic text-slate-500">No instructions</span>}
      </span>
      <Handle type="source" position={Position.Right} />
    </NodeFrame>
  );
}
