import { describe, it, expect, vi } from 'vitest';
import { WorkflowEventBus } from './eventBus.js';
import type { WorkflowEvent } from '@runhq/server-protocol';

const sampleEvent: WorkflowEvent = {
  type: 'workflow.run.started',
  runId: 'wrun_a',
  jobId: 'j_a',
  channelId: 'ch_a',
  triggerNodeId: 't1',
  occurredAt: 1,
};

describe('WorkflowEventBus', () => {
  it('publishes events to all subscribers synchronously', () => {
    const bus = new WorkflowEventBus();
    const received: WorkflowEvent[] = [];
    // Block-body arrow so the handler's return type matches `void | Promise<void>`;
    // `Array.push` returns the new length (number) which would otherwise be
    // inferred as the handler return value and fail strict TS checks.
    bus.subscribe(e => { received.push(e); });
    bus.publish(sampleEvent);
    expect(received).toEqual([sampleEvent]);
  });

  it('supports multiple subscribers, fan-out preserves order', () => {
    const bus = new WorkflowEventBus();
    const a: WorkflowEvent[] = [];
    const b: WorkflowEvent[] = [];
    bus.subscribe(e => { a.push(e); });
    bus.subscribe(e => { b.push(e); });
    bus.publish(sampleEvent);
    bus.publish({ ...sampleEvent, occurredAt: 2 });
    expect(a).toHaveLength(2);
    expect(b).toHaveLength(2);
    expect(a.map(e => e.occurredAt)).toEqual([1, 2]);
    expect(b.map(e => e.occurredAt)).toEqual([1, 2]);
  });

  it('subscribe() returns an unsubscribe function', () => {
    const bus = new WorkflowEventBus();
    const handler = vi.fn();
    const unsubscribe = bus.subscribe(handler);
    bus.publish(sampleEvent);
    unsubscribe();
    bus.publish(sampleEvent);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('subscriber errors are caught and do not stop fan-out', () => {
    const bus = new WorkflowEventBus();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = vi.fn(() => { throw new Error('boom'); });
    const succeeding = vi.fn();
    bus.subscribe(failing);
    bus.subscribe(succeeding);
    expect(() => bus.publish(sampleEvent)).not.toThrow();
    expect(failing).toHaveBeenCalledOnce();
    expect(succeeding).toHaveBeenCalledOnce();
    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });

  it('async subscriber failures are caught (returned promise rejection)', async () => {
    const bus = new WorkflowEventBus();
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failing = vi.fn(async () => { throw new Error('async-boom'); });
    bus.subscribe(failing);
    bus.publish(sampleEvent);
    // Allow the rejected promise to be observed by the bus
    await new Promise(r => setTimeout(r, 0));
    expect(consoleErrorSpy).toHaveBeenCalled();
    consoleErrorSpy.mockRestore();
  });
});
