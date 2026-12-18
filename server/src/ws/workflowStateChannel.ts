import type { WorkflowEventBus } from '../workflow/eventBus.js';
import type { WorkflowRunEventsStore } from '../workflow/runEventsStore.js';
import type { WorkflowEvent, ServerMessage, WorkflowStateLastSeen } from '@runhq/server-protocol';

/**
 * Default backpressure cap. A subscriber that fails to consume this many events
 * (because the underlying socket reports `send → false` repeatedly, or the
 * application-level frame queue can't drain) is evicted and notified via
 * `workflow:state:lagged` so the client can REST-backfill and reconnect.
 *
 * 1000 events is roughly 30s of activity for a busy run (assuming ~30 events/s
 * across multiple Agent nodes streaming) and 60min+ for a quiet workflow.
 */
const DEFAULT_BUFFER_LIMIT = 1000;

/**
 * Default replay page cap. Each subscribe emits at most this many historical
 * events per run; if a run had more, the client receives `replay_done` after
 * the cap is reached and resumes consumption from `lastSeenSeq` on the next
 * subscribe — same path as a normal reconnect.
 *
 * 500 keeps individual WS frame bursts manageable and stays under the M1
 * REST replay cap of 1000.
 */
const DEFAULT_REPLAY_PAGE_LIMIT = 500;

export interface WorkflowStateChannelDeps {
  bus: WorkflowEventBus;
  store: WorkflowRunEventsStore;
  /**
   * Permission gate. Implementations consult RoleService.hasPermission with
   * `view_channel`. Returns true when the client may subscribe.
   */
  checkPermission: (clientId: string, channelId: string) => boolean;
  /**
   * Whether the client may read the job a run belongs to (services/privacy/JobPrivacy.ts: a private job's runs are its
   * member's). Asked for every run a subscribe replays. Absent: every job is the team's.
   */
  checkRunAccess?: (clientId: string, jobId: string) => boolean;
  /**
   * Send a message to the WS client. Returns `false` when the underlying
   * socket is no longer writable (closed or queue full). Lag counting uses
   * this signal; the controller does NOT block on send.
   */
  send: (clientId: string, message: ServerMessage) => boolean;
  /** Override the per-subscriber lag cap. Defaults to {@link DEFAULT_BUFFER_LIMIT}. */
  bufferLimit?: number;
  /** Override the per-run replay page cap. Defaults to {@link DEFAULT_REPLAY_PAGE_LIMIT}. */
  replayPageLimit?: number;
}

interface SubscriberRecord {
  clientId: string;
  channelId: string;
  /** Number of consecutive failed sends; reset on each successful send. */
  pendingFailures: number;
}

/**
 * Per-channel WebSocket fan-out for the canvas runtime view.
 *
 * Topology:
 *   - Subscribes once to {@link WorkflowEventBus} during construction;
 *     every published event is routed to subscribers whose `channelId`
 *     matches the event's `channelId`. Events with an empty `channelId`
 *     (headless cron / webhook runs) reach no canvas subscribers — they
 *     still persist via the M1 store but no UI is observing them.
 *   - Each subscribe call replays missing history per-run (driven by the
 *     client-supplied `lastSeenSeq` array), then marks the subscription
 *     "live" with `replay_done`. A subscribe with an empty `lastSeenSeq`
 *     replays nothing (first-time view); the client receives only events
 *     that arrive live going forward.
 *   - Backpressure: failed `send` calls accumulate per subscriber; when
 *     the count reaches {@link bufferLimit}, the subscriber is evicted and
 *     notified via `workflow:state:lagged`. The client's contract is to
 *     REST-backfill via `GET /runs/:runId/events?afterSeq=...` and reconnect.
 *
 * The channel does NOT own WS lifecycle — `WsServer` calls `disconnect` when
 * a client's socket closes so the controller can release subscriber records.
 */
export class WorkflowStateChannel {
  private deps: WorkflowStateChannelDeps;
  private readonly bufferLimit: number;
  private readonly replayPageLimit: number;
  /** channelId → subscribers observing it. */
  private readonly byChannel = new Map<string, Map<string, SubscriberRecord>>();
  /** Per-run channelId cache, populated on `run.started`. Evicted on `run.finished`. */
  private readonly channelByRun = new Map<string, string>();

  constructor(deps: WorkflowStateChannelDeps) {
    this.deps = deps;
    this.bufferLimit = deps.bufferLimit ?? DEFAULT_BUFFER_LIMIT;
    this.replayPageLimit = deps.replayPageLimit ?? DEFAULT_REPLAY_PAGE_LIMIT;

    // Single subscription to the event bus — the same listener multiplexes
    // to every per-channel subscriber set. There is intentionally no
    // unsubscribe path; the controller's lifetime is the server's.
    deps.bus.subscribe(event => this.fanout(event));
  }

  /**
   * Begin observing `channelId` for `clientId`. Returns false if the
   * permission check denies the subscribe; in that case nothing is sent.
   *
   * The `lastSeenSeq` array tells the server which events the client has
   * already observed for each run it cares about. Replay emits everything
   * strictly newer per-run (seq > supplied seq), then a single
   * `workflow:state:replay_done` to signal "you are now live."
   *
   * Runs the client did NOT include in `lastSeenSeq` are not pre-walked;
   * those events arrive live going forward. A first-time subscribe with
   * an empty array therefore performs no replay.
   */
  subscribe(clientId: string, channelId: string, lastSeenSeq: WorkflowStateLastSeen[]): boolean {
    if (!this.deps.checkPermission(clientId, channelId)) return false;

    let subs = this.byChannel.get(channelId);
    if (!subs) {
      subs = new Map();
      this.byChannel.set(channelId, subs);
    }
    subs.set(clientId, { clientId, channelId, pendingFailures: 0 });

    for (const { runId, seq } of lastSeenSeq) {
      // The client names the runs; only runs stored under THIS channel, of a job this client may read, are replayed.
      // (A run id is not a capability: one of another channel — a private job's — is skipped as if unknown.)
      const owner = this.deps.store.runOwner(runId);
      if (!owner || owner.channelId !== channelId) continue;
      if (this.deps.checkRunAccess && !this.deps.checkRunAccess(clientId, owner.jobId)) continue;
      // Read in a single page bounded by `replayPageLimit`. Long backlogs are
      // not paginated server-side here — the spec defers very-long replays to
      // the REST backfill endpoint, which is what the client uses on lag.
      const events = this.deps.store.readAfterSeq(runId, seq, this.replayPageLimit);
      for (const e of events) {
        this.deliver(clientId, channelId, runId, e.seq, e.payload);
      }
    }
    this.deps.send(clientId, { type: 'workflow:state:replay_done', channelId });
    return true;
  }

  /** Stop observing `channelId` for `clientId`. Idempotent. */
  unsubscribe(clientId: string, channelId: string): void {
    const subs = this.byChannel.get(channelId);
    if (!subs) return;
    subs.delete(clientId);
    if (subs.size === 0) this.byChannel.delete(channelId);
  }

  /** Tear down all subscriptions for a client (called on WS disconnect). */
  disconnect(clientId: string): void {
    for (const [channelId, subs] of this.byChannel) {
      if (subs.delete(clientId) && subs.size === 0) {
        this.byChannel.delete(channelId);
      }
    }
  }

  /** Diagnostic; used by tests. */
  subscriberCount(channelId: string): number {
    return this.byChannel.get(channelId)?.size ?? 0;
  }

  /**
   * Late-binding setters used by `server.ts` after the WS server is created.
   * The channel itself is constructed during workflow-subsystem wiring, before
   * the WS server exists; we cannot pass these closures to the constructor.
   */
  setSend(send: WorkflowStateChannelDeps['send']): void {
    this.deps = { ...this.deps, send };
  }
  setCheckPermission(checkPermission: WorkflowStateChannelDeps['checkPermission'], checkRunAccess?: WorkflowStateChannelDeps['checkRunAccess']): void {
    this.deps = { ...this.deps, checkPermission, ...(checkRunAccess ? { checkRunAccess } : {}) };
  }

  private fanout(event: WorkflowEvent): void {
    const runId = (event as { runId?: string }).runId;
    if (!runId) return;

    const channelId = this.resolveChannel(event, runId);
    if (!channelId) return; // headless run — no canvas subscriber to notify

    const subs = this.byChannel.get(channelId);
    if (!subs || subs.size === 0) return;

    // The bus carries the event payload but not the persisted seq. Look it up
    // from the store; this works because `wireWorkflowSubsystem` registers the
    // persist subscriber BEFORE constructing this channel, so by the time our
    // listener runs the row exists. The lookup uses a small-window heuristic
    // (Task 4 replaces it with a first-class `readTail` API).
    const seq = this.lookupSeq(runId, event) ?? 0;

    // Snapshot the subscriber set before iteration so eviction during delivery
    // (lag-disconnect) does not perturb a live for-of over the underlying Map.
    for (const sub of Array.from(subs.values())) {
      this.deliver(sub.clientId, channelId, runId, seq, event);
    }
  }

  private deliver(
    clientId: string, channelId: string, runId: string, seq: number, event: WorkflowEvent,
  ): void {
    const ok = this.deps.send(clientId, {
      type: 'workflow:state:event',
      channelId, runId, seq, event,
    });
    const subs = this.byChannel.get(channelId);
    const rec = subs?.get(clientId);
    if (!rec) return;
    if (ok) {
      rec.pendingFailures = 0;
      return;
    }
    rec.pendingFailures += 1;
    if (rec.pendingFailures >= this.bufferLimit) {
      // Evict and notify. We use `send` once more to deliver the lag
      // notice; if it fails too the client is already gone so nothing
      // is lost.
      this.deps.send(clientId, { type: 'workflow:state:lagged', channelId, runId });
      subs!.delete(clientId);
      if (subs!.size === 0) this.byChannel.delete(channelId);
    }
  }

  /**
   * Channel-id resolver with one-shot caching keyed by runId. On
   * `run.started` we cache the channelId carried in the event. For mid-run
   * events we read from the cache; on cache miss (e.g. server restart with
   * an in-flight run) we walk the store for the first persisted event and
   * pull its channelId. The cache entry is evicted on `run.finished` so a
   * re-fired runId (which the engine does not produce, but a future test
   * fixture might) is not stale.
   *
   * `run.finished` carries its own `channelId` so this resolver can also
   * route failure events that arrive WITHOUT a prior `run.started` — e.g.
   * the engine's run-start validation path that aborts before the first
   * step. Without that, validation-failure events would silently be
   * dropped for canvas subscribers.
   */
  private resolveChannel(event: WorkflowEvent, runId: string): string | null {
    if (event.type === 'workflow.run.started') {
      this.channelByRun.set(runId, event.channelId);
      return event.channelId;
    }
    if (event.type === 'workflow.run.finished') {
      // Prefer the cached value (populated by run.started) so a started+finished
      // sequence routes consistently even if a future code change ever emits a
      // run.finished with a different channelId than its run.started. When the
      // cache is empty (validation-failure or server-restart cold path), fall
      // back to the channelId on the finished event itself.
      const cached = this.channelByRun.get(runId);
      this.channelByRun.delete(runId);
      return cached ?? event.channelId ?? null;
    }
    const cached = this.channelByRun.get(runId);
    if (cached) return cached;
    // Cold path (e.g. server restart with in-flight runs): walk the store
    // for the first event of this run.
    const head = this.deps.store.readAfterSeq(runId, 0, 1);
    if (!head[0]) return null;
    const seed = head[0].payload;
    const ch = (seed as { channelId?: string }).channelId ?? null;
    if (ch) this.channelByRun.set(runId, ch);
    return ch;
  }

  /**
   * Find the seq for an event we just received from the bus. Uses the
   * store's first-class `readTail` (rows ordered by seq desc) and matches
   * by (type, occurredAt). The match is unique in practice because the
   * engine emits sequentially within a single runId and `occurredAt` is
   * a millisecond timestamp; collisions only occur for events with the
   * same `type` produced inside a single ms, and even then we choose the
   * highest seq (the most recently appended row, which is what readTail
   * returns first).
   */
  private lookupSeq(runId: string, event: WorkflowEvent): number | null {
    const rows = this.deps.store.readTail(runId, 8);
    for (const r of rows) {                              // ordered by seq desc
      if (r.type !== event.type) continue;
      const a = (r.payload as { occurredAt?: number }).occurredAt;
      const b = (event as { occurredAt?: number }).occurredAt;
      if (a !== b) continue;
      return r.seq;
    }
    return null;
  }
}
