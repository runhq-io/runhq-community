import { create } from 'zustand';
import type { PrAudit } from '@runhq/server-protocol';
import { githubCall } from './githubApi';
import { serverBridge } from '../api/bridge';

/**
 * Project-scoped cache of pull-request AI audits.
 *
 * The workspace server stores audits one-per-(project, PR) and serves them as a
 * single project-wide list (`GET …/github/audits`). That shape is what this
 * store is built around, and it is the same argument that produced
 * [[branchStatusStore]] for the PR list: a per-PR hook re-downloaded the whole
 * project's audits once per PR looked at, so a job LIST — which wants a review
 * verdict on every row — would have issued one identical request per row.
 * Fetched once here, indexed by PR number, and shared by every consumer.
 *
 * Freshness model (stale-while-revalidate), matching the branch store:
 *  - Reads never block. A project we've seen is served from cache immediately;
 *    only a genuinely first-seen project reports "not loaded yet".
 *  - The server pushes `pr-audit:updated` for every audit transition
 *    (queued → running → completed/error, and the `fixing` round-trip), so the
 *    running → passed/issues transition arrives without polling.
 *  - `ensureAudits({ force: true })` is the explicit "now" lever, and backstops
 *    a push missed while the tab was backgrounded.
 *
 * Push-vs-fetch ordering is resolved by `updatedAt`, not by arrival order: a
 * push that lands while a fetch is in flight describes a LATER state than the
 * snapshot that fetch is carrying, and merging on `updatedAt` keeps it. This is
 * what stops a live 'running' audit from being flipped back to "no audit" by a
 * pre-audit snapshot that resolves a beat later.
 */

/** How long a project's audits are served without revalidating on `ensure`. */
const AUDITS_TTL_MS = 15_000;

interface AuditsEntry {
  /** PR number → that PR's latest audit. */
  byPr: Map<number, PrAudit>;
  /** null until the first successful read — "loaded" is derived from this. */
  fetchedAt: number | null;
  /** True while a fetch is in flight (whether or not we already have a value). */
  fetching: boolean;
}

interface PrAuditState {
  audits: Map<string, AuditsEntry>;

  /** Load a project's audits if missing/stale; dedupes concurrent callers. */
  ensureAudits: (projectId: string, opts?: { force?: boolean }) => Promise<void>;
  /** Apply the server's `pr-audit:updated` push. */
  applyAuditUpdated: (audit: PrAudit) => void;
  /** Subscribe to the server push. Idempotent; returns a teardown. */
  setupListeners: () => () => void;
  /** Drop everything (sign-out / workspace switch). */
  clearAll: () => void;
}

const EMPTY_ENTRY: AuditsEntry = { byPr: new Map(), fetchedAt: null, fetching: false };

/** projectId → the audit fetch currently in flight. */
const inFlight = new Map<string, Promise<void>>();

/**
 * Bumped by {@link PrAuditState.clearAll}. Every request stamps the generation
 * it was issued under and drops its result if the store has since been reset —
 * otherwise a read still in flight when the user switches workspace servers
 * would repopulate the fresh store with the OLD server's audits (project ids
 * are per-workspace, but nothing guarantees they don't collide).
 */
let generation = 0;

let listenersInitialized = false;
let unsubscribers: Array<() => void> = [];

/**
 * Later-wins merge of one audit into a project's map.
 *
 * `updatedAt` is the workspace server's own stamp for the audit ROW, so it
 * orders a push against a list snapshot without caring which arrived first.
 *
 * It does NOT order everything, though, and the exception is load-bearing:
 * `terminalSessionId` is not a column. The server keeps live audit terminals in
 * an in-memory map and decorates them onto a running audit at read time, and
 * `attachTerminalSession` re-emits the audit WITHOUT touching the row ("Nothing
 * is written to the database" — PrAuditService). So two records stamped the same
 * `updatedAt` describe the SAME stored row and can differ only in that
 * decoration — and a GET issued before the terminal attached carries none.
 * Letting it win on the tie strips the handle and takes the "watch the review in
 * a terminal" button off a badge that is still showing "Auditing…".
 *
 * Hence: newer row wins outright; on a tie the incoming record wins but may not
 * DOWNGRADE the live decoration. (Same shape as `branchStatusStore`'s "never
 * downgrade the conflict answer" rule — a read that didn't observe an
 * out-of-band value must not overwrite one that did.) A settled audit is safe
 * from this: `finish()` nulls the handle and bumps `updatedAt`, so it takes the
 * strictly-newer path and the dead session id is correctly dropped.
 */
function mergeAudit(byPr: Map<number, PrAudit>, audit: PrAudit): void {
  const known = byPr.get(audit.prNumber);
  if (!known) { byPr.set(audit.prNumber, audit); return; }
  if (known.updatedAt > audit.updatedAt) return;
  if (known.updatedAt < audit.updatedAt) { byPr.set(audit.prNumber, audit); return; }
  byPr.set(audit.prNumber, {
    ...audit,
    terminalSessionId: audit.terminalSessionId ?? known.terminalSessionId ?? null,
    terminalAgentId: audit.terminalAgentId ?? known.terminalAgentId ?? null,
  });
}

export const usePrAuditStore = create<PrAuditState>((set, get) => ({
  audits: new Map(),

  ensureAudits: async (projectId, opts) => {
    if (!projectId) return;
    const entry = get().audits.get(projectId);
    const fresh = entry?.fetchedAt != null && Date.now() - entry.fetchedAt < AUDITS_TTL_MS;
    if (fresh && !opts?.force) return;

    const existing = inFlight.get(projectId);
    if (existing) return existing; // dedupe: one audit fetch per project at a time

    set((s) => {
      const audits = new Map(s.audits);
      audits.set(projectId, { ...(audits.get(projectId) ?? EMPTY_ENTRY), fetching: true });
      return { audits };
    });

    const issuedAt = generation;
    // Holds this request's own promise so its `finally` can prove ownership of
    // the in-flight slot without referencing `run` before it is assigned.
    const slot: { promise?: Promise<void> } = {};
    const run = (async () => {
      try {
        const list = await githubCall<PrAudit[]>('GET', `/api/projects/${projectId}/github/audits`);
        if (issuedAt !== generation) return; // store was reset mid-flight
        set((s) => {
          const audits = new Map(s.audits);
          // UNION, not replace. Audits are upsert-only on the workspace server
          // (unique on project+PR, never deleted), so a PR missing from this
          // snapshot means the snapshot is older than what we hold — an audit
          // pushed WHILE this fetch was in flight — not that the audit is gone.
          // Dropping it would flip a genuinely-'running' review back to "no
          // audit" whenever a fetch and a push crossed. `updatedAt` settles
          // every PR present in both (see {@link mergeAudit}).
          const byPr = new Map(audits.get(projectId)?.byPr ?? []);
          for (const audit of list ?? []) mergeAudit(byPr, audit);
          audits.set(projectId, { byPr, fetchedAt: Date.now(), fetching: false });
          return { audits };
        });
      } catch {
        // Transient (or a workspace server too old to serve audits) — keep the
        // last-known map rather than blanking every verdict on screen. The next
        // ensure/refresh retries.
        if (issuedAt !== generation) return;
        set((s) => {
          const audits = new Map(s.audits);
          const prev = audits.get(projectId);
          // Settle a never-loaded project as "loaded, no audits" so consumers
          // stop reading null as "we haven't looked yet" forever. `fetchedAt`
          // is left just old enough that the next `ensure` retries at once.
          audits.set(projectId, {
            byPr: prev?.byPr ?? new Map(),
            fetchedAt: prev?.fetchedAt ?? Date.now() - AUDITS_TTL_MS,
            fetching: false,
          });
          return { audits };
        });
      } finally {
        // Deregister only OUR OWN registration: after a `clearAll()` a new fetch
        // for the same project id may already have taken the slot, and deleting
        // by key alone would drop it and let a duplicate request through.
        if (inFlight.get(projectId) === slot.promise) inFlight.delete(projectId);
      }
    })();
    slot.promise = run;
    inFlight.set(projectId, run);
    return run;
  },

  applyAuditUpdated: (audit) => {
    if (!audit?.projectId || typeof audit.prNumber !== 'number') return;
    set((s) => {
      // Guard on the project: this push is broadcast workspace-wide on the
      // 'jobs' channel. A project we don't track needs no entry — the first
      // `ensureAudits` for it fetches the current truth anyway, and creating one
      // here would fabricate a "loaded" map holding a single audit.
      const project = s.audits.get(audit.projectId);
      if (!project) return {};
      const byPr = new Map(project.byPr);
      mergeAudit(byPr, audit);
      const audits = new Map(s.audits);
      audits.set(audit.projectId, { ...project, byPr });
      return { audits };
    });
  },

  setupListeners: () => {
    if (listenersInitialized) return () => undefined;
    listenersInitialized = true;
    const github = serverBridge()?.github;
    const unsub = github?.onPrAuditUpdated?.(({ audit }: { audit: PrAudit }) =>
      get().applyAuditUpdated(audit),
    );
    if (unsub) unsubscribers.push(unsub);
    return () => {
      unsubscribers.forEach((u) => u());
      unsubscribers = [];
      listenersInitialized = false;
    };
  },

  clearAll: () => {
    // Invalidate every in-flight read: their results belong to the workspace we
    // just left and must never be written into the fresh store.
    generation += 1;
    inFlight.clear();
    set({ audits: new Map() });
  },
}));

/**
 * A project's audits indexed by PR number, plus whether the first read has
 * landed. `loaded: false` means "we haven't looked yet" — consumers must not
 * read a missing audit as an absent one before it flips, or a PR audited long
 * ago renders as un-reviewed for the width of the fetch.
 */
export interface ProjectPrAudits {
  byPr: Map<number, PrAudit>;
  loaded: boolean;
}

const EMPTY_BY_PR = new Map<number, PrAudit>();

/** Read a project's audit map without declaring interest in keeping it fresh. */
export const useProjectPrAudits = (projectId: string | null | undefined): ProjectPrAudits => {
  const entry = usePrAuditStore((s) => (projectId ? s.audits.get(projectId) : undefined));
  return { byPr: entry?.byPr ?? EMPTY_BY_PR, loaded: entry?.fetchedAt != null };
};
