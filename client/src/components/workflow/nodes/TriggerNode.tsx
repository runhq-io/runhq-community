import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useNodeRuntimeState } from '../CanvasRuntimeContext';
import { usePrefersReducedMotion } from '../../../hooks/usePrefersReducedMotion';
import { runtimeStateToClass } from './nodeRuntimeClass';
import { NodeFrame, NODE_BODY } from './NodeHeader';

export function TriggerNode({ id, data, selected }: NodeProps) {
  const d = data as { kind?: 'job-started' | 'cron' | 'webhook' | 'widget-message' | 'chat-message'; schedule?: string; label?: string };
  const kind = d.kind ?? 'job-started';
  const label =
    kind === 'job-started'    ? (d.label ?? 'Job started') :
    kind === 'cron'           ? `Cron · ${d.schedule ?? ''}` :
    kind === 'widget-message' ? (d.label ?? 'Widget message') :
    kind === 'chat-message'   ? (d.label ?? 'Chat message') :
                                'Webhook';

  const runtimeState = useNodeRuntimeState(id);
  const reduced = usePrefersReducedMotion();
  const runtimeClass = runtimeStateToClass(runtimeState, reduced);

  return (
    <NodeFrame nodeId={id} type="trigger" label="Trigger" selected={selected} runtimeClass={runtimeClass}>
      <span className={NODE_BODY}>{label}</span>
      <Handle type="source" position={Position.Right} />
    </NodeFrame>
  );
}
