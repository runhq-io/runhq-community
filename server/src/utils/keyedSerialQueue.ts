/**
 * Serialises async work per key: tasks submitted under the same key run one
 * after another in submission order; tasks under different keys run
 * concurrently. A task's failure is reported to its own caller only — the
 * chain for that key continues with the next task.
 *
 * Built for operations that share an exclusive on-disk resource, such as git
 * commands against one checkout (`index.lock`, ref locks): two of them started
 * together don't fail each other, they wait.
 */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<unknown>>();

  /** Number of keys with work still pending or running. */
  get size(): number {
    return this.tails.size;
  }

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    // `previous` may reject; that rejection belongs to the earlier caller, so
    // the chain waits for it to SETTLE and then starts this task regardless.
    const result = previous.then(task, task);
    // Registered on `result` BEFORE it is handed to the caller, so the key is
    // released in the same microtask turn the task settles — a caller that
    // awaits `run()` never observes its own finished work as still queued.
    const settle = (): void => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    };
    const tail: Promise<void> = result.then(settle, settle);
    this.tails.set(key, tail);
    return result;
  }
}
