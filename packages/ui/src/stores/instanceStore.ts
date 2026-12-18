/**
 * The workspace's live terminal and chat instances, indexed by agent channel,
 * with the coder terminal of each job channel.
 *
 * Why: a job's tool pane used to learn which terminals its agent has from a
 * `GET /agents/:id/instances` round trip after the pane mounted — and only
 * then mount the terminal, which only then attached to its session. Measured
 * on the production bundle that gate alone put 0.3–1.0 s between the pane
 * appearing and the terminal existing. `/api/init` now carries every visible
 * agent's terminals in the same shape, and the events that already keep a
 * mounted pane's list fresh (`instance:created/closed/stateChanged`) keep this
 * index fresh, so the pane seeds its list from here on the commit that opens
 * the job. The per-agent fetch still runs as the reconciling truth.
 *
 * The same gate held the CHAT one round trip longer than the terminal: the
 * pane opens a coder pane on Chat only once it knows the chat instance
 * attached to the coder terminal AND which terminal the job's coder works in
 * (`coderTerminal`, a fact of the job's workflow) — both learned from that
 * fetch alone. Traced on the rig: the click handler and the first render
 * were done in ~100 ms, the fetch answered at ~540 ms, and `claude:connect`
 * went out at ~740 ms. So the index carries the chat instances and the
 * coder terminals too, and the pane's first commit can open on Chat.
 */
import { create } from 'zustand';
import { serverBridge } from '../api/bridge';

export interface IndexedTerminalInstance {
  instanceId: string;
  modalityType: 'terminal';
  label: string;
  commandId?: string;
  createdAt: number;
  lastActivityAt: number;
  state: Record<string, unknown>;
}

export interface IndexedClaudeInstance {
  instanceId: string;
  modalityType: 'claude-code';
  label: string;
  createdAt: number;
  lastActivityAt: number;
  state: Record<string, unknown>;
}

export type IndexedInstance = IndexedTerminalInstance | IndexedClaudeInstance;

/** Which terminal a job's coder works in, and which coder — from the job's workflow. */
export interface IndexedCoderTerminal {
  label: string;
  kind: 'claude' | 'codex';
}

interface InstanceIndexState {
  /** agentId → its terminal and chat instances, in server order. */
  byAgent: Record<string, IndexedInstance[]>;
  /** job channel id → the coder terminal its workflow declares. */
  coderTerminals: Record<string, IndexedCoderTerminal>;
  /** True once an /api/init has been applied for the connected server. */
  hydrated: boolean;
  hydrate: (instances: Array<IndexedInstance & { agentId: string }>, coderTerminals?: Record<string, IndexedCoderTerminal>) => void;
  /** The instances known for an agent — `[]` when none or not yet hydrated. */
  forAgent: (agentId: string) => IndexedInstance[];
  /** The coder terminal of a job channel — null when it has none, or the init did not say. */
  coderTerminalFor: (agentId: string) => IndexedCoderTerminal | null;
  /**
   * What a pane's own fetch learned about its job's coder terminal, kept
   * where the index does not know it: /api/init only names LIVE jobs, so an
   * archived job's coder terminal reaches the index this way — and is still
   * here when that job is unarchived. Never overwrites an entry: the index's
   * answer follows the workflow live, and a fetch can land after a switch.
   */
  learnCoderTerminal: (agentId: string, coderTerminal: IndexedCoderTerminal | null) => void;
  setupListeners: () => () => void;
  clearAll: () => void;
}

let listenersInitialized = false;
let unsubscribers: Array<() => void> = [];

/** What the index holds: the two instance kinds a job's pane lands on. A browser instance is learned from the fetch. */
const isIndexed = (instance: { modalityType?: string }): instance is IndexedInstance =>
  instance.modalityType === 'terminal' || instance.modalityType === 'claude-code';

export const useInstanceStore = create<InstanceIndexState>()((set, get) => ({
  byAgent: {},
  coderTerminals: {},
  hydrated: false,

  hydrate: (instances, coderTerminals = {}) => {
    const byAgent: Record<string, IndexedInstance[]> = {};
    for (const { agentId, ...instance } of instances) {
      if (!isIndexed(instance)) continue;
      (byAgent[agentId] ??= []).push(instance);
    }
    set({ byAgent, coderTerminals: { ...coderTerminals }, hydrated: true });
  },

  forAgent: (agentId) => get().byAgent[agentId] ?? [],

  coderTerminalFor: (agentId) => get().coderTerminals[agentId] ?? null,

  learnCoderTerminal: (agentId, coderTerminal) => {
    if (!coderTerminal || get().coderTerminals[agentId]) return;
    set((state) => ({ coderTerminals: { ...state.coderTerminals, [agentId]: coderTerminal } }));
  },

  setupListeners: () => {
    if (listenersInitialized) return () => {};
    listenersInitialized = true;
    unsubscribers.forEach((u) => u());
    unsubscribers = [];

    const instanceApi = serverBridge()?.instance;
    if (!instanceApi) {
      listenersInitialized = false;
      return () => {};
    }

    unsubscribers.push(instanceApi.onCreated(({ agentId, instance }: { agentId: string; instance: IndexedInstance }) => {
      if (!isIndexed(instance)) return;
      set((state) => {
        const current = state.byAgent[agentId] ?? [];
        const next = current.some((i) => i.instanceId === instance.instanceId)
          ? current.map((i) => (i.instanceId === instance.instanceId ? { ...i, ...instance } : i))
          : [...current, instance];
        return { byAgent: { ...state.byAgent, [agentId]: next } };
      });
    }));

    unsubscribers.push(instanceApi.onClosed(({ agentId, instanceId }: { agentId: string; instanceId: string }) => {
      set((state) => {
        const current = state.byAgent[agentId];
        if (!current) return state;
        return { byAgent: { ...state.byAgent, [agentId]: current.filter((i) => i.instanceId !== instanceId) } };
      });
    }));

    unsubscribers.push(instanceApi.onStateChanged(({ agentId, instanceId, state: instanceState }: { agentId: string; instanceId: string; state: Record<string, unknown> }) => {
      set((state) => {
        const current = state.byAgent[agentId];
        if (!current?.some((i) => i.instanceId === instanceId)) return state;
        return {
          byAgent: {
            ...state.byAgent,
            [agentId]: current.map((i) => (i.instanceId === instanceId ? { ...i, state: instanceState, lastActivityAt: Date.now() } : i)),
          },
        };
      });
    }));

    // The coder terminal is a fact of the job's workflow, and the workflow
    // can change under a mounted pane — a coder switch (Claude Code ⇄ Codex)
    // rewrites it. The update frame carries the coder the graph now declares
    // (an older server's frame does not; then the index keeps what it has and
    // the pane's own fetch remains the reconciling truth).
    const jobsApi = serverBridge()?.jobs;
    if (jobsApi?.onJobWorkflowUpdated) {
      unsubscribers.push(jobsApi.onJobWorkflowUpdated(({ channelId, coderTerminal }) => {
        if (!channelId || coderTerminal === undefined) return;
        set((state) => {
          const coderTerminals = { ...state.coderTerminals };
          if (coderTerminal) coderTerminals[channelId] = coderTerminal;
          else delete coderTerminals[channelId];
          return { coderTerminals };
        });
      }));
    }

    return () => {
      unsubscribers.forEach((u) => u());
      unsubscribers = [];
      listenersInitialized = false;
    };
  },

  clearAll: () => set({ byAgent: {}, coderTerminals: {}, hydrated: false }),
}));
