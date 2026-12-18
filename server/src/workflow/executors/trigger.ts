import type { WorkflowNode } from '@runhq/server-protocol';
import type { NodeExecutor, ExecutionContext } from './base.js';

type TriggerNode = Extract<WorkflowNode, { type: 'trigger' }>;

export class TriggerNodeExecutor implements NodeExecutor<TriggerNode> {
  readonly type = 'trigger' as const;

  async execute(_node: TriggerNode, exec: ExecutionContext): Promise<unknown> {
    return (exec.ctx.$trigger as unknown) ?? {};
  }
}
