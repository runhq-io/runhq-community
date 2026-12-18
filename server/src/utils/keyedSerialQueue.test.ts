import { describe, it, expect } from 'vitest';
import { KeyedSerialQueue } from './keyedSerialQueue.js';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('KeyedSerialQueue', () => {
  it('runs tasks for the SAME key one after another, in submission order', async () => {
    const q = new KeyedSerialQueue();
    const first = deferred<string>();
    const order: string[] = [];

    const a = q.run('k', async () => { order.push('a:start'); const v = await first.promise; order.push('a:end'); return v; });
    const b = q.run('k', async () => { order.push('b:start'); return 'b'; });

    // b must not start while a is still pending.
    await Promise.resolve();
    expect(order).toEqual(['a:start']);

    first.resolve('a');
    await expect(a).resolves.toBe('a');
    await expect(b).resolves.toBe('b');
    expect(order).toEqual(['a:start', 'a:end', 'b:start']);
  });

  it('runs tasks for DIFFERENT keys concurrently', async () => {
    const q = new KeyedSerialQueue();
    const gate = deferred<void>();
    const order: string[] = [];

    const a = q.run('k1', async () => { order.push('k1:start'); await gate.promise; order.push('k1:end'); });
    const b = q.run('k2', async () => { order.push('k2:start'); });

    await b;
    // k2 ran to completion while k1 was still blocked on the gate.
    expect(order).toEqual(['k1:start', 'k2:start']);
    gate.resolve();
    await a;
  });

  it('a rejected task does not poison the queue: the next task for that key still runs', async () => {
    const q = new KeyedSerialQueue();
    const a = q.run('k', async () => { throw new Error('boom'); });
    const b = q.run('k', async () => 'after');

    await expect(a).rejects.toThrow('boom');
    await expect(b).resolves.toBe('after');
  });

  it('forgets a key once its last task settles (no unbounded growth)', async () => {
    const q = new KeyedSerialQueue();
    await q.run('k', async () => 1);
    expect(q.size).toBe(0);
    const p = q.run('k', async () => 2);
    expect(q.size).toBe(1);
    await p;
    expect(q.size).toBe(0);
  });
});
