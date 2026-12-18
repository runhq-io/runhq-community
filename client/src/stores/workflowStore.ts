import { create } from 'zustand';
import type {
  JobWorkflow,
  AgentWorkflow,
  WorkflowRun,
  WorkflowRunStep,
  WorkflowEvent,
  WorkflowDefinition,
  JobCoderDisposition,
} from '@runhq/server-protocol';

// Workspace-scoped HTTP helpers — these route requests to the active Fly
// server (its `serverUrl`, e.g. https://srv-<id>.<zone>) with the workspace bearer token,
// rather than the bare client origin (which would hit the Cloudflare Pages
// SPA fallback and return HTML, not JSON).
const getServerConnection = (): any | undefined =>
  typeof window === 'undefined' ? undefined : (window as any).server?.connection;

const buildUrl = (path: string): string =>
  getServerConnection()?.buildUrl?.(path) ?? path;
const getHeaders = (contentType?: string): HeadersInit =>
  getServerConnection()?.getHeaders?.(contentType) ?? {};

/** True when the server adapter wrapped a tool result as `{ error, detail }`. */
function isErrorPayload(payload: unknown): boolean {
  return typeof payload === 'object' && payload !== null && 'error' in payload;
}

/**
 * Tool execution record stored client-side. Mirrors the server-emitted
 * `workflow.step.tool` events but flattens start/end pairs into a single
 * record keyed by `toolUseId` so the UI can render an in-progress tool call
 * (start without end) and a completed one identically.
 */
export interface ToolEventRecord {
  /** Stable across start/end. Falls back to a synthetic id when the loop
   *  doesn't supply a tool_use_id (older runtime versions). */
  id: string;
  nodeId: string;
  toolName: string;
  /** When undefined the call is in flight. */
  endedAt?: number;
  startedAt: number;
  /** Tool input — captured at start. */
  input?: unknown;
  /** Tool result or `{ error }` — captured at end. */
  output?: unknown;
  /** True when the end-payload contained an error envelope. */
  failed?: boolean;
}

interface WorkflowState {
  jobWorkflows: Map<string, JobWorkflow>;        // by jobId
  agentWorkflows: Map<string, AgentWorkflow>;    // by agentId
  runs: Map<string, WorkflowRun>;                // by runId
  steps: Map<string, WorkflowRunStep[]>;         // by runId
  /** Per-run tool events, in chronological emission order. */
  toolEvents: Map<string, ToolEventRecord[]>;    // by runId
  /**
   * What a run would do with each job's coder — resume its conversation or
   * start one — as last answered by the server (see fetchCoderDisposition).
   * `null` is an answer (the graph launches no coder); a missing key means the
   * question has not been answered yet.
   */
  coderDispositions: Map<string, JobCoderDisposition | null>;  // by jobId

  // mutations
  setJobWorkflow(jobId: string, wf: JobWorkflow): void;
  setAgentWorkflow(agentId: string, wf: AgentWorkflow): void;
  applyEvent(event: WorkflowEvent & { jobId?: string; agentId?: string }): void;

  // server I/O
  fetchJobWorkflow(jobId: string): Promise<void>;
  fetchAgentWorkflow(agentId: string): Promise<void>;
  saveJobWorkflow(jobId: string, definition: WorkflowDefinition): Promise<void>;
  saveAgentWorkflow(agentId: string, definition: WorkflowDefinition): Promise<void>;
  /**
   * Manually fire a job's workflow — the "Run" button in a trigger node's
   * properties. `triggerNodeId` names the specific trigger to fire (the node the
   * button lives on). Resolves to the new run's id. The freshly-created run is
   * merged into the `runs` map so the RunDrawer reflects it immediately, before
   * any WS event.
   */
  runJobWorkflow(jobId: string, triggerNodeId?: string): Promise<string>;
  fetchRuns(jobId: string): Promise<void>;
  /**
   * Ask the server what a Run press would do with the job's coder — its own
   * start-or-resume decision, made ahead of the run — so the Run control can
   * say "Resume" exactly when a press resumes. Re-asked whenever the answer
   * could have changed (the graph, a finished run, the job's status).
   */
  fetchCoderDisposition(jobId: string): Promise<void>;
  fetchSteps(runId: string): Promise<void>;

  // WS-driven invalidation
  /** Called when the server emits `agentWorkflow:updated`. Re-fetches only if
   *  the cached version is stale (i.e. cached version < incoming version). */
  applyAgentWorkflowUpdated(agentEntityId: string, version: number): Promise<void>;
  /** Called when the server emits `jobWorkflow:updated`. Re-fetches unless
   *  the cached updatedAt is strictly newer than the incoming timestamp. */
  applyJobWorkflowUpdated(jobId: string, updatedAt: number): Promise<void>;
}

export const useWorkflowStore = create<WorkflowState>((set, get) => ({
  jobWorkflows: new Map(),
  agentWorkflows: new Map(),
  runs: new Map(),
  steps: new Map(),
  toolEvents: new Map(),
  coderDispositions: new Map(),

  setJobWorkflow: (jobId, wf) =>
    set(s => {
      const m = new Map(s.jobWorkflows);
      m.set(jobId, wf);
      return { jobWorkflows: m };
    }),

  setAgentWorkflow: (agentId, wf) =>
    set(s => {
      const m = new Map(s.agentWorkflows);
      m.set(agentId, wf);
      return { agentWorkflows: m };
    }),

  applyEvent: (e) => {
    set(s => {
      const runs = new Map(s.runs);
      const steps = new Map(s.steps);
      const toolEvents = new Map(s.toolEvents);
      switch (e.type) {
        case 'workflow.run.started': {
          runs.set(e.runId, {
            id: e.runId, jobId: e.jobId, agentId: '',
            definitionSnapshot: { nodes: [], edges: [] },
            status: 'running',
            triggerNodeId: e.triggerNodeId, triggerInput: null,
            ctx: {}, resources: [],
            // The persisted WorkflowRun.startedAt mirrors the run-creation
            // timestamp; the run.started event's occurredAt is emitted right
            // after the engine flips the run to 'running' (same value in
            // practice). Using occurredAt keeps the event protocol uniform.
            startedAt: e.occurredAt,
          });
          steps.set(e.runId, []);
          toolEvents.set(e.runId, []);
          break;
        }
        case 'workflow.step.started': {
          const arr = steps.get(e.runId) ?? [];
          steps.set(e.runId, [
            ...arr,
            {
              id: `${e.runId}_${e.nodeId}`,
              runId: e.runId,
              nodeId: e.nodeId,
              nodeType: e.nodeType,
              status: 'running',
              startedAt: Date.now(),
            },
          ]);
          break;
        }
        case 'workflow.step.finished': {
          const arr = (steps.get(e.runId) ?? []).map(st =>
            st.nodeId === e.nodeId
              ? { ...st, status: 'completed' as const, output: e.output, durationMs: e.durationMs, endedAt: Date.now() }
              : st,
          );
          steps.set(e.runId, arr);
          break;
        }
        case 'workflow.step.failed': {
          const arr = (steps.get(e.runId) ?? []).map(st =>
            st.nodeId === e.nodeId
              ? { ...st, status: 'failed' as const, error: e.error, endedAt: Date.now() }
              : st,
          );
          steps.set(e.runId, arr);
          break;
        }
        case 'workflow.run.finished': {
          const r = runs.get(e.runId);
          if (r) runs.set(e.runId, { ...r, status: e.status, endedAt: Date.now(), error: e.error });
          break;
        }
        case 'workflow.step.output':
          // Output streaming is informational only — no mutation needed for the trace state.
          break;
        case 'workflow.step.tool': {
          // Pair start/end by toolUseId so the UI can show one row per
          // tool call regardless of how the events arrived. When the
          // server didn't supply toolUseId (older runtime), fall back to
          // a synthetic key built from nodeId+toolName+phase so end-only
          // events still get rendered.
          const arr = (toolEvents.get(e.runId) ?? []).slice();
          const id = e.toolUseId ?? `${e.nodeId}:${e.toolName}:${arr.length}`;
          const existingIdx = e.phase === 'end'
            ? arr.findIndex(r => r.id === id && !r.endedAt)
            : -1;

          if (e.phase === 'start') {
            arr.push({
              id,
              nodeId: e.nodeId,
              toolName: e.toolName,
              startedAt: Date.now(),
              input: e.payload,
            });
          } else if (existingIdx >= 0) {
            const failed = isErrorPayload(e.payload);
            arr[existingIdx] = {
              ...arr[existingIdx],
              endedAt: Date.now(),
              output: e.payload,
              failed,
            };
          } else {
            // Orphan end event (no matching start observed). Record it
            // anyway so the user sees something, marked completed.
            arr.push({
              id,
              nodeId: e.nodeId,
              toolName: e.toolName,
              startedAt: Date.now(),
              endedAt: Date.now(),
              output: e.payload,
              failed: isErrorPayload(e.payload),
            });
          }
          toolEvents.set(e.runId, arr);
          break;
        }
      }
      return { runs, steps, toolEvents };
    });
  },

  fetchJobWorkflow: async (jobId) => {
    const res = await fetch(buildUrl(`/api/jobs/${jobId}/workflow`), { headers: getHeaders() });
    if (!res.ok) return;
    const wf = (await res.json()) as JobWorkflow;
    get().setJobWorkflow(jobId, wf);
  },

  fetchAgentWorkflow: async (agentId) => {
    const res = await fetch(buildUrl(`/api/agent-entities/${agentId}/workflow`), { headers: getHeaders() });
    if (!res.ok) return;
    const wf = (await res.json()) as AgentWorkflow;
    get().setAgentWorkflow(agentId, wf);
  },

  saveJobWorkflow: async (jobId, definition) => {
    const res = await fetch(buildUrl(`/api/jobs/${jobId}/workflow`), {
      method: 'PUT',
      headers: getHeaders('application/json'),
      body: JSON.stringify({ definition }),
    });
    if (!res.ok) throw new Error(await res.text());
    const wf = (await res.json()) as JobWorkflow;
    get().setJobWorkflow(jobId, wf);
  },

  saveAgentWorkflow: async (agentId, definition) => {
    const res = await fetch(buildUrl(`/api/agent-entities/${agentId}/workflow`), {
      method: 'PUT',
      headers: getHeaders('application/json'),
      body: JSON.stringify({ definition }),
    });
    if (!res.ok) throw new Error(await res.text());
    const wf = (await res.json()) as AgentWorkflow;
    get().setAgentWorkflow(agentId, wf);
  },

  runJobWorkflow: async (jobId, triggerNodeId) => {
    const res = await fetch(buildUrl(`/api/jobs/${jobId}/workflow/run`), {
      method: 'POST',
      headers: getHeaders('application/json'),
      body: JSON.stringify(triggerNodeId ? { triggerNodeId } : {}),
    });
    if (!res.ok) throw new Error(await res.text());
    const { runId } = (await res.json()) as { runId: string };
    // The run row exists synchronously once fireManual returns its id; refresh
    // the runs list so the RunDrawer shows the new run immediately rather than
    // waiting for the first workflow.run.* WS event to arrive.
    await get().fetchRuns(jobId);
    return runId;
  },

  fetchRuns: async (jobId) => {
    // Resilient: a transient network error must not become an unhandled
    // rejection (this is called from mount effects). Same swallow as !res.ok.
    try {
      const res = await fetch(buildUrl(`/api/jobs/${jobId}/workflow/runs`), { headers: getHeaders() });
      if (!res.ok) return;
      const list = (await res.json()) as WorkflowRun[];
      set(s => {
        const m = new Map(s.runs);
        for (const r of list) m.set(r.id, r);
        return { runs: m };
      });
    } catch {
      // Best-effort refresh — leave the existing runs map untouched on failure.
    }
  },

  fetchCoderDisposition: async (jobId) => {
    // Best-effort like fetchRuns: called from mount effects, so a transient
    // failure keeps the last answer rather than becoming an unhandled
    // rejection (or a label that flips back to "Run" on a blip).
    try {
      const res = await fetch(buildUrl(`/api/jobs/${jobId}/workflow/coder`), { headers: getHeaders() });
      if (!res.ok) return;
      const { coder } = (await res.json()) as { coder: JobCoderDisposition | null };
      set(s => {
        const m = new Map(s.coderDispositions);
        m.set(jobId, coder);
        return { coderDispositions: m };
      });
    } catch {
      // Keep the existing answer.
    }
  },

  fetchSteps: async (runId) => {
    const res = await fetch(buildUrl(`/api/runs/${runId}/steps`), { headers: getHeaders() });
    if (!res.ok) return;
    const list = (await res.json()) as WorkflowRunStep[];
    set(s => {
      const m = new Map(s.steps);
      m.set(runId, list);
      return { steps: m };
    });
  },

  applyAgentWorkflowUpdated: async (agentEntityId, version) => {
    const cached = get().agentWorkflows.get(agentEntityId);
    if (cached !== undefined && cached.version >= version) return;
    await get().fetchAgentWorkflow(agentEntityId);
  },

  applyJobWorkflowUpdated: async (jobId, updatedAt) => {
    const cached = get().jobWorkflows.get(jobId);
    if (cached !== undefined && cached.updatedAt > updatedAt) return;
    // The graph decides what a Run press does with the coder (which coder,
    // resume or start), so the answer is re-asked whenever the graph changed
    // — a coder switch turns "Resume" into "Run" for the other coder. Only
    // when the answer is already held: a job whose Run control never asked
    // has nothing to keep current.
    const asked = get().coderDispositions.has(jobId);
    await Promise.all([get().fetchJobWorkflow(jobId), asked ? get().fetchCoderDisposition(jobId) : Promise.resolve()]);
  },
}));

/**
 * Lifecycle subscription helper — call once at boot (e.g. in ServerPage) to
 * forward incoming `agentWorkflow:updated` WS frames into the workflow store.
 * Expects the `onAgentWorkflowUpdated` listener from `window.server.agentEntities`.
 * Returns the unsubscribe function.
 */
export function subscribeToAgentWorkflowUpdatedEvents(
  onAgentWorkflowUpdated: (
    callback: (data: { agentEntityId: string; version: number; channelId: string }) => void,
  ) => () => void,
): () => void {
  return onAgentWorkflowUpdated((data) => {
    void useWorkflowStore.getState().applyAgentWorkflowUpdated(data.agentEntityId, data.version);
  });
}

/**
 * Lifecycle subscription helper for `jobWorkflow:updated` WS frames.
 * Job-scoped design runs mutate the job fork directly, outside the workflow
 * engine's runtime event stream, so the visible graph needs this persisted
 * definition invalidation path.
 */
export function subscribeToJobWorkflowUpdatedEvents(
  onJobWorkflowUpdated: (
    callback: (data: { jobId: string; updatedAt: number; channelId: string }) => void,
  ) => () => void,
): () => void {
  return onJobWorkflowUpdated((data) => {
    void useWorkflowStore.getState().applyJobWorkflowUpdated(data.jobId, data.updatedAt);
  });
}
