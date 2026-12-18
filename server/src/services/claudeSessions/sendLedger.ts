/**
 * Chat sends, once each.
 *
 * A send is not idempotent — every delivery is another message in the
 * conversation — and its reply can be lost: the socket drops, or the client's
 * request times out while a large picture is still uploading. The client then
 * cannot tell "never arrived" from "arrived, answer lost". Treating that as a
 * failure gave the words back to the composer after the coder already had
 * them, and the person sent the same message again: two copies in the
 * conversation.
 *
 * So the client names each message (`messageId`, a UUID it generates) and asks
 * again under the same name until it hears an answer. The first send under a
 * name delivers it; every later one is answered with that first delivery's
 * outcome — awaited, if it is still under way — and delivers nothing. A
 * failure is remembered as well: the retry of a send that was refused learns
 * it was refused, so its words go back to the composer exactly once.
 *
 * Entries outlive any client retry window (see `SEND_RETRY_WINDOW_MS` in the
 * client's serverApi) and then expire; the ledger is bounded either way.
 */

/** How long an outcome is kept for a retry to find. */
export const SEND_LEDGER_TTL_MS = 10 * 60_000;
/** Most outcomes kept at once; the oldest goes first. */
export const SEND_LEDGER_MAX_ENTRIES = 2_000;

/** What the client may name a message: a UUID (it also becomes the coder's message uuid). */
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isClientMessageId(value: unknown): value is string {
  return typeof value === 'string' && MESSAGE_ID.test(value);
}

export interface SendOutcome {
  success: boolean;
  [key: string]: unknown;
}

export class SendLedger<R extends SendOutcome = SendOutcome> {
  /** Insertion-ordered, so the first entry is the oldest. */
  private readonly entries = new Map<string, { outcome: Promise<R>; at: number }>();

  constructor(
    private readonly options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {},
  ) {}

  private key(sessionId: string, messageId: string): string {
    return `${sessionId}\u0000${messageId.toLowerCase()}`;
  }

  private prune(now: number): void {
    const ttl = this.options.ttlMs ?? SEND_LEDGER_TTL_MS;
    for (const [key, entry] of this.entries) {
      if (now - entry.at < ttl) break;
      this.entries.delete(key);
    }
    const max = this.options.maxEntries ?? SEND_LEDGER_MAX_ENTRIES;
    while (this.entries.size > max) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /** The outcome of an earlier send under this name, or undefined if there was none. */
  recall(sessionId: string, messageId: string): Promise<R> | undefined {
    this.prune((this.options.now ?? Date.now)());
    return this.entries.get(this.key(sessionId, messageId))?.outcome;
  }

  /**
   * Deliver under this name, once. `deliver` runs only for the first send;
   * a throw becomes a failure outcome so every asker hears the same answer.
   */
  deliverOnce(sessionId: string, messageId: string, deliver: () => R | Promise<R>, failure: (err: unknown) => R): Promise<R> {
    const earlier = this.recall(sessionId, messageId);
    if (earlier) return earlier;
    let outcome: Promise<R>;
    try {
      outcome = Promise.resolve(deliver()).catch(failure);
    } catch (err) {
      outcome = Promise.resolve(failure(err));
    }
    this.entries.set(this.key(sessionId, messageId), { outcome, at: (this.options.now ?? Date.now)() });
    this.prune((this.options.now ?? Date.now)());
    return outcome;
  }
}
