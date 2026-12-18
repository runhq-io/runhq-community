import { create } from 'zustand';
import { foldBaseSyncArrival, baseSyncFailureKey, baseSyncHeldBranches, isAutoSyncableBaseFailure, isBaseSyncFailure, type BaseBranchSyncedPayload, type BaseBranchSyncResult } from '@runhq/server-protocol';
import { useProjectStore } from '../stores/projectStore';
import { requestJson } from './repoApi';
import { serverBridge } from '../api/bridge';

/**
 * Whether each project's LOCAL base branch is behind GitHub — the checkout the
 * preview serves from and every new ticket branch is cut from — and why.
 *
 * The ONE source of truth for it in this browser. Everything that learns of a
 * refused fast-forward feeds it: the merge button's own response, the
 * workspace's `base-branch:synced` broadcast (a push to main, a PR merged on
 * github.com, a teammate's merge, the boot-time catch-up), and the on-demand
 * read on connect. Every surface that shows it reads from here — so the
 * header chip cannot vanish on a tab switch, and two arrivals of the same
 * failure cannot stack two modals.
 *
 * Two things are kept apart:
 *   - the STANDING failure (`alerts`): true until the workspace says the base
 *     is current again. Drives the persistent chip.
 *   - whether the modal is RAISED for it (`raised`): only when a failure
 *     arrives LIVE — the moment it happens is news; a page load is not. The
 *     chip re-raises it on click; "Got it" lowers it and the chip remains.
 *
 * A failure that stems from a job — the merged branch's (`branch`) — is that
 * job's: the modal for it is shown where that job is on screen, not over
 * whatever the user happens to be looking at when the news lands. Switching to
 * the job shows it. Which job that is may only become known on a LATER report
 * of the same failure (the push webhook regularly beats the merge's own
 * response), so arrivals are folded with the shared rule
 * ({@link foldBaseSyncArrival}) rather than first-wins. The modal's "Sync in a
 * job" sends the work order to that same job, wherever the modal is shown (see
 * `BaseBranchSyncAlert`).
 */

export interface BaseBranchSyncAlert extends BaseBranchSyncedPayload {
  receivedAt: number;
}

/**
 * Where a raised modal is shown.
 *   - `owner`: at the job the failure stems from — the one on `branch`. A
 *     failure no job stems from (a push, the boot catch-up) has no home and
 *     shows wherever the user is. How a LIVE arrival is raised.
 *   - `viewer`: right here, whatever is on screen — the user summoned it (the
 *     chip was clicked). Its action still goes to the job the failure stems
 *     from, never to the job it happens to be shown over.
 */
export type ModalPlacement = 'owner' | 'viewer';

interface BaseBranchSyncState {
  /** projectId → the standing failure. Absent ⇒ the base is current (or nothing is known). */
  alerts: Record<string, BaseBranchSyncAlert>;
  /** projectId → the modal is open for `alerts[projectId]`, and where. */
  raised: Record<string, ModalPlacement>;
  /**
   * projectId → a base sync waiting for the deploy running in the checkout
   * (`deferred_for_deploy`). Not a failure: nothing to raise, just said on the
   * chip. Ends with the next outcome — applied (`cleared`) or refused (`new`).
   */
  deferred: Record<string, BaseBranchSyncedPayload>;
  /**
   * Fold in an outcome. `live` marks one that just happened (a broadcast, the
   * merge button's response) — a NEW failure raises the modal. A read of the
   * stored outcome (`hydrate`) is not live: it updates the standing failure
   * without popping anything.
   */
  apply: (payload: BaseBranchSyncedPayload, opts?: { live?: boolean }) => void;
  /**
   * The workspace re-measured THIS failure (`sync`, as it was when the question
   * was asked) and found the base current. End it, unless a different failure
   * has replaced it since: a late answer about an old failure must not clear a
   * newer one.
   */
  resolveIfStanding: (projectId: string, sync: BaseBranchSyncResult) => void;
  /** Open the modal for the standing failure (the chip was clicked). */
  raise: (projectId: string) => void;
  /** Close the modal. The failure still stands, and the chip still shows it. */
  dismiss: (projectId: string) => void;
  /**
   * Ask the workspace for the project's latest reconcile outcome. The
   * broadcast only reaches a browser that is connected at that instant, and
   * the two syncs most worth hearing about have none: the boot-time catch-up
   * (it runs before any browser has reconnected to a freshly started
   * workspace) and anything that lands while the WebSocket is between
   * reconnects. Called when a project is opened and after every reconnect.
   * The workspace re-checks the checkout before answering, so a failure that
   * was fixed by hand comes back as current. Best-effort: an older workspace
   * without the route, or a network blip, leaves the current state alone.
   */
  hydrate: (projectId: string) => Promise<void>;
  setupListeners: () => () => void;
  clearAll: () => void;
}

/** The project's standing failure, or null when its base is current (as far as we know). */
export function standingAlertFor(state: Pick<BaseBranchSyncState, 'alerts'>, projectId: string): BaseBranchSyncAlert | null {
  return state.alerts[projectId] ?? null;
}

/**
 * Which standing failure a surface speaks for.
 *   - `'project'`: a surface about the project as a whole (the Git tab) — any
 *     standing failure, whatever moved the base.
 *   - `{ branch }`: a surface about ONE job or pull request (its header, its
 *     Merge button) — only a failure holding back that branch's merge: the
 *     one its merge left, or one its merge ran into while it stood (see
 *     `baseSyncHeldBranches`). A push straight to the base, the boot catch-up
 *     or another job's merge is not this job's outcome, and drawn beside its
 *     Merge button it reads as one ("I didn't even merge"). A branch-less job
 *     has no merge of its own.
 */
export type BaseSyncScope = 'project' | { branch: string | null | undefined };

/**
 * A base sync waiting for the deploy running in the checkout, scoped like
 * {@link standingAlertIn}: the project, or the job whose merge it carries.
 */
export function deferredSyncIn(
  state: Pick<BaseBranchSyncState, 'deferred'>,
  projectId: string,
  scope: BaseSyncScope,
): BaseBranchSyncedPayload | null {
  const deferred = state.deferred[projectId] ?? null;
  if (!deferred || scope === 'project') return deferred;
  return scope.branch && baseSyncHeldBranches(deferred).includes(scope.branch) ? deferred : null;
}

/** The standing failure `scope` speaks for, or null. */
export function standingAlertIn(
  state: Pick<BaseBranchSyncState, 'alerts'>,
  projectId: string,
  scope: BaseSyncScope,
): BaseBranchSyncAlert | null {
  const alert = standingAlertFor(state, projectId);
  if (!alert || scope === 'project') return alert;
  return scope.branch && baseSyncHeldBranches(alert).includes(scope.branch) ? alert : null;
}

/**
 * The failure the modal should be showing right now, or null.
 *
 * `viewedBranch` is the branch of the job on screen in this project (null when
 * none is). A raised failure that stems from a job is pending only while that
 * job is the one on screen — unless the user summoned it here.
 */
export function pendingAlertFor(
  state: Pick<BaseBranchSyncState, 'alerts' | 'raised'>,
  projectId: string,
  viewedBranch: string | null = null,
): BaseBranchSyncAlert | null {
  const alert = state.alerts[projectId];
  const placement = state.raised[projectId];
  if (!alert || !placement) return null;
  if (placement === 'viewer' || !alert.branch) return alert;
  return alert.branch === viewedBranch ? alert : null;
}

let listenersInitialized = false;
let unsubscribe: (() => void) | null = null;

/**
 * Per-project generation counter, bumped by anything that makes an in-flight
 * `hydrate` response stale: a live outcome — newer by definition than whatever
 * the request will answer from — a newer `hydrate` for the same project
 * (latest request wins), or `clearAll`. `hydrate` snapshots it before its
 * request and applies the response only if it is unchanged. Kept outside
 * zustand state — it is bookkeeping, not something to render.
 */
const generation = new Map<string, number>();
const bump = (projectId: string): number => {
  const next = (generation.get(projectId) ?? 0) + 1;
  generation.set(projectId, next);
  return next;
};

export const useBaseBranchSyncStore = create<BaseBranchSyncState>((set, get) => ({
  alerts: {},
  raised: {},
  deferred: {},

  apply: (payload, opts) => {
    const { projectId } = payload;
    const live = opts?.live ?? true;
    if (live) bump(projectId);
    const standing = get().alerts[projectId] ?? null;
    const fold = foldBaseSyncArrival(standing, payload);
    if (fold.change !== 'deferred' && fold.change !== 'same' && projectId in get().deferred) {
      set((s) => {
        const deferred = { ...s.deferred };
        delete deferred[projectId];
        return { deferred };
      });
    }
    switch (fold.change) {
      case 'deferred': {
        // Every merge waiting on the deploy, so each of their jobs says so.
        const prior = get().deferred[projectId];
        const held = baseSyncHeldBranches({
          branch: prior?.branch ?? fold.payload.branch,
          mergedBranches: [...(prior ? baseSyncHeldBranches(prior) : []), ...baseSyncHeldBranches(fold.payload)],
        });
        const [first, ...rest] = held;
        set((s) => ({
          deferred: { ...s.deferred, [projectId]: { ...fold.payload, branch: first ?? null, ...(rest.length ? { mergedBranches: rest } : {}) } },
        }));
        return;
      }
      case 'cleared':
        // The checkout is current (or there is nothing to sync). Whatever stood
        // for this project is over — chip and modal both.
        if (!(projectId in get().alerts) && !(projectId in get().raised)) return;
        set((s) => {
          const alerts = { ...s.alerts };
          const raised = { ...s.raised };
          delete alerts[projectId];
          delete raised[projectId];
          return { alerts, raised };
        });
        return;
      case 'same':
        // The same failure again (the merge response and the broadcast of one
        // merge; every push against a permanently dirty checkout): the user has
        // this one already — keep what they are looking at, headline and all.
        return;
      case 'attributed':
      case 'joined':
        // `attributed`: now known to stem from a job — the record names it, and
        // a modal raised for it moves to that job (one summoned by the user
        // stays where it is). `joined`: another job's merge ran into it — that
        // job's header shows it too. Neither is news: the failure is the one
        // already standing, so nothing new is raised.
        set((s) => ({ alerts: { ...s.alerts, [projectId]: { ...fold.payload, receivedAt: standing!.receivedAt } } }));
        return;
      case 'new': {
        // A project with auto-sync on has already handed this one to the merged
        // job's coder (the workspace acts on the same rule) — asking the user to
        // "Sync in a job" would offer to send it twice. The chip still stands
        // until the base is current, and re-raises the modal on click.
        const autoSynced = !!useProjectStore.getState().projects.get(projectId)?.github?.autoSyncBaseEnabled
          && isAutoSyncableBaseFailure(fold.payload);
        set((s) => ({
          alerts: { ...s.alerts, [projectId]: { ...fold.payload, receivedAt: Date.now() } },
          // News raises the modal — at the job it stems from; a stored outcome
          // read on connect only updates the chip.
          raised: live && !autoSynced ? { ...s.raised, [projectId]: 'owner' } : s.raised,
        }));
        return;
      }
    }
  },

  resolveIfStanding: (projectId, sync) => {
    const standing = get().alerts[projectId];
    if (!standing || !isBaseSyncFailure(sync) || baseSyncFailureKey(standing.sync) !== baseSyncFailureKey(sync)) return;
    get().apply({ ...standing, sync: { baseBranch: standing.sync.baseBranch, outcome: 'already_current' } });
  },

  raise: (projectId) => {
    if (!get().alerts[projectId]) return;
    set((s) => ({ raised: { ...s.raised, [projectId]: 'viewer' } }));
  },

  dismiss: (projectId) => {
    if (!get().raised[projectId]) return;
    set((s) => {
      const raised = { ...s.raised };
      delete raised[projectId];
      return { raised };
    });
  },

  hydrate: async (projectId) => {
    const mine = bump(projectId);
    let latest: BaseBranchSyncedPayload | null;
    try {
      latest = await requestJson<BaseBranchSyncedPayload>(`/api/projects/${encodeURIComponent(projectId)}/base-branch-sync`);
    } catch {
      return;
    }
    // Something newer happened while this was in flight — a live outcome, a
    // later hydrate, a reset — so this answer is already stale.
    if (generation.get(projectId) !== mine) return;
    // Guard against a response for a project that was unlinked/renamed midway.
    if (latest && latest.projectId === projectId) get().apply(latest, { live: false });
  },

  setupListeners: () => {
    if (listenersInitialized) return () => undefined;
    listenersInitialized = true;
    const github = serverBridge()?.github as { onBaseBranchSynced?: (cb: (p: BaseBranchSyncedPayload) => void) => () => void } | undefined;
    unsubscribe = github?.onBaseBranchSynced?.((p: BaseBranchSyncedPayload) => get().apply(p, { live: true })) ?? null;
    return () => {
      unsubscribe?.();
      unsubscribe = null;
      listenersInitialized = false;
    };
  },

  clearAll: () => {
    // Invalidate rather than forget: an in-flight hydrate must see a CHANGED
    // generation, not a fresh zero that happens to equal its snapshot.
    for (const projectId of generation.keys()) bump(projectId);
    set({ alerts: {}, raised: {}, deferred: {} });
  },
}));
