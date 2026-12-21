import { create } from 'zustand';
import { useShallow } from 'zustand/react/shallow';
import type { Job, JobCoderSwitchResult, NewJobCoderChoice, ToolId, WorktreeCleanupResult } from '@runhq/server-protocol';

/** The session ended. `worktree` is the cleanup outcome, or null when none was requested. */
export interface CloseJobResult { worktree: WorktreeCleanupResult | null }

/** The job was deleted. `worktree` is the cleanup outcome, or null when none was requested. */
export interface DeleteJobResult { worktree: WorktreeCleanupResult | null }

/**
 * A lifecycle request this client has sent for a job and is still waiting on.
 * Ending a session tears down its terminals, preview and (when asked) worktree,
 * and deleting one erases its history — both can take a while, and until they
 * answer the job's row is still in the list looking like nothing happened.
 */
export type JobLifecycleOp = 'ending' | 'deleting';

/**
 * What a "New job" dialog opens pre-filled with, when a surface asks for a job
 * about something specific (a failed deploy run, …) rather than the person
 * starting one from scratch. The dialog is still THE New job dialog — same
 * fields, same agent choice, same Start — it just opens with the brief typed.
 */
export interface NewJobSeed {
  /** Title of the task the job is filed as; without one it is derived from the description's first line. */
  title: string;
  /** The brief the description field opens with. */
  description: string;
  /**
   * Told the id of the task the moment it is filed (before its job starts, so
   * a job that fails to start still leaves its task recorded) — e.g. to link
   * it to the deploy run it was filed for. Not told when the person unticks
   * "Create as todo task": no task, nothing to record.
   */
  onTaskFiled?: (todoId: string) => void;
  /**
   * Offers "Deploy until it works": the job's fixes merge and redeploy this
   * environment until a deploy succeeds (see deployFixLoop.ts).
   */
  deployLoop?: {
    environmentName: string;
    /** Why the box cannot be ticked, in words; null when it can. */
    unavailable: string | null;
    /** Added to the brief when ticked, so the job knows how its work ships. */
    brief: string;
    /** Called with the filed task before its job starts. Throws when it could not be turned on. */
    arm: (todoId: string) => Promise<void>;
  };
}
import { useConnectionStore } from './connectionStore';
import { clearJobStarts } from './jobStarts';
import { platform } from '../platform';

// ---------------------------------------------------------------------------
// Cross-store adapters
// ---------------------------------------------------------------------------
//
// jobStore needs to coordinate with two stores that have NOT been lifted into
// `@runhq/ui` yet (todoStore and workflowStore — both still live in client/).
// To avoid a package -> app dependency, the host application registers small
// adapter implementations at boot via the `register*Adapter` functions below.
//
// Design notes:
//   - The adapter interfaces expose ONLY the operations jobStore actually
//     invokes (not the full underlying store API). When new call sites appear,
//     extend the interface deliberately.
//   - If an adapter is never registered (e.g. a future RN consumer that has
//     no todos surface), the call sites no-op via the optional-chain. This
//     preserves the original try/catch-style "best effort" semantics of the
//     dynamic-import sites it replaces, since those would also have thrown
//     into the surrounding try/catch on a missing module.
//
// These can be removed once todoStore / workflowStore are themselves
// extracted into `@runhq/ui` (planned Phase 1 tasks 1.10+).
// ---------------------------------------------------------------------------

/**
 * Adapter the host wires so jobStore can mutate todo assignments without
 * importing todoStore directly. Invoked when a job is deleted to clear the
 * assignment fields on its linked todo (server-side unassignment is mirrored
 * client-side; status is preserved). Closing a job does not unlink its task —
 * the task keeps its job so the work can be continued from it.
 */
export interface TodoStoreAdapter {
  /** Clear `assignedAgentId` and `jobId` on the todo linked to this job. */
  clearAssignmentForJob(jobId: string): void;
  /**
   * Count todos in a given channel. Used by channelStore to compute the
   * "mark all read" baseline for todo-type channels (which use todo count
   * rather than message count as the unread metric).
   */
  getTodoCountByChannel(channelId: string): number;
  /**
   * Reactive subscription to todo-store changes. Used by unreadStore's
   * `useUnreadCount` hook (via `useSyncExternalStore`) so a todo-type
   * channel's badge updates when todos are added/removed. The callback is
   * fired whenever the underlying todoStore state mutates; the returned
   * function unsubscribes. Optional: callers must handle the undefined case
   * (e.g. tests that mock a minimal adapter).
   */
  subscribeChange?(listener: () => void): () => void;
}

/**
 * Adapter the host wires so jobStore can forward workflow events from the
 * WS bridge into workflowStore without importing it directly.
 */
export interface WorkflowStoreAdapter {
  /** Apply a workflow-event payload from `window.server.jobs.onWorkflowEvent`. */
  applyEvent(event: unknown): void;
}

let _todoStoreAdapter: TodoStoreAdapter | null = null;
let _workflowStoreAdapter: WorkflowStoreAdapter | null = null;

export function registerTodoStoreAdapter(adapter: TodoStoreAdapter): void {
  _todoStoreAdapter = adapter;
}

export function registerWorkflowStoreAdapter(adapter: WorkflowStoreAdapter): void {
  _workflowStoreAdapter = adapter;
}

/**
 * Internal accessor for the todo-store adapter. Exported so that other
 * in-package stores (e.g. channelStore) can share the same registration
 * instead of the host wiring multiple parallel adapters for the same store.
 */
export function todoAdapter(): TodoStoreAdapter | null {
  return _todoStoreAdapter;
}

function workflowAdapter(): WorkflowStoreAdapter | null {
  return _workflowStoreAdapter;
}

// ---------------------------------------------------------------------------

let listenersInitialized = false;
let unsubscribers: Array<() => void> = [];

interface PreJobSelection {
  channelId: string | null;
  projectId: string | null;
}

interface JobState {
  jobs: Map<string, Job>;
  /**
   * The jobs this client is ending or deleting right now, by id — set when the
   * request goes out and cleared when it answers, whatever the answer. Read
   * with {@link useJobLifecycleOp}; written only by `endJob` / `deleteJob`.
   */
  pendingLifecycle: ReadonlyMap<string, JobLifecycleOp>;
  selectedJobId: string | null;
  isLoading: boolean;
  preJobSelection: PreJobSelection | null;
  /**
   * When non-null, the shell renders the QuickTaskModal scoped to this
   * project. Lives in the store (not in a sidebar's local state) so that
   * the inline "new job" button, the project context menu, and the global
   * Ctrl+Shift+J shortcut all share a single source of truth.
   */
  quickTaskProjectId: string | null;
  /** What the open New job dialog was pre-filled with, or null when it opened empty. */
  quickTaskSeed: NewJobSeed | null;

  hydrateJobs: (jobs: Job[]) => void;
  fetchJobs: (filters?: { projectId?: string; agentId?: string; active?: boolean; serverId?: string }) => Promise<void>;
  /**
   * Fetch ONE job into the store if it isn't already there. List hydration
   * (fetchJobs / WS) excludes archived jobs, so a deep-linked selection — a
   * cockpit "View job" link, a notification — can target a job the map never
   * held; this backfills it. A job the server says doesn't exist is remembered
   * and not refetched (no render-loop hammering).
   */
  ensureJob: (jobId: string) => Promise<void>;
  createJob: (data: {
    /** Reference an existing persistent agent. */
    agentId?: string;
    /**
     * Inline agent config — supply this to mint a job with no persistent
     * agent_entities row (QuickTask "+ New Agent" path). Exactly one of
     * `agentId` or `agentConfig` must be set.
     */
    agentConfig?: { name: string; character?: string; template?: string };
    projectId: string;
    todoId?: string;
    /** The job's name, used as given; omitted, the server names it from the task or command. */
    name?: string;
    createBranch?: boolean;
    command?: string;
    /** "Use my browser (private)": the job may drive the starter's own browser, and is theirs alone from its start. */
    remoteBrowser?: boolean;
    /** The tool starting the job — a system job (see `Job.origin`); omitted, the task's own origin, if any. */
    origin?: ToolId;
    /** New job's coder + model pick (only without an agent); omitted, Claude Code on its default. */
    coder?: NewJobCoderChoice;
  }) => Promise<string | null>;
  renameJob: (jobId: string, name: string) => Promise<void>;
  /** Re-name the job from its recent work (server-side); its new name, or why there is none. */
  generateJobName: (jobId: string) => Promise<{ name: string } | { error: string }>;
  /**
   * Switch the job's coder (Claude Code ⇄ Codex) in place. Resolves the
   * switch on success; `{ error }` with the server's reason on a refusal
   * (the target CLI not signed in, a run in flight, …) or a failed request.
   * The store row is updated from the answer; the broadcast confirms it.
   */
  switchJobCoder: (jobId: string, kind: 'claude' | 'codex') => Promise<JobCoderSwitchResult | { error: string; code?: string }>;
  /**
   * End a job's session. `cleanupWorktree` asks the server to remove the job's
   * worktree as well; it obliges only when its own guard agrees nothing can be
   * lost. Resolves `null` ONLY when the request itself failed (nothing
   * happened); otherwise the session ended, and `worktree` is the cleanup
   * outcome — or null when none was requested. Callers must not read "no
   * cleanup outcome" as "the close failed".
   */
  closeJob: (jobId: string, opts?: { cleanupWorktree?: boolean; discardWork?: boolean }) => Promise<CloseJobResult | null>;
  /**
   * Finish with a job: end its session ({@link closeJob}) and archive it. The
   * job is NOT deleted — its row, conversation, branch and (unless cleanup is
   * asked for and safe) worktree stay, and its task keeps pointing at it, so
   * writing on the task later resumes the same conversation. This is what
   * every "end session" / "close job" surface does; only an explicit Delete
   * destroys a job. Resolves like `closeJob`.
   */
  endJob: (jobId: string, opts?: { cleanupWorktree?: boolean; discardWork?: boolean }) => Promise<CloseJobResult | null>;
  /**
   * Delete a job for good. `cleanupWorktree` asks the server to remove its
   * worktree too, under the same guard as {@link closeJob}. Resolves the
   * cleanup outcome; `'busy'` when another delete of it is already running
   * (its broadcast removes the row); `null` when the delete failed (the job stays).
   */
  deleteJob: (jobId: string, opts?: { cleanupWorktree?: boolean; discardWork?: boolean }) => Promise<DeleteJobResult | 'busy' | null>;
  reorderJobs: (jobIds: string[]) => Promise<void>;
  setJobOwner: (jobId: string, ownerUserId: string | null) => Promise<void>;
  /**
   * Pin or unpin a job. A pinned job is exempt from every automatic removal
   * (deployed-jobs reaper, post-deploy auto-close) however long it has been
   * done/deployed. Optimistic, with rollback on failure. Resolves `true` when
   * the server applied the change and `false` when it was rolled back, so a
   * caller can tell the user — the store never rejects.
   */
  setJobPinned: (jobId: string, pinned: boolean) => Promise<boolean>;
  /**
   * Archive a job by hand, or bring an archived one back into the list.
   * Optimistic with rollback, like `setJobPinned`; resolves `true` when the
   * server applied it. Unlike the automatic sweeps this is not refused for a
   * pinned or still-working job — it is the user's own instruction.
   */
  setJobArchived: (jobId: string, archived: boolean) => Promise<boolean>;
  /**
   * Fetch a project's ARCHIVED jobs into the store (the sidebar's Archived
   * section). Every ordinary list excludes them, so they only ever arrive
   * through here or through `ensureJob`.
   *
   * MERGES — it must not use `fetchJobs`, which replaces the whole map, and it
   * adopts a fetched row only when it is at least as fresh as the one held, so
   * a slow response cannot undo a live job's newer state.
   */
  loadArchivedJobs: (projectId: string) => Promise<void>;
  selectJob: (jobId: string | null) => void;
  savePreJobSelection: (selection: PreJobSelection) => void;
  consumePreJobSelection: () => PreJobSelection | null;
  /** Open the New job dialog for a project (optionally pre-filled), or close it with `null`. */
  setQuickTaskProjectId: (projectId: string | null, seed?: NewJobSeed) => void;
  clearAll: () => void;
  setupListeners: () => () => void;

  getJob: (jobId: string) => Job | undefined;
  getJobsByProject: (projectId: string) => Job[];
  getActiveJobsByAgent: (agentId: string) => Job[];
}

/** ensureJob bookkeeping: in-flight dedupe + jobs the server said don't exist. */
const ensureJobInFlight = new Map<string, Promise<void>>();
const ensureJobMisses = new Set<string>();

/**
 * Runs one lifecycle request with the job marked as `op` until it answers.
 * Every surface that ends or deletes a job comes through `endJob` /
 * `deleteJob`, so marking here is what lets the job's row say so, wherever the
 * request was started from.
 */
async function withLifecycleOp<T>(jobId: string, op: JobLifecycleOp, run: () => Promise<T>): Promise<T> {
  useJobStore.setState((state) => {
    const pendingLifecycle = new Map(state.pendingLifecycle);
    pendingLifecycle.set(jobId, op);
    return { pendingLifecycle };
  });
  try {
    return await run();
  } finally {
    useJobStore.setState((state) => {
      // Only our own mark: a different request since (end, then delete) owns its own.
      if (state.pendingLifecycle.get(jobId) !== op) return state;
      const pendingLifecycle = new Map(state.pendingLifecycle);
      pendingLifecycle.delete(jobId);
      return { pendingLifecycle };
    });
  }
}

export const useJobStore = create<JobState>()((set, get) => ({
  jobs: new Map(),
  pendingLifecycle: new Map(),
  selectedJobId: null,
  isLoading: false,
  preJobSelection: null,
  quickTaskProjectId: null,
  quickTaskSeed: null,

  hydrateJobs: (jobs: Job[]) => {
    const jobMap = new Map<string, Job>();
    for (const s of jobs) jobMap.set(s.id, s);
    set({ jobs: jobMap, isLoading: false });
  },

  fetchJobs: async (filters?) => {
    set({ isLoading: true });
    try {
      const jobs = await window.server.jobs.list(filters as any);
      const jobMap = new Map<string, Job>();
      for (const s of jobs) jobMap.set(s.id, s);
      set({ jobs: jobMap, isLoading: false });
    } catch (error) {
      console.error('[JobStore] Failed to fetch jobs:', error);
      set({ isLoading: false });
    }
  },

  ensureJob: async (jobId) => {
    if (get().jobs.has(jobId) || ensureJobMisses.has(jobId)) return;
    const pending = ensureJobInFlight.get(jobId);
    if (pending) return pending;
    const p = (async () => {
      try {
        const job = await window.server.jobs.get(jobId);
        if (!job) {
          ensureJobMisses.add(jobId);
          return;
        }
        set((state) => {
          const jobs = new Map(state.jobs);
          const existing = jobs.get(job.id);
          // Only set if no newer version arrived via WS while in-flight.
          if (!existing || job.updatedAt >= existing.updatedAt) jobs.set(job.id, job);
          return { jobs };
        });
      } catch (error) {
        // Transient failure: log, but do NOT record a miss — the next state
        // change may retry against a recovered connection.
        console.error('[JobStore] Failed to fetch job:', jobId, error);
      } finally {
        ensureJobInFlight.delete(jobId);
      }
    })();
    ensureJobInFlight.set(jobId, p);
    return p;
  },

  createJob: async (data) => {
    try {
      const job = await window.server.jobs.create(data as any);
      if (job) {
        set((state) => {
          const jobs = new Map(state.jobs);
          const existing = jobs.get(job.id);
          // Only set if no newer version arrived via WS while the HTTP request was in-flight
          if (!existing || job.updatedAt >= existing.updatedAt) {
            jobs.set(job.id, job);
          }
          return { jobs };
        });
        // The backing channel is pushed via WS chat-channel:change event
        return job.id;
      }
      return null;
    } catch (error) {
      console.error('[JobStore] Failed to create job:', error);
      return null;
    }
  },

  renameJob: async (jobId, name) => {
    try {
      const job = await window.server.jobs.rename(jobId, name);
      if (job) {
        set((state) => {
          const jobs = new Map(state.jobs);
          jobs.set(job.id, job);
          return { jobs };
        });
      }
    } catch (error) {
      console.error('[JobStore] Failed to rename job:', error);
    }
  },

  generateJobName: async (jobId) => {
    let outcome: Awaited<ReturnType<typeof window.server.jobs.generateName>>;
    try {
      outcome = await window.server.jobs.generateName(jobId);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    if ('error' in outcome) return outcome;
    const { job } = outcome;
    set((state) => {
      const jobs = new Map(state.jobs);
      jobs.set(job.id, job);
      return { jobs };
    });
    return { name: job.name ?? '' };
  },

  switchJobCoder: async (jobId, kind) => {
    let outcome: Awaited<ReturnType<typeof window.server.jobs.switchCoder>>;
    try {
      outcome = await window.server.jobs.switchCoder(jobId, kind);
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) };
    }
    if (!outcome) return { error: 'Not connected to the server' };
    if ('error' in outcome) return outcome;
    const { job, ...result } = outcome;
    set((state) => {
      const jobs = new Map(state.jobs);
      jobs.set(job.id, job);
      return { jobs };
    });
    return result;
  },

  closeJob: async (jobId, opts) => {
    try {
      const result = await window.server.jobs.close(jobId, opts);
      if (!result?.job) return null;
      const job = result.job;
      set((state) => {
        const jobs = new Map(state.jobs);
        jobs.set(job.id, job);
        return { jobs };
      });
      return { worktree: result.worktree ?? null };
    } catch (error) {
      console.error('[JobStore] Failed to close job:', error);
      return null;
    }
  },

  endJob: (jobId, opts) => withLifecycleOp(jobId, 'ending', async () => {
    const outcome = await get().closeJob(jobId, opts);
    // A failed close changed nothing (or another closer is still tearing
    // down): leave the job exactly where it is.
    if (outcome) await get().setJobArchived(jobId, true);
    return outcome;
  }),

  deleteJob: (jobId, opts) => withLifecycleOp(jobId, 'deleting', async () => {
    try {
      const outcome = await window.server.jobs.delete(jobId, opts);
      if (outcome && outcome !== 'busy') {
        set((state) => {
          const jobs = new Map(state.jobs);
          jobs.delete(jobId);
          const selectedJobId = state.selectedJobId === jobId ? null : state.selectedJobId;
          return { jobs, selectedJobId };
        });
        // Clear assignment fields on the linked todo, but preserve status
        todoAdapter()?.clearAssignmentForJob(jobId);
      }
      return outcome;
    } catch (error) {
      console.error('[JobStore] Failed to delete job:', error);
      return null;
    }
  }),

  reorderJobs: async (jobIds) => {
    // Optimistic update: sortOrder = position in the new order. Only a job
    // whose position actually moved gets a new object. Everything keyed on a
    // job's identity — the list rows, the open job's pane, every `useJob` —
    // re-renders for a changed job, so a drop that moves one row must not
    // read as "every job changed".
    // What each moved job was, and what it was replaced with: a refused order
    // is undone to the very objects it had.
    const moved = new Map<string, { was: Job; set: Job }>();
    set((state) => {
      let jobs: Map<string, Job> | null = null;
      jobIds.forEach((id, index) => {
        const job = state.jobs.get(id);
        if (!job || job.sortOrder === index) return;
        if (!jobs) jobs = new Map(state.jobs);
        const next = { ...job, sortOrder: index };
        jobs.set(id, next);
        moved.set(id, { was: job, set: next });
      });
      return jobs ? { jobs } : state;
    });
    try {
      await window.server.jobs.reorder(jobIds);
    } catch (error) {
      console.error('[JobStore] Failed to reorder jobs:', error);
      // Rolled back, as the owner, pin and archive changes are: an order the
      // server refused would otherwise sit on screen until a reload undid it.
      // A job that changed since (a teammate's reorder, a job:change) is no
      // longer this drop's to undo and keeps what the server said.
      if (moved.size === 0) return;
      set((state) => {
        let jobs: Map<string, Job> | null = null;
        for (const [id, { was, set: placed }] of moved) {
          if (state.jobs.get(id) !== placed) continue;
          if (!jobs) jobs = new Map(state.jobs);
          jobs.set(id, was);
        }
        return jobs ? { jobs } : state;
      });
    }
  },

  setJobOwner: async (jobId, ownerUserId) => {
    // Optimistic: regroup immediately. The job:change broadcast confirms it.
    const prevOwner = get().jobs.get(jobId)?.ownerUserId ?? null;
    set((state) => {
      const jobs = new Map(state.jobs);
      const job = jobs.get(jobId);
      if (job) jobs.set(jobId, { ...job, ownerUserId });
      return { jobs };
    });
    try {
      await window.server.jobs.setOwner(jobId, ownerUserId);
    } catch (error) {
      console.error('[JobStore] Failed to set job owner:', error);
      // Roll back the optimistic regroup on failure.
      set((state) => {
        const jobs = new Map(state.jobs);
        const job = jobs.get(jobId);
        if (job) jobs.set(jobId, { ...job, ownerUserId: prevOwner });
        return { jobs };
      });
    }
  },

  setJobPinned: async (jobId, pinned) => {
    // Optimistic: show the pin the instant the user clicks. The server stamps
    // the authoritative pinnedAt, adopted from its response / the job:change
    // broadcast.
    const prevPinnedAt = get().jobs.get(jobId)?.pinnedAt ?? null;
    const patch = (pinnedAt: number | null) => set((state) => {
      const jobs = new Map(state.jobs);
      const job = jobs.get(jobId);
      if (job) jobs.set(jobId, { ...job, pinnedAt });
      return { jobs };
    });
    patch(pinned ? Date.now() : null);
    let job: Job | null = null;
    try {
      job = await window.server.jobs.setPinned(jobId, pinned);
    } catch (error) {
      console.error('[JobStore] Failed to set job pin:', error);
    }
    if (!job) {
      // Rejected, 404, or not connected — the optimistic pin was never real.
      patch(prevPinnedAt);
      return false;
    }
    set((state) => {
      const jobs = new Map(state.jobs);
      jobs.set(job!.id, job!);
      return { jobs };
    });
    return true;
  },

  setJobArchived: async (jobId, archived) => {
    // Optimistic: the row must leave (or rejoin) the list on the click, not on
    // the round-trip. The server stamps the authoritative archivedAt/reason.
    const previous = get().jobs.get(jobId);
    const prevArchivedAt = previous?.archivedAt ?? null;
    const prevReason = previous?.archiveReason ?? null;
    const patch = (archivedAt: number | null, archiveReason: Job['archiveReason']) => set((state) => {
      const jobs = new Map(state.jobs);
      const job = jobs.get(jobId);
      if (job) jobs.set(jobId, { ...job, archivedAt, archiveReason });
      return { jobs };
    });
    patch(archived ? Date.now() : null, archived ? { kind: 'manual', userId: null } : null);
    let job: Job | null = null;
    try {
      job = await window.server.jobs.setArchived(jobId, archived);
    } catch (error) {
      console.error('[JobStore] Failed to set job archived:', error);
    }
    if (!job) {
      // Rejected, 404, or not connected — the optimistic change was never real.
      patch(prevArchivedAt, prevReason);
      return false;
    }
    set((state) => {
      const jobs = new Map(state.jobs);
      jobs.set(job!.id, job!);
      return { jobs };
    });
    return true;
  },

  loadArchivedJobs: async (projectId) => {
    try {
      const fetched = await window.server.jobs.list({ projectId, includeArchived: true });
      set((state) => {
        const jobs = new Map(state.jobs);
        for (const job of fetched) {
          const existing = jobs.get(job.id);
          // The live half of this response is a second opinion on rows the
          // ordinary hydration already owns; take it only when it is not older.
          if (!existing || job.updatedAt >= existing.updatedAt) jobs.set(job.id, job);
        }
        return { jobs };
      });
    } catch (error) {
      console.error('[JobStore] Failed to load archived jobs:', error);
    }
  },

  selectJob: (jobId) => {
    set({ selectedJobId: jobId });
    // Persist last-view selection for the current server. Sync action wraps an
    // async storage write — fire-and-forget mirrors the previous try/catch
    // behaviour (UI persistence; any failure is non-fatal).
    if (jobId) {
      const sid = useConnectionStore.getState().serverId;
      if (sid) {
        void platform()
          .storage.set(`runhq:last-view:${sid}`, JSON.stringify({ type: 'job', id: jobId }))
          .catch(() => {});
      }
    }
  },

  savePreJobSelection: (selection) => set({ preJobSelection: selection }),

  consumePreJobSelection: () => {
    const selection = get().preJobSelection;
    if (selection) set({ preJobSelection: null });
    return selection;
  },

  setQuickTaskProjectId: (projectId, seed) =>
    set({ quickTaskProjectId: projectId, quickTaskSeed: projectId && seed ? seed : null }),

  clearAll: () => {
    unsubscribers.forEach(u => u());
    unsubscribers = [];
    listenersInitialized = false;
    ensureJobInFlight.clear();
    ensureJobMisses.clear();
    clearJobStarts();
    set({ jobs: new Map(), pendingLifecycle: new Map(), selectedJobId: null, isLoading: false, preJobSelection: null, quickTaskProjectId: null, quickTaskSeed: null });
  },

  setupListeners: () => {
    if (listenersInitialized) return () => {};
    listenersInitialized = true;
    unsubscribers.forEach(u => u());
    unsubscribers = [];

    unsubscribers.push(window.server.jobs.onCreated((data: any) => {
      const job = data.job || data;
      set((state) => {
        const jobs = new Map(state.jobs);
        jobs.set(job.id, job);
        return { jobs };
      });
    }));

    unsubscribers.push(window.server.jobs.onUpdated((data: any) => {
      const job = data.job || data;
      set((state) => {
        const jobs = new Map(state.jobs);
        jobs.set(job.id, job);
        return { jobs };
      });
    }));

    unsubscribers.push(window.server.jobs.onClosed((data: any) => {
      const job = data.job || data;
      set((state) => {
        const jobs = new Map(state.jobs);
        jobs.set(job.id, job);
        return { jobs };
      });
    }));

    unsubscribers.push(window.server.jobs.onDeleted((data: any) => {
      const jobId = data.jobId || data.id || data;
      set((state) => {
        const jobs = new Map(state.jobs);
        jobs.delete(jobId);
        return { jobs };
      });
    }));

    unsubscribers.push(window.server.jobs.onWorkflowEvent((event: any) => {
      workflowAdapter()?.applyEvent(event);
    }));

    return () => {
      unsubscribers.forEach(u => u());
      unsubscribers = [];
      listenersInitialized = false;
    };
  },

  getJob: (jobId) => get().jobs.get(jobId),
  getJobsByProject: (projectId) => {
    return Array.from(get().jobs.values())
      .filter(s => s.projectId === projectId)
      .sort((a, b) => a.sortOrder - b.sortOrder || b.createdAt - a.createdAt);
  },
  getActiveJobsByAgent: (agentId) => {
    return Array.from(get().jobs.values())
      .filter(s => s.agentId === agentId && s.status !== 'completed')
      .sort((a, b) => a.sortOrder - b.sortOrder || b.createdAt - a.createdAt);
  },
}));

export const useJob = (jobId: string) =>
  useJobStore((state) => state.jobs.get(jobId));

/** The lifecycle request this client has in flight for the job, if any. */
export const useJobLifecycleOp = (jobId: string): JobLifecycleOp | undefined =>
  useJobStore((state) => state.pendingLifecycle.get(jobId));

// `useShallow` is load-bearing: the selector builds a new array on every call,
// so without it any change anywhere in the job map — another project's job,
// a heartbeat on one of these — handed subscribers a fresh reference and
// re-rendered their whole list. Shallow-equal arrays keep the old one.
/**
 * A project's LIVE jobs, in display order.
 *
 * Archived rows are excluded here rather than by each consumer, because the
 * store is not only filled from list queries that already exclude them: a deep
 * link fetches one straight in (`ensureJob`), and the sidebar's Archived
 * section fetches them by the dozen (`loadArchivedJobs`). Every list that used
 * the raw map would otherwise sprout archived rows the moment someone opened
 * that section. A surface that wants the archived ones asks for them by name
 * ({@link useArchivedJobsByProject}).
 */
export const useJobsByProject = (projectId: string) =>
  useJobStore(useShallow((state) =>
    Array.from(state.jobs.values())
      .filter(s => s.projectId === projectId && s.archivedAt == null)
      .sort((a, b) => a.sortOrder - b.sortOrder || b.createdAt - a.createdAt)
  ));

/**
 * A project's ARCHIVED jobs, most recently archived first — the order someone
 * looking for the job that just disappeared wants. Only ever non-empty after
 * `loadArchivedJobs` (or a deep link) has put archived rows in the store.
 */
export const useArchivedJobsByProject = (projectId: string) =>
  useJobStore(useShallow((state) =>
    Array.from(state.jobs.values())
      .filter(s => s.projectId === projectId && s.archivedAt != null)
      .sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0))
  ));

export const useActiveJobs = () =>
  useJobStore((state) =>
    Array.from(state.jobs.values()).filter(s => s.status !== 'completed')
  );
