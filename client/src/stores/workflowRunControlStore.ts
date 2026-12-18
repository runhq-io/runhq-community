import { create } from 'zustand';

/**
 * Whether a job's workflow can be run right now, and why not when it can't.
 *
 * Published by the job's always-mounted WorkflowChannelView: from the live
 * canvas once the graph has been shown (which trigger fires, whether the
 * definition validates, whether a save is in flight), from the stored workflow
 * before that (see components/workflow/runGate.ts). Consumed by any surface that wants to offer a Run
 * control without embedding the canvas: today that's the job's tool tab bar,
 * which sits next to the graph toggle.
 */
export interface JobRunGate {
  /**
   * The trigger node a Run press fires. Undefined when the graph has no trigger
   * (or is read-only) — hosts should offer no Run control at all in that case,
   * rather than a permanently disabled one.
   */
  triggerNodeId?: string;
  /** Set → Run is disabled, and this is the reason (surfaced as the tooltip). */
  disabledReason?: string;
  /** A run is being created, or one is already running/queued for this job. */
  busy: boolean;
  /**
   * A Run press resumes the conversation the job's coder already holds rather
   * than starting one — the server's own start-or-resume decision, made ahead
   * of the run (GET /jobs/:jobId/workflow/coder). What the control is labelled
   * on: "Resume" only when a press will in fact resume. Absent until answered,
   * and for a graph that launches no coder.
   */
  resumes?: boolean;
  /**
   * Why the last Run press failed, cleared by the next one. Published because a
   * Run pressed from outside the canvas leaves the graph closed, and the
   * canvas's own error banner would then never be seen.
   */
  error?: string;
}

interface WorkflowRunControlStore {
  /** jobId → gate, present only while that job's view is mounted. */
  gates: Map<string, JobRunGate>;
  /**
   * jobId → the trigger node to fire. Every Run press — canvas toolbar, trigger
   * inspector, or the job's tool tab bar — lands here, and the job's mounted
   * graph view dispatches it immediately: that view owns the run call and the
   * run drawer that opens on success. Shared state (rather than view-local) is
   * what lets a Run press outside the canvas run through that same code path.
   * The view clears the entry once the run has been fired.
   */
  requestedTrigger: Map<string, string>;

  /** Publish (or, with `null`, retract on unmount) a job's gate. */
  publishGate(jobId: string, gate: JobRunGate | null): void;
  /**
   * Run the job's default trigger. No-ops when the graph isn't runnable, so
   * callers never have to re-derive the gate before calling.
   */
  requestRun(jobId: string): void;
  /** Run one specific trigger — the canvas and trigger-inspector Run buttons. */
  requestRunTrigger(jobId: string, triggerNodeId: string): void;
  /** Drop a request once it has been dispatched, or when its graph unmounts. */
  clearRequest(jobId: string): void;
}

const sameGate = (a: JobRunGate | undefined, b: JobRunGate): boolean =>
  !!a &&
  a.triggerNodeId === b.triggerNodeId &&
  a.disabledReason === b.disabledReason &&
  a.busy === b.busy &&
  a.resumes === b.resumes &&
  a.error === b.error;

/**
 * The verb on a Run control: what a press does to the job's coder. Every
 * surface offering the same press (the tool tab bar, the canvas toolbar) reads
 * the same word from here, so they cannot disagree.
 */
export const runControlLabel = (gate: Pick<JobRunGate, 'resumes'> | undefined): 'Run' | 'Resume' =>
  gate?.resumes ? 'Resume' : 'Run';

/** The tooltip on an enabled Run control — the label's promise, spelled out. */
export const runControlTitle = (gate: Pick<JobRunGate, 'resumes'> | undefined): string =>
  gate?.resumes ? 'Resume this workflow now — the coder continues its conversation' : 'Run this workflow now';

/** Map setter returning a fresh Map so Zustand's identity check fires. */
function withEntry<V>(map: Map<string, V>, key: string, value: V | null): Map<string, V> {
  const next = new Map(map);
  if (value === null) next.delete(key);
  else next.set(key, value);
  return next;
}

export const useWorkflowRunControlStore = create<WorkflowRunControlStore>((set, get) => ({
  gates: new Map(),
  requestedTrigger: new Map(),

  publishGate: (jobId, gate) => {
    // The editor re-publishes on every render pass; bail when nothing changed
    // so subscribed headers don't re-render (and the publishing effect doesn't
    // loop through a new Map identity).
    if (gate !== null && sameGate(get().gates.get(jobId), gate)) return;
    if (gate === null && !get().gates.has(jobId)) return;
    set(s => ({ gates: withEntry(s.gates, jobId, gate) }));
  },

  requestRun: (jobId) => {
    const gate = get().gates.get(jobId);
    if (!gate?.triggerNodeId || gate.disabledReason || gate.busy) return;
    get().requestRunTrigger(jobId, gate.triggerNodeId);
  },

  requestRunTrigger: (jobId, triggerNodeId) => {
    set(s => ({ requestedTrigger: withEntry(s.requestedTrigger, jobId, triggerNodeId) }));
  },

  clearRequest: (jobId) => {
    if (!get().requestedTrigger.has(jobId)) return;
    set(s => ({ requestedTrigger: withEntry(s.requestedTrigger, jobId, null) }));
  },
}));
