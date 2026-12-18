/**
 * The client's list of a channel's tool instances (terminals, chats, …),
 * reconciled against a fresh read from the server.
 *
 * The server's list is the truth: an instance it does not name is gone. After
 * a server restart that is every id the client had — instance ids are a
 * process-wide counter that starts over — and keeping them paints panes that
 * answer nothing, defeats the "active tab went missing" redirect, and hands
 * dead ids to later requests. Those ids get REUSED by the new process for
 * other channels' terminals, so a chat opened "for this pane" from a stale id
 * was bound to a terminal in a different channel and the job's conversation
 * became "already open in another chat or terminal" for everyone, with
 * nowhere to reach it.
 *
 * The one thing the reply cannot know is an instance created while it was in
 * flight: its `instance:created` event reaches the client, the reply computed
 * a moment earlier omits it. So the caller records which ids arrived after the
 * read was requested, and exactly those survive from the previous list.
 */
export function reconcileInstances<T extends { instanceId: string }>(
  fromServer: readonly T[],
  previous: readonly T[],
  arrivedSinceRequest: ReadonlySet<string>,
): T[] {
  const serverIds = new Set(fromServer.map((i) => i.instanceId));
  const kept = previous.filter((i) => !serverIds.has(i.instanceId) && arrivedSinceRequest.has(i.instanceId));
  return [...fromServer, ...kept];
}

/**
 * Bookkeeping for the chat ⇄ terminal switches of one pane, which can overlap:
 * a click while an automatic open is still in flight, two panes of one label
 * after a reconnect, a slow refusal landing after a fast success.
 *
 * Two facts the pane needs that a bare in-flight flag gets wrong:
 *
 *   - `pending` for a terminal ends when its LAST switch ends, not its first —
 *     otherwise the spinner drops while a request is still out.
 *   - the outcome shown is the most recently STARTED switch's. An earlier
 *     switch that finishes late (a refusal for a conversation the later one
 *     never asked for) must not overwrite what the later one produced — that
 *     is how a fresh, live chat ended up under a banner saying the
 *     conversation was open elsewhere.
 */
export interface SwitchToken {
  readonly terminalId: string;
  readonly seq: number;
}

export interface SwitchEnd {
  /** No switch is in flight for this terminal any more. */
  readonly settled: boolean;
  /** This was the most recently started switch: its outcome is the pane's. */
  readonly latest: boolean;
}

export class SwitchLedger {
  private readonly seq = new Map<string, number>();
  private readonly inFlight = new Map<string, number>();

  begin(terminalId: string): SwitchToken {
    const seq = (this.seq.get(terminalId) ?? 0) + 1;
    this.seq.set(terminalId, seq);
    this.inFlight.set(terminalId, (this.inFlight.get(terminalId) ?? 0) + 1);
    return { terminalId, seq };
  }

  end(token: SwitchToken): SwitchEnd {
    const left = (this.inFlight.get(token.terminalId) ?? 1) - 1;
    if (left <= 0) this.inFlight.delete(token.terminalId);
    else this.inFlight.set(token.terminalId, left);
    return { settled: left <= 0, latest: this.seq.get(token.terminalId) === token.seq };
  }

  pending(terminalId: string): boolean {
    return (this.inFlight.get(terminalId) ?? 0) > 0;
  }
}
