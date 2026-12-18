import { create } from 'zustand';
import type { MergeMethod } from '../components/github/MergeButton';

/**
 * Whether a job's pull request can be merged right now, and a request channel to
 * fire that merge from outside the job view.
 *
 * This is the merge sibling of `workflowRunControlStore`: the job's mounted view
 * (`JobView`) is the only surface that knows the live merge state (a PR exists,
 * it's open, it's not a draft, it's not already merged, no merge is in flight)
 * AND owns the merge call with all its reconciliation (base sync, conflict
 * probing, `markMerged`, the viewed-job guard). So JobView publishes a gate here
 * and consumes merge requests, and any other surface — today the global
 * Ctrl+Shift+M shortcut in `Layout` — can request a merge without re-deriving the
 * gate or duplicating the merge routine. Shared state (rather than view-local) is
 * what lets a merge pressed outside JobView run through that same code path.
 */
export interface JobMergeGate {
  /**
   * True when this job's PR can be merged right now. False (or no gate at all)
   * means hosts should not fire a merge — there's nothing mergeable, or it's a
   * draft / already merged / mid-merge.
   */
  canMerge: boolean;
  /** A merge is being created for this job. */
  busy: boolean;
}

interface JobMergeControlStore {
  /** jobId → gate, present only while that job's view is mounted. */
  gates: Map<string, JobMergeGate>;
  /**
   * jobId → the merge method to fire. Every merge request — today the chat/global
   * Ctrl+Shift+M shortcut — lands here, and the job's mounted view takes it
   * (`takeRequest`) and dispatches it through its own merge routine.
   */
  requestedMerge: Map<string, MergeMethod>;

  /** Publish (or, with `null`, retract on unmount) a job's gate. */
  publishGate(jobId: string, gate: JobMergeGate | null): void;
  /**
   * Merge the job's PR with the given method (default: a merge commit, matching
   * the Merge button's default click). No-ops when the gate says the job isn't
   * mergeable or a merge is already in flight, so callers never have to re-derive
   * the gate before calling.
   */
  requestMerge(jobId: string, method?: MergeMethod): void;
  /**
   * Consume the job's pending request: returns its method and removes it in the
   * same step, or null when there is none. A request is a one-shot message, so
   * taking it is what makes a dispatch happen exactly once — a second take (a
   * StrictMode effect re-run, a re-render) finds nothing — without any
   * view-held "already dispatching" flag, which a view reused across job
   * switches would wrongly share between jobs.
   */
  takeRequest(jobId: string): MergeMethod | null;
  /** Drop an undispatched request, e.g. when its view unmounts. */
  clearRequest(jobId: string): void;
}

const sameGate = (a: JobMergeGate | undefined, b: JobMergeGate): boolean =>
  !!a && a.canMerge === b.canMerge && a.busy === b.busy;

/** Map setter returning a fresh Map so Zustand's identity check fires. */
function withEntry<V>(map: Map<string, V>, key: string, value: V | null): Map<string, V> {
  const next = new Map(map);
  if (value === null) next.delete(key);
  else next.set(key, value);
  return next;
}

export const useJobMergeControlStore = create<JobMergeControlStore>((set, get) => ({
  gates: new Map(),
  requestedMerge: new Map(),

  publishGate: (jobId, gate) => {
    // JobView re-publishes on every render pass; bail when nothing changed so
    // subscribed hosts don't re-render (and the publishing effect doesn't loop
    // through a new Map identity).
    if (gate !== null && sameGate(get().gates.get(jobId), gate)) return;
    if (gate === null && !get().gates.has(jobId)) return;
    set(s => ({ gates: withEntry(s.gates, jobId, gate) }));
  },

  requestMerge: (jobId, method = 'merge') => {
    const gate = get().gates.get(jobId);
    if (!gate?.canMerge || gate.busy) return;
    set(s => ({ requestedMerge: withEntry(s.requestedMerge, jobId, method) }));
  },

  takeRequest: (jobId) => {
    const method = get().requestedMerge.get(jobId);
    if (method === undefined) return null;
    set(s => ({ requestedMerge: withEntry(s.requestedMerge, jobId, null) }));
    return method;
  },

  clearRequest: (jobId) => {
    if (!get().requestedMerge.has(jobId)) return;
    set(s => ({ requestedMerge: withEntry(s.requestedMerge, jobId, null) }));
  },
}));
