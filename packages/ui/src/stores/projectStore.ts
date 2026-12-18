import { create } from 'zustand';
import { DEPLOY_AUDITS_NOT_STORED_MESSAGE, deployAuditsNotStored } from '../deploy/deploySettings';
import type { Project } from '@runhq/server-protocol';
import { useConnectionStore } from './connectionStore';
import { rememberLastProject } from './lastProjectMemory';
import { platform } from '../platform';
// Note: platform() must NOT be called at module top level — it throws if
// configurePlatform() hasn't run yet. Call it inside function bodies only.

let listenersInitialized = false;
let unsubscribers: Array<() => void> = [];

const visitsKey = (serverId: string) => `runhq:project-visits:${serverId}`;

/** Parse a stored visits map; `{}` on missing/malformed data. */
function parseVisits(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as Record<string, number>;
    if (parsed && typeof parsed === 'object') return parsed;
  } catch { /* ignore malformed */ }
  return {};
}

/**
 * Per-project newest-timestamp merge. The visits map lives in localStorage and
 * is shared by every tab on this origin, so any writer may hold a stale copy;
 * taking the max per key makes concurrent writers converge instead of wiping
 * each other's history.
 */
function mergeVisits(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
  const out = { ...a };
  for (const [id, ts] of Object.entries(b)) {
    if (!(id in out) || ts > out[id]) out[id] = ts;
  }
  return out;
}

/** Load the per-server project last-visited map from storage into the store. */
function loadProjectVisits(
  set: (partial: Partial<ProjectState>) => void,
  get: () => ProjectState,
  serverId: string | null | undefined,
): void {
  if (!serverId) return;
  void platform()
    .storage.get(visitsKey(serverId))
    .then((raw) => {
      // Merge rather than replace: a visit recorded between the read and this
      // resolution (e.g. the boot-time seed selection) must not be dropped.
      set({ projectVisits: mergeVisits(parseVisits(raw), get().projectVisits) });
    })
    .catch(() => {});
}

/**
 * Persist a project visit. Reads the FRESHEST stored map and merges into it —
 * never bulk-overwrites storage from in-memory state, which may be empty
 * (boot: the async load hasn't resolved when the seed selection fires) or
 * stale (another tab persisted visits since this tab hydrated). Both cases
 * destroyed the saved picker order before this was a read-merge-write.
 */
async function persistProjectVisit(
  set: (partial: Partial<ProjectState>) => void,
  get: () => ProjectState,
  serverId: string,
  projectId: string,
  visitedAt: number,
): Promise<void> {
  try {
    const key = visitsKey(serverId);
    const stored = parseVisits(await platform().storage.get(key));
    const visits = { ...mergeVisits(stored, get().projectVisits), [projectId]: visitedAt };
    set({ projectVisits: visits });
    await platform().storage.set(key, JSON.stringify(visits));
  } catch { /* UI persistence is best-effort; any failure is non-fatal */ }
}

interface ProjectState {
  projects: Map<string, Project>;
  selectedProjectId: string | null;
  /**
   * Sidebar focus indicator. Purely visual — does NOT change which view is rendered
   * in the main area. Set by the dashboard when a project tile is clicked so the
   * sidebar can scroll the project to the top and outline it.
   */
  highlightedProjectId: string | null;
  /** Bumped each time the dashboard requests a sidebar focus, even if the highlighted id
   * hasn't changed (so re-clicking the same tile re-scrolls). */
  highlightTick: number;
  isLoading: boolean;
  /** Per-project last-visited epoch ms (current server). Drives most-recent-first
   *  ordering in the project picker. Persisted per server in storage. */
  projectVisits: Record<string, number>;

  hydrateProjects: (projects: Project[]) => void;
  fetchProjects: (serverId?: string) => Promise<void>;
  createProject: (data: { name: string; serverId?: string; folderName?: string }) => Promise<string | null>;
  updateProject: (projectId: string, updates: Partial<Project>) => Promise<void>;
  /**
   * Take a project record the server just returned from a write — the same
   * record its `tank:updated` broadcast will carry — so the change shows
   * without waiting for the broadcast.
   */
  applyProject: (project: Project) => void;
  /**
   * Delete a project. `confirmName` must be the project's exact name — the
   * server rejects the request otherwise (deletion is irreversible and does
   * not cascade). Rejects on failure; callers must surface the error.
   */
  deleteProject: (projectId: string, confirmName: string) => Promise<void>;
  selectProject: (projectId: string | null) => void;
  highlightProject: (projectId: string | null) => void;
  reorder: (projectIds: string[]) => Promise<void>;
  clearAll: () => void;
  setupListeners: () => () => void;

  getProject: (projectId: string) => Project | undefined;
  getProjectList: () => Project[];
}

/**
 * A snapshot replaces the whole project map, so a selection it does not contain
 * names a project that no longer exists — deleted from another device, or from
 * another tab. Dropping it is what lets the caller's entry-project seed pick a
 * real one; keeping it renders the workspace against a dead id.
 *
 * Returns a partial to spread into the SAME `set` as the new map, so no render
 * ever sees the map and the selection disagree.
 */
function selectionIn(
  projects: Map<string, Project>,
  selectedProjectId: string | null,
): { selectedProjectId?: null } {
  if (!selectedProjectId || projects.has(selectedProjectId)) return {};
  return { selectedProjectId: null };
}

export const useProjectStore = create<ProjectState>()((set, get) => ({
  projects: new Map(),
  selectedProjectId: null,
  highlightedProjectId: null,
  highlightTick: 0,
  isLoading: false,
  projectVisits: {},

  hydrateProjects: (projects: Project[]) => {
    const projectMap = new Map<string, Project>();
    for (const t of projects) projectMap.set(t.id, t);
    set({ projects: projectMap, isLoading: false, ...selectionIn(projectMap, get().selectedProjectId) });
    loadProjectVisits(set, get, useConnectionStore.getState().serverId);
  },

  fetchProjects: async (serverId?) => {
    set({ isLoading: true });
    try {
      const projects = await window.server.projects.list(serverId);
      const projectMap = new Map<string, Project>();
      for (const t of projects) projectMap.set(t.id, t);
      set({ projects: projectMap, isLoading: false, ...selectionIn(projectMap, get().selectedProjectId) });
      loadProjectVisits(set, get, serverId ?? useConnectionStore.getState().serverId);
    } catch (error) {
      console.error('[ProjectStore] Failed to fetch projects:', error);
      set({ isLoading: false });
    }
  },

  createProject: async (data) => {
    try {
      const project = await window.server.projects.create(data);
      if (project) {
        set((state) => {
          const projects = new Map(state.projects);
          projects.set(project.id, project);
          return { projects };
        });
        return project.id;
      }
      return null;
    } catch (error) {
      console.error('[ProjectStore] Failed to create project:', error);
      return null;
    }
  },

  updateProject: async (projectId, updates) => {
    let project: Project | null;
    try {
      project = await window.server.projects.update(projectId, updates);
    } catch (error) {
      // Do NOT swallow: a save that errored must reject so callers (e.g.
      // ProjectSettingsPage) surface the failure instead of a false
      // "Changes saved!" that silently loses the user's edits.
      console.error('[ProjectStore] Failed to update project:', error);
      throw error;
    }
    if (!project) {
      // The transport returned no persisted project (e.g. not connected, or a
      // non-2xx mapped to null). Nothing was saved — fail loudly rather than
      // resolve as success.
      throw new Error(`Project update for ${projectId} did not persist`);
    }
    set((state) => {
      const projects = new Map(state.projects);
      projects.set(project!.id, project!);
      return { projects };
    });
    // Everything else went in, so the record above is the truth; but a save that
    // lost the person's audits must not read as saved (see deployAuditsNotStored).
    if (deployAuditsNotStored(updates.deployConfig, project.deployConfig)) {
      throw new Error(DEPLOY_AUDITS_NOT_STORED_MESSAGE);
    }
  },

  // `confirmName` must be the project's exact name — the server rejects the
  // delete without it. Do NOT swallow: a rejected confirmation (or a 403/404)
  // has to reach the confirm dialog so the user sees why nothing happened,
  // rather than watching the dialog close on a project that still exists.
  deleteProject: async (projectId, confirmName) => {
    try {
      await window.server.projects.delete(projectId, confirmName);
    } catch (error) {
      console.error('[ProjectStore] Failed to delete project:', error);
      throw error;
    }
    set((state) => {
      const projects = new Map(state.projects);
      projects.delete(projectId);
      const selectedProjectId = state.selectedProjectId === projectId ? null : state.selectedProjectId;
      return { projects, selectedProjectId };
    });
  },

  applyProject: (project) => {
    set((state) => {
      const projects = new Map(state.projects);
      projects.set(project.id, project);
      return { projects };
    });
  },

  selectProject: (projectId) => {
    set({ selectedProjectId: projectId });
    // Persist last-view selection for the current server. Sync action wraps an
    // async storage write — fire-and-forget mirrors the previous try/catch
    // behaviour (UI persistence; any failure is non-fatal).
    if (projectId) {
      const sid = useConnectionStore.getState().serverId;
      if (sid) {
        void platform()
          .storage.set(`runhq:last-view:${sid}`, JSON.stringify({ type: 'project', id: projectId }))
          .catch(() => {});
        // ...and, separately, this server's last PROJECT. The `last-view` key
        // above is the mobile shell's "last selection of any type" and is
        // overwritten by the next job/channel/agent selection, so it cannot
        // answer "which project was I in" — see lastProjectMemory.
        rememberLastProject(sid, projectId);
        // Record the last-visited timestamp so the project picker can order
        // projects most-recently-opened first. Bump in-memory synchronously
        // (the picker re-sorts on the click), then persist via read-merge-write
        // against the freshest stored map.
        const visitedAt = Date.now();
        set({ projectVisits: { ...get().projectVisits, [projectId]: visitedAt } });
        void persistProjectVisit(set, get, sid, projectId, visitedAt);
      }
    }
  },

  highlightProject: (projectId) => {
    // Bump the tick even when clicking the same project so the sidebar effect re-fires
    // and re-scrolls. Clearing (null) just clears the id.
    set((state) => ({
      highlightedProjectId: projectId,
      highlightTick: projectId ? state.highlightTick + 1 : state.highlightTick,
    }));
  },

  reorder: async (projectIds) => {
    // Optimistic update: set sortOrder based on position in the new order
    const before = get().projects;
    set((state) => {
      const projects = new Map(state.projects);
      projectIds.forEach((id, index) => {
        const project = projects.get(id);
        if (project) {
          projects.set(id, { ...project, sortOrder: index });
        }
      });
      return { projects };
    });
    let persisted = false;
    try {
      persisted = await window.server.projects.reorder(projectIds);
    } catch (error) {
      console.error('[ProjectStore] Failed to reorder projects:', error);
    }
    // A rejected reorder (403 from the manage_project gate, a 5xx, an offline
    // transport returning false) must not leave the UI showing an order the
    // server never accepted — the list would silently snap back on the next
    // refresh. Restore the previous sort orders so the revert is visible right
    // where the drag happened. Only the ids we touched are rolled back, and
    // only onto rows that still exist: a project deleted or updated over the
    // socket while the request was in flight keeps its newer state.
    if (!persisted) {
      set((state) => {
        const projects = new Map(state.projects);
        for (const id of projectIds) {
          const current = projects.get(id);
          const previous = before.get(id);
          if (current && previous) projects.set(id, { ...current, sortOrder: previous.sortOrder });
        }
        return { projects };
      });
    }
  },

  clearAll: () => {
    unsubscribers.forEach(u => u());
    unsubscribers = [];
    listenersInitialized = false;
    set({ projects: new Map(), selectedProjectId: null, highlightedProjectId: null, highlightTick: 0, isLoading: false, projectVisits: {} });
  },

  setupListeners: () => {
    if (listenersInitialized) return () => {};
    listenersInitialized = true;
    unsubscribers.forEach(u => u());
    unsubscribers = [];

    unsubscribers.push(window.server.projects.onCreated((data: any) => {
      const project = data.project || data.tank || data;
      set((state) => {
        const projects = new Map(state.projects);
        projects.set(project.id, project);
        return { projects };
      });
    }));

    unsubscribers.push(window.server.projects.onUpdated((data: any) => {
      const project = data.project || data.tank || data;
      set((state) => {
        const projects = new Map(state.projects);
        projects.set(project.id, project);
        return { projects };
      });
    }));

    unsubscribers.push(window.server.projects.onDeleted((data: any) => {
      const projectId = data.tankId || data.id || data;
      set((state) => {
        const projects = new Map(state.projects);
        projects.delete(projectId);
        return { projects };
      });
    }));

    return () => {
      unsubscribers.forEach(u => u());
      unsubscribers = [];
      listenersInitialized = false;
    };
  },

  getProject: (projectId) => get().projects.get(projectId),
  getProjectList: () => Array.from(get().projects.values()).sort((a, b) => a.sortOrder - b.sortOrder),
}));

export const useProject = (projectId: string) =>
  useProjectStore((state) => state.projects.get(projectId));

export const useProjectList = () =>
  useProjectStore((state) => Array.from(state.projects.values()).sort((a, b) => a.sortOrder - b.sortOrder));

export const useSelectedProject = () =>
  useProjectStore((state) => state.selectedProjectId ? state.projects.get(state.selectedProjectId) : undefined);

export const useHighlightedProjectId = () =>
  useProjectStore((state) => state.highlightedProjectId);

export const useHighlightTick = () =>
  useProjectStore((state) => state.highlightTick);

