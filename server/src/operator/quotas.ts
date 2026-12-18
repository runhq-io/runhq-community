export const MAX_TOOL_CALLS_PER_TURN = 30;
export const MAX_DESTRUCTIVE_OPS_PER_TURN = 5;

export class QuotaExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExceededError';
  }
}

export class TurnQuotaTracker {
  private toolCalls = 0;
  private destructive = 0;

  recordToolCall(destructive: boolean): void {
    if (this.toolCalls >= MAX_TOOL_CALLS_PER_TURN) {
      throw new QuotaExceededError(
        `tool_calls per turn exceeded (${MAX_TOOL_CALLS_PER_TURN})`,
      );
    }
    if (destructive && this.destructive >= MAX_DESTRUCTIVE_OPS_PER_TURN) {
      throw new QuotaExceededError(
        `destructive ops per turn exceeded (${MAX_DESTRUCTIVE_OPS_PER_TURN})`,
      );
    }
    this.toolCalls++;
    if (destructive) this.destructive++;
  }

  get current(): { toolCalls: number; destructive: number } {
    return { toolCalls: this.toolCalls, destructive: this.destructive };
  }
}
