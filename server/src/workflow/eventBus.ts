import type { WorkflowEvent } from '@runhq/server-protocol';

export type WorkflowEventHandler = (event: WorkflowEvent) => void | Promise<void>;

/**
 * Typed pub/sub for WorkflowEvents emitted by the engine.
 *
 * - `publish` is synchronous from the publisher's perspective: handlers may be
 *   async, but `publish` does not await them. This preserves engine throughput
 *   and prevents subscriber latency from coupling into run timing.
 * - Handler errors are caught (sync throws and async rejections) so a faulty
 *   subscriber cannot crash the publisher or block other subscribers.
 *
 * Subscribers are kept in a Set; iteration order is insertion order.
 */
export class WorkflowEventBus {
  private handlers = new Set<WorkflowEventHandler>();

  publish(event: WorkflowEvent): void {
    for (const handler of this.handlers) {
      try {
        const result = handler(event);
        if (result instanceof Promise) {
          result.catch(err => {
            console.error('[WorkflowEventBus] async subscriber error:', err);
          });
        }
      } catch (err) {
        console.error('[WorkflowEventBus] subscriber error:', err);
      }
    }
  }

  subscribe(handler: WorkflowEventHandler): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }
}
