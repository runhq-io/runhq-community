import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useNodeRuntimeState } from '../CanvasRuntimeContext';
import { usePrefersReducedMotion } from '../../../hooks/usePrefersReducedMotion';
import { runtimeStateToClass } from './nodeRuntimeClass';
import { NodeFrame, NODE_BODY } from './NodeHeader';

export function WorktreeNode({ id, data, selected }: NodeProps) {
  const d = data as { label?: string; branchName?: string };
  const subtitle = d.label?.trim() || d.branchName?.trim() || 'Isolated branch + worktree';

  const runtimeState = useNodeRuntimeState(id);
  const reduced = usePrefersReducedMotion();
  const runtimeClass = runtimeStateToClass(runtimeState, reduced);

  return (
    <NodeFrame nodeId={id} type="worktree" label="Worktree" selected={selected} runtimeClass={runtimeClass} wide>
      <Handle type="target" position={Position.Left} />
      <span className={`${NODE_BODY} text-slate-300`}>{subtitle}</span>
      <Handle type="source" position={Position.Right} />
    </NodeFrame>
  );
}
