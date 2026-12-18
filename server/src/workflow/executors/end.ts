import type { WorkflowNode } from '@runhq/server-protocol';
import type { NodeExecutor, ExecutionContext } from './base.js';

type EndNode = Extract<WorkflowNode, { type: 'end' }>;

/**
 * Terminal sink. The save-time validator guarantees zero outgoing edges, so
 * the engine's `pickNext` immediately returns `{ nextId: null }` after this
 * step finishes, finalising the run as `completed`.
 *
 * The output payload is intentionally minimal — the engine's
 * `workflow.step.finished` event still fires so the control room can render
 * the end node's completion in the run trace; the optional `label` lets the
 * UI distinguish multiple end branches (e.g. "Success" vs "Error").
 */
export class EndNodeExecutor implements NodeExecutor<EndNode> {
  readonly type = 'end' as const;

  async execute(node: EndNode, _exec: ExecutionContext): Promise<unknown> {
    return { label: node.data.label };
  }
}
