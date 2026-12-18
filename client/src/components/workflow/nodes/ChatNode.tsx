import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useNodeRuntimeState } from '../CanvasRuntimeContext';
import { usePrefersReducedMotion } from '../../../hooks/usePrefersReducedMotion';
import { runtimeStateToClass } from './nodeRuntimeClass';
import { NodeFrame, NODE_BODY } from './NodeHeader';

/**
 * Renderer for the pure-reasoning `chat` node. Border is always the chat
 * type color; the only runtime decoration is the active spotlight while the
 * node is executing.
 */
export function ChatNode({ id, data, selected }: NodeProps) {
  const d = data as { instructions?: string; label?: string };
  const instructionsText = (d.instructions ?? '').trim();
  const body = d.label?.trim() || instructionsText;
  const truncated = body.length > 30 ? body.slice(0, 28) + '…' : body || '(no instructions)';

  const runtimeState = useNodeRuntimeState(id);
  const reduced = usePrefersReducedMotion();
  const runtimeClass = runtimeStateToClass(runtimeState, reduced);

  return (
    <NodeFrame nodeId={id} type="chat" label="Chat" selected={selected} runtimeClass={runtimeClass}>
      <Handle type="target" position={Position.Left} />
      <span
        className={`${NODE_BODY} text-slate-300`}
        title={body && body.length > truncated.length ? body : undefined}
      >
        {truncated}
      </span>
      <Handle type="source" position={Position.Right} />
    </NodeFrame>
  );
}
