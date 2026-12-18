import { randomUUID } from 'node:crypto';

/**
 * Tracks which `(channelId, commandId)` pairs have been started during this
 * server process so that reconcile calls are idempotent.
 *
 * `bootId` is a per-process nonce the preview-gateway uses to detect when the
 * server has restarted (and therefore any previously-started sessions are
 * gone).
 */
export class ChannelStartTracker {
  public readonly bootId: string = randomUUID();
  private readonly started: Map<string, Set<string>> = new Map();

  markStarted(channelId: string, commandId: string): void {
    let set = this.started.get(channelId);
    if (!set) {
      set = new Set();
      this.started.set(channelId, set);
    }
    set.add(commandId);
  }

  wasStarted(channelId: string, commandId: string): boolean {
    return this.started.get(channelId)?.has(commandId) ?? false;
  }

  /**
   * Overloads:
   *   reset()                      — clear every channel.
   *   reset(channelId)             — clear every command for that channel.
   *   reset(channelId, commandId)  — clear just that entry.
   */
  reset(channelId?: string, commandId?: string): void {
    if (channelId === undefined) {
      this.started.clear();
      return;
    }
    if (commandId === undefined) {
      this.started.delete(channelId);
      return;
    }
    this.started.get(channelId)?.delete(commandId);
  }
}
