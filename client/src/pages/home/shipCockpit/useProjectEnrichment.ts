/**
 * useProjectEnrichment — the live workspace-side data for the SELECTED project
 * that the mirrored overview payload can't provide: open PRs (draft state +
 * base/head refs for merge), the session job per ticket (live transcript), the
 * tank record (deploy environments), and the workspace's own audits (a
 * fallback for tickets the cloud pr_audits mirror doesn't cover yet — the
 * mirrored payload stays primary, which is what makes audits show
 * cross-server and load instantly). Null project ⇒ idle, no workspace
 * traffic — the "All projects" guarantee lives here.
 *
 * The enrichment is strictly progressive enhancement over the BE overview:
 * each fetch settles into its OWN surface (status + error + data), so a
 * failure degrades only the feature that actually needs it — a GitHub 500 on
 * the pulls fetch must not disable sessions or deploys, and none of them may
 * block the mirrored view. Only a failed session mint (`getWorkspaceConn`)
 * means the server itself is unreachable; that is surfaced via `serverError`
 * (and every surface errors with the same message, since nothing was fetched).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { PrAudit, RepoPullRequest } from '@runhq/server-protocol';
import type { Conn } from '@/api/githubApi';
import type { ShipProject } from '@/lib/shipOverview';
import { getWorkspaceConn } from '@/lib/serverSessions';
import {
  fetchProjectAudits,
  fetchProjectJobs,
  fetchProjectPulls,
  fetchTank,
  type ShipJob,
  type ShipTankEnvironment,
} from '@/lib/workspaceShip';
import { projectKey } from './shipGrouping';

export type SurfaceStatus = 'idle' | 'loading' | 'ready' | 'error';

/** One independently-settling slice of workspace enrichment. */
export interface EnrichmentSurface<T> {
  status: SurfaceStatus;
  /** Set when status === 'error' — why this slice (only) is unavailable. */
  error: string | null;
  /** Empty until status === 'ready'. */
  data: T;
}

export interface ProjectEnrichment {
  /** Workspace session; null while minting (or when minting failed). */
  conn: Conn | null;
  /**
   * Set only when the server session could not be minted — the one case that
   * genuinely means "server unreachable". Individual fetch failures do NOT
   * set this.
   */
  serverError: string | null;
  /** Open PRs by number — draft state + base/head refs for merge. */
  pulls: EnrichmentSurface<Map<number, RepoPullRequest>>;
  /** Most recent job per canonical task id (for the live session transcript). */
  jobsByTodo: EnrichmentSurface<Map<string, ShipJob>>;
  /** Deploy environments from the tank's deployConfig. */
  environments: EnrichmentSurface<ShipTankEnvironment[]>;
  /**
   * Latest live audit per PR number, straight from the workspace's own store.
   * FALLBACK only: the mirrored payload audit is primary; this fills the gap
   * for servers whose cloud mirror hasn't been populated (pre-mirror server
   * builds, missed pushes) — see resolveTicketAudit in ticketAudit.ts.
   */
  audits: EnrichmentSurface<Map<number, PrAudit>>;
  retry: () => void;
}

type EnrichmentState = Omit<ProjectEnrichment, 'retry'>;

const surface = <T,>(status: SurfaceStatus, data: T, error: string | null = null): EnrichmentSurface<T> => ({
  status,
  error,
  data,
});

const allSurfaces = (status: SurfaceStatus, error: string | null = null): Pick<
  EnrichmentState,
  'pulls' | 'jobsByTodo' | 'environments' | 'audits'
> => ({
  pulls: surface(status, new Map(), error),
  jobsByTodo: surface(status, new Map(), error),
  environments: surface(status, [], error),
  audits: surface(status, new Map(), error),
});

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : 'Server unreachable');

const jobTime = (j: ShipJob): number => {
  if (typeof j.createdAt === 'number') return j.createdAt;
  if (typeof j.createdAt === 'string') return Date.parse(j.createdAt) || 0;
  return 0;
};

const toJobsByTodo = (jobs: ShipJob[]): Map<string, ShipJob> => {
  const byTodo = new Map<string, ShipJob>();
  for (const j of jobs) {
    if (!j.todoId) continue;
    const prev = byTodo.get(j.todoId);
    if (!prev || jobTime(j) > jobTime(prev)) byTodo.set(j.todoId, j);
  }
  return byTodo;
};

/** Latest audit per PR number (the store may hold several runs per PR). */
const toAuditsByPr = (audits: PrAudit[]): Map<number, PrAudit> => {
  const byPr = new Map<number, PrAudit>();
  for (const a of audits) {
    const prev = byPr.get(a.prNumber);
    if (!prev || a.updatedAt > prev.updatedAt) byPr.set(a.prNumber, a);
  }
  return byPr;
};

export function useProjectEnrichment(project: ShipProject | null): ProjectEnrichment {
  const key = project ? projectKey(project) : null;
  const serverId = project?.serverId ?? null;
  const projectId = project?.projectId ?? null;

  const [state, setState] = useState<EnrichmentState>({ conn: null, serverError: null, ...allSurfaces('idle') });
  const [attempt, setAttempt] = useState(0);
  // Guards a stale load from clobbering a newer selection's state.
  const generation = useRef(0);

  useEffect(() => {
    const gen = ++generation.current;
    if (!serverId || !projectId) {
      setState({ conn: null, serverError: null, ...allSurfaces('idle') });
      return;
    }
    setState({ conn: null, serverError: null, ...allSurfaces('loading') });

    const update = (patch: (s: EnrichmentState) => EnrichmentState) => {
      if (generation.current !== gen) return;
      setState(patch);
    };

    // Each fetch lands in its own surface: success and failure are per-slice,
    // so the slices that did load stay fully usable.
    const settle = <T,>(
      promise: Promise<T>,
      empty: T,
      apply: (s: EnrichmentState, result: EnrichmentSurface<T>) => EnrichmentState,
    ) =>
      promise.then(
        (data) => update((s) => apply(s, surface('ready', data))),
        (e: unknown) => update((s) => apply(s, surface('error', empty, errorMessage(e)))),
      );

    void (async () => {
      let conn: Conn;
      try {
        conn = await getWorkspaceConn(serverId);
      } catch (e) {
        const msg = errorMessage(e);
        update(() => ({ conn: null, serverError: msg, ...allSurfaces('error', msg) }));
        return;
      }
      update((s) => ({ ...s, conn }));

      void settle(
        fetchProjectPulls(conn, projectId).then((pulls) => new Map(pulls.map((p) => [p.number, p]))),
        new Map<number, RepoPullRequest>(),
        (s, pulls) => ({ ...s, pulls }),
      );
      void settle(fetchProjectJobs(conn, projectId).then(toJobsByTodo), new Map<string, ShipJob>(), (s, jobsByTodo) => ({
        ...s,
        jobsByTodo,
      }));
      void settle(
        fetchTank(conn, projectId).then((tank) => tank?.deployConfig?.environments ?? []),
        [] as ShipTankEnvironment[],
        (s, environments) => ({ ...s, environments }),
      );
      void settle(fetchProjectAudits(conn, projectId).then(toAuditsByPr), new Map<number, PrAudit>(), (s, audits) => ({
        ...s,
        audits,
      }));
    })();
    // `key` covers server+project identity; `attempt` re-runs on retry().
  }, [key, serverId, projectId, attempt]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  return useMemo(() => ({ ...state, retry }), [state, retry]);
}
