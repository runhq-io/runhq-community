import { create } from 'zustand';
import type { WorkflowEvent } from '@runhq/server-protocol';

/** All visual states a node can be in on the canvas (M2 spec table). */
export type NodeRuntimeState =
  | 'idle'
  | 'pending'
  | 'running'
  | 'success'
  | 'error'
  | 'skipped';

/** Time `success` lingers before decaying to `idle`. Spec: 1.5s. */
const SUCCESS_DECAY_MS = 1500;

/** Per-channel store frame as delivered by the server (M2 wire format). */
export interface WorkflowStateFrame {
  channelId: string;
  runId: string;
  seq: number;
  event: WorkflowEvent;
}

/** Per-(channel, runId) high-water seq mark used by reconnect. */
export interface RunLastSeen { runId: string; seq: number }

interface WorkflowStateStore {
  /** channelId → (nodeId → state). */
  byChannel: Map<string, Map<string, NodeRuntimeState>>;
  /** channelId → list of (runId, seq) seen so far. */
  lastSeen: Map<string, Map<string, number>>;

  /**
   * Set to `true` when a `workflow.graph.mutated` event arrives. The canvas
   * consumer is responsible for clearing this flag after refetching the
   * job-fork definition (the event carries `ops` with local-ref node IDs that
   * are not stable on the client side — a full refetch is required).
   */
  definitionStale: boolean;

  applyServerFrame(frame: WorkflowStateFrame): void;
  /** Apply a batch of replay events fetched via REST after a lag-disconnect. */
  replayMissed(
    channelId: string,
    runId: string,
    events: Array<{ seq: number; event: WorkflowEvent }>,
  ): void;

  /** Read the per-(channel, runId) high-water marks for reconnect. */
  getLastSeen(channelId: string): RunLastSeen[];

  /** Drop all per-channel state — used on unmount of a channel view. */
  clearChannel(channelId: string): void;

  /** Drop a single node's state — used by tests. */
  setNodeState(channelId: string, nodeId: string, state: NodeRuntimeState): void;

  /** Clear the `definitionStale` flag after the consumer has refetched. */
  clearDefinitionStale(): void;
}

/**
 * Pure transition function: given the prior state for `nodeId` and an event,
 * return the new state. Centralized so reconnect-replay and live updates
 * share one source of truth — feeding the same events to the same function
 * always lands in the same state.
 *
 * Returns `null` when the event does not affect any node (e.g. `step.output`
 * is informational).
 *
 * Some events affect multiple nodes (e.g. `run.started` resets every node);
 * the caller handles those via a broadcast path in `applyServerFrame`.
 */
function transitionFor(
  event: WorkflowEvent,
  prior: NodeRuntimeState | undefined,
): { nodeId: string; next: NodeRuntimeState } | null {
  switch (event.type) {
    case 'workflow.node.pending':
      return { nodeId: event.nodeId, next: 'pending' };
    case 'workflow.step.started':
      return { nodeId: event.nodeId, next: 'running' };
    case 'workflow.step.finished':
      return { nodeId: event.nodeId, next: 'success' };
    case 'workflow.step.failed':
      return { nodeId: event.nodeId, next: 'error' };
    case 'workflow.node.skipped':
      return { nodeId: event.nodeId, next: 'skipped' };
    // Output / thought / tool / stderr / step.input / edge.traversed /
    // graph.mutated do not affect per-node runtime state directly.
    // graph.mutated is handled in applyServerFrame to set definitionStale.
    // (Edge animation is handled by the edge component subscribing separately
    // to the same event stream.)
    default:
      return null;
  }
  // exhaustive switch on the rest; `prior` is unused for now but kept in the
  // signature so a future spec change ("running → success only when prior was
  // running") can be encoded without touching call sites.
  void prior;
}

/** Map mutator that returns a fresh top-level Map for Zustand's identity check. */
function withChannel<K, V>(
  byChannel: Map<string, Map<K, V>>,
  channelId: string,
  mutate: (inner: Map<K, V>) => void,
): Map<string, Map<K, V>> {
  const next = new Map(byChannel);
  const inner = new Map(next.get(channelId) ?? new Map<K, V>());
  mutate(inner);
  next.set(channelId, inner);
  return next;
}

/**
 * Per-(channel, nodeId) decay timer registry. Held outside the store
 * because timers are not part of the rendered state — they only schedule
 * a future state mutation. Restarting a timer for the same key cancels
 * the prior one so a node that bounces success → running (next step) →
 * success doesn't decay early.
 */
const decayTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleDecay(channelId: string, nodeId: string) {
  const key = `${channelId}::${nodeId}`;
  const existing = decayTimers.get(key);
  if (existing) clearTimeout(existing);
  const t = setTimeout(() => {
    decayTimers.delete(key);
    useWorkflowStateStore.setState(s => {
      const inner = s.byChannel.get(channelId);
      if (!inner) return {};
      // Only decay if still 'success' — a later event may have changed
      // the state already.
      if (inner.get(nodeId) !== 'success') return {};
      return {
        byChannel: withChannel(s.byChannel, channelId, m => { m.set(nodeId, 'idle'); }),
      };
    });
  }, SUCCESS_DECAY_MS);
  decayTimers.set(key, t);
}

function cancelDecay(channelId: string, nodeId: string) {
  const key = `${channelId}::${nodeId}`;
  const existing = decayTimers.get(key);
  if (existing) {
    clearTimeout(existing);
    decayTimers.delete(key);
  }
}

export const useWorkflowStateStore = create<WorkflowStateStore>((set, get) => ({
  byChannel: new Map(),
  lastSeen: new Map(),
  definitionStale: false,

  applyServerFrame: (frame) => {
    const { channelId, runId, seq, event } = frame;

    // Update lastSeen first — this is independent of node-state outcomes.
    set(s => {
      const lastSeen = new Map(s.lastSeen);
      const inner = new Map(lastSeen.get(channelId) ?? new Map<string, number>());
      const cur = inner.get(runId) ?? 0;
      if (seq > cur) inner.set(runId, seq);
      lastSeen.set(channelId, inner);
      return { lastSeen };
    });

    // graph.mutated: the agent has modified the live job-fork definition.
    // The ops use local-ref node IDs (not stable client IDs), so we cannot
    // apply them in-process. Mark the definition stale; the canvas consumer
    // must refetch the full definition from the server and clear this flag.
    if (event.type === 'workflow.graph.mutated') {
      set({ definitionStale: true });
      return;
    }

    // run.started for a new run R: reset every node state for the channel
    // back to 'idle' (per spec — old success/error from a previous run is
    // replaced as soon as the next run begins).
    if (event.type === 'workflow.run.started') {
      set(s => {
        const inner = s.byChannel.get(channelId);
        if (!inner) return {};
        // Cancel any pending decays — they are stale relative to the new run.
        for (const nodeId of inner.keys()) cancelDecay(channelId, nodeId);
        const reset = new Map<string, NodeRuntimeState>();
        for (const nodeId of inner.keys()) reset.set(nodeId, 'idle');
        const byChannel = new Map(s.byChannel);
        byChannel.set(channelId, reset);
        return { byChannel };
      });
      return;
    }

    const t = transitionFor(event, undefined);
    if (!t) return;

    set(s => ({
      byChannel: withChannel(s.byChannel, channelId, m => { m.set(t.nodeId, t.next); }),
    }));

    // Side effect: success auto-decays after SUCCESS_DECAY_MS.
    if (t.next === 'success') scheduleDecay(channelId, t.nodeId);
    else cancelDecay(channelId, t.nodeId);
  },

  replayMissed: (channelId, runId, events) => {
    // Replay is for events that arrived BEFORE our current live-stream
    // high-water mark — they fill in history while live state has already
    // moved on. Applying an older event would clobber newer in-memory
    // state (e.g. a replayed `run.started` resetting nodes that have
    // since transitioned to `running`). Filter out anything at or below
    // the high-water mark so live updates always win.
    //
    // Events with `seq` strictly greater than the high-water mark are
    // legitimately new and routed through the same `applyServerFrame`
    // path so the deterministic state machine produces identical
    // results regardless of arrival order.
    const watermark = get().lastSeen.get(channelId)?.get(runId) ?? 0;
    for (const { seq, event } of events) {
      if (seq <= watermark) continue;
      get().applyServerFrame({ channelId, runId, seq, event });
    }
  },

  getLastSeen: (channelId) => {
    const inner = get().lastSeen.get(channelId);
    if (!inner) return [];
    return Array.from(inner.entries()).map(([runId, seq]) => ({ runId, seq }));
  },

  clearChannel: (channelId) => {
    // Cancel pending decay timers for the channel before dropping state.
    const inner = get().byChannel.get(channelId);
    if (inner) for (const nodeId of inner.keys()) cancelDecay(channelId, nodeId);
    set(s => {
      const byChannel = new Map(s.byChannel);
      const lastSeen = new Map(s.lastSeen);
      byChannel.delete(channelId);
      lastSeen.delete(channelId);
      return { byChannel, lastSeen };
    });
  },

  setNodeState: (channelId, nodeId, state) => {
    set(s => ({
      byChannel: withChannel(s.byChannel, channelId, m => { m.set(nodeId, state); }),
    }));
  },

  clearDefinitionStale: () => {
    set({ definitionStale: false });
  },
}));
