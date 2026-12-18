/**
 * ShipCockpitPage — the Home hub's "PR reviews" section: a three-pane cockpit
 * showing, across every server, only the tickets that are actively being
 * worked on or ready to merge (finished with an open PR) — review them
 * (summary / audit / session), merge, deploy, without opening a server.
 *
 * Reads come from the cloud BE aggregate (`fetchShipOverview`, pure Postgres).
 * Everything workspace-flavored (PR enrichment, audits, session transcript,
 * merge, deploy) is layered on per SELECTED project only, via an on-demand
 * server session (`lib/serverSessions`) — "All projects" mode never touches a
 * workspace, so landing on the page can't stampede machine wakes.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, GitPullRequest, Loader2, RefreshCw, Rocket } from 'lucide-react';
import {
  fetchDeployQueuePage,
  fetchShipOverview,
  type ShipDeploy,
  type ShipDeployQueue,
  type ShipProject,
  type ShipQueuedTicket,
  type ShipTicket,
} from '@/lib/shipOverview';
import { formatRelativeTime } from '@/utils/relativeTime';
import { displayName, projectKey, queuedForDeployCount, stableSortProjects, totalReadyToMerge } from './shipGrouping';
import { ProjectsSidebar } from './ProjectsSidebar';
import { TicketRow } from './TicketRow';
import { TicketDetail } from './TicketDetail';
import { DeployControls } from './DeployControls';
import { useProjectEnrichment, type ProjectEnrichment } from './useProjectEnrichment';

/**
 * Silent background poll cadence. The overview is a pure-Postgres BE aggregate
 * (never wakes a workspace), so a modest poll keeps deploy state — the
 * "Deploying to …" strip and its flip to the terminal "Last deploy" line —
 * current when a deploy is started from a workspace tab or by a teammate.
 */
const OVERVIEW_POLL_MS = 30_000;

/**
 * What (if anything) went wrong loading the selected project's live
 * enrichment. The cockpit itself renders entirely from the mirrored BE
 * overview, so this is always an amber notice about degraded extras — never
 * a blocker: merge, audits and tickets keep working underneath it.
 */
function enrichmentNotice(e: ProjectEnrichment): string | null {
  if (e.serverError) {
    return `Server unreachable — sessions and deploys are unavailable; merge falls back to the last mirrored state. (${e.serverError})`;
  }
  const failed: string[] = [];
  if (e.pulls.status === 'error') failed.push(`live PR details (${e.pulls.error})`);
  if (e.jobsByTodo.status === 'error') failed.push(`sessions (${e.jobsByTodo.error})`);
  if (e.environments.status === 'error') failed.push(`deploy environments (${e.environments.error})`);
  if (e.audits.status === 'error') failed.push(`audit status (${e.audits.error})`);
  if (failed.length === 0) return null;
  return `Some live data couldn't be loaded: ${failed.join('; ')}. Tickets, audits and merge still work from the mirrored state.`;
}

/**
 * Deploy queue line: how many tickets each environment would pick up if
 * deployed right now — "3 queued for production · 1 for staging". Rendered
 * from the mirrored overview (per-env counts need the workspace's env config
 * mirror; a project without it falls back to the merged-only phrasing).
 * When the BE payload carries the queued tickets themselves, the line becomes
 * a disclosure that expands to list, per environment, exactly what a deploy
 * there would promote — title, PR link and current stage. The overview ships
 * only the newest page of each list; "Show more" fetches subsequent pages
 * from `GET /api/home/deploy-queue` on demand. Counts-only payloads (older
 * BE) keep the plain line. Hidden when nothing is queued.
 */
function DeployQueueStrip({
  queue,
  serverId,
  projectId,
}: {
  queue: ShipDeployQueue | undefined;
  serverId: string;
  projectId: string;
}) {
  const [open, setOpen] = useState(false);
  // Paged-in tickets per section (key = environmentId ?? 'merged'), plus the
  // fresher totals the page responses report. Kept across overview polls;
  // rendering dedupes by ticket id in case the base list shifted underneath.
  const [paged, setPaged] = useState<Record<string, ShipQueuedTicket[]>>({});
  const [pagedTotals, setPagedTotals] = useState<Record<string, number>>({});
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [errorKey, setErrorKey] = useState<string | null>(null);
  if (!queue) return null;

  const envless = queue.environments.length === 0;
  const pending = queue.environments.filter((e) => e.queued > 0);
  if (envless ? queue.mergedCount === 0 : pending.length === 0) return null;

  const summary = envless
    ? `${queue.mergedCount} merged ticket${queue.mergedCount === 1 ? '' : 's'} awaiting deploy`
    : pending.map((e, i) => `${e.queued} ${i === 0 ? 'queued ' : ''}for ${e.name ?? e.id}`).join(' · ');

  const sections = envless
    ? (queue.mergedTickets ?? []).length > 0
      ? [{ key: 'merged', environmentId: null as string | null, label: 'Awaiting deploy', total: queue.mergedCount, tickets: queue.mergedTickets! }]
      : []
    : pending
        .filter((e) => (e.tickets ?? []).length > 0)
        .map((e) => ({ key: e.id, environmentId: e.id as string | null, label: e.name ?? e.id, total: e.queued, tickets: e.tickets! }));
  const expandable = sections.length > 0;

  const loadMore = async (section: (typeof sections)[number], shownCount: number) => {
    setLoadingKey(section.key);
    setErrorKey(null);
    try {
      const page = await fetchDeployQueuePage(serverId, projectId, section.environmentId, shownCount);
      setPaged((prev) => ({ ...prev, [section.key]: [...(prev[section.key] ?? []), ...page.tickets] }));
      setPagedTotals((prev) => ({ ...prev, [section.key]: page.total }));
    } catch {
      setErrorKey(section.key);
    } finally {
      setLoadingKey(null);
    }
  };

  const envNameById = new Map(queue.environments.map((e) => [e.id, e.name ?? e.id]));
  /** "on staging" for tickets already promoted to an earlier environment;
   *  merged tickets carry no suffix (that's the queue's default state). */
  const stageLabel = (status: string): string | null => {
    if (!status.startsWith('deployed:')) return null;
    const envId = status.slice('deployed:'.length);
    return `on ${envNameById.get(envId) ?? envId}`;
  };

  const line = (
    <>
      <Rocket className="w-3.5 h-3.5 shrink-0" />
      <span>{summary}</span>
    </>
  );

  if (!expandable) {
    return <div className="flex items-center gap-1.5 text-xs text-sky-300">{line}</div>;
  }

  return (
    <div>
      <button
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex items-center gap-1.5 text-xs text-sky-300 hover:text-sky-200"
      >
        {line}
        <ChevronDown className={`w-3.5 h-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        // Bounded, recessed panel: real queues run into the hundreds, so the
        // list scrolls inside a fixed height instead of stretching the card.
        // The BE additionally caps each list; `total` (the full count) drives
        // the "…and N more" notice so truncation is never silent.
        <div
          data-testid="deploy-queue-details"
          className="mt-1.5 max-h-56 overflow-y-auto rounded-md border border-slate-700 bg-slate-900 divide-y divide-slate-700/60"
        >
          {sections.map((s) => {
            const seen = new Set(s.tickets.map((t) => t.id));
            const appended = (paged[s.key] ?? []).filter((t) => !seen.has(t.id));
            const shown = [...s.tickets, ...appended];
            const total = pagedTotals[s.key] ?? s.total;
            const remaining = Math.max(0, total - shown.length);
            return (
            <div key={s.key}>
              <div className="sticky top-0 z-10 bg-slate-900 px-2.5 pt-2 pb-1 flex items-baseline justify-between gap-2">
                <span className="text-xs font-medium text-slate-400 truncate">{s.label}</span>
                <span className="shrink-0 text-xs tabular-nums text-slate-500">{total} queued</span>
              </div>
              <ul className="px-2.5 pb-2 space-y-0.5">
                {shown.map((t) => (
                  <li key={t.id} className="flex items-baseline gap-1.5 text-xs leading-5 min-w-0">
                    <span className="text-slate-300 truncate">{t.title}</span>
                    {t.prUrl && t.prNumber != null && (
                      <a
                        href={t.prUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="shrink-0 text-sky-300 hover:text-sky-300 hover:underline"
                      >
                        #{t.prNumber}
                      </a>
                    )}
                    {stageLabel(t.status) && (
                      <span className="shrink-0 text-xs text-slate-500">{stageLabel(t.status)}</span>
                    )}
                  </li>
                ))}
                {remaining > 0 && (
                  <li className="flex items-baseline gap-1.5 text-xs">
                    <button
                      onClick={() => void loadMore(s, shown.length)}
                      disabled={loadingKey === s.key}
                      className="text-sky-300 hover:text-sky-300 hover:underline disabled:opacity-60 disabled:hover:no-underline"
                    >
                      {loadingKey === s.key ? 'Loading…' : `Show ${remaining} more`}
                    </button>
                    {errorKey === s.key && <span className="text-red-300">{"Couldn't load more — try again"}</span>}
                  </li>
                )}
              </ul>
            </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** One-line terminal deploy status: last deploy, or none. An in-flight deploy
 *  is rendered by {@link DeployingBanner} instead — full-width and loud. */
function DeployStrip({ last }: { last: ShipDeploy | null }) {
  if (last) {
    const when = last.finishedAt ?? last.startedAt;
    return (
      <div className="text-xs text-slate-400">
        Last deploy — {last.environmentName ?? 'environment'} ·{' '}
        <span className={last.outcome === 'success' ? 'text-emerald-300' : 'text-red-300'}>{last.outcome}</span>
        {when ? ` · ${formatRelativeTime(Date.parse(when))}` : ''}
      </div>
    );
  }
  return <div className="text-xs text-slate-500">No deploys yet</div>;
}

/**
 * The prominent in-flight strip: a full-width banner across the project card
 * while a deploy runs — spinner, environment, when and by whom — replacing the
 * old easy-to-miss one-liner in the header's small print.
 */
function DeployingBanner({ deploy }: { deploy: ShipDeploy }) {
  const started = deploy.startedAt ? formatRelativeTime(Date.parse(deploy.startedAt)) : null;
  return (
    <div
      data-testid="deploying-banner"
      className="px-4 py-2.5 border-b border-sky-500/30 bg-sky-500/10 flex items-center gap-2.5"
    >
      <Loader2 className="w-4 h-4 animate-spin text-sky-300 shrink-0" />
      <span className="text-sm font-medium text-sky-200">
        Deploying to {deploy.environmentName ?? 'environment'}…
      </span>
      <span className="text-xs text-sky-300/80 truncate">
        {started ? `started ${started}` : ''}
        {deploy.triggeredByName ? `${started ? ' · ' : ''}by ${deploy.triggeredByName}` : ''}
      </span>
    </div>
  );
}

/**
 * Locally-recorded deploy trigger, bridging the gap between "the workspace
 * accepted the deploy" and the BE overview mirroring it (the start-of-run
 * mirror push races the immediate refetch, and the next poll is 30s out).
 * Cleared by evidence from the overview — a real running record, or the
 * project's lastDeploy changing (the run finished before the mirror ever
 * showed it running) — with a TTL backstop for workspaces that never mirror.
 */
interface OptimisticDeploy {
  environmentId: string | null;
  environmentName: string | null;
  startedAt: string;
  /** lastDeploy.id at trigger time — a different id later means the run finished. */
  lastDeployIdAtTrigger: string | null;
  expiresAt: number;
}

const OPTIMISTIC_DEPLOY_TTL_MS = 10 * 60_000;

export function ShipCockpitPage() {
  const [projects, setProjects] = useState<ShipProject[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null);
  // In-flight overview fetches (manual refresh, poll, post-deploy refetches).
  // A counter, not a boolean: refetches overlap (e.g. deploy-triggered load
  // during a poll) and the spinner must outlive all of them.
  const [inflightLoads, setInflightLoads] = useState(0);
  /** '' = everyone; otherwise a ShipTicket.createdByName to filter rows by. */
  const [creatorFilter, setCreatorFilter] = useState('');
  // Deploys we triggered from this page, keyed by projectKey — shown as running
  // until the overview mirrors the real state (see OptimisticDeploy).
  const [optimisticDeploys, setOptimisticDeploys] = useState<Record<string, OptimisticDeploy>>({});

  // Refreshes never blank out live data; only the very first load renders the
  // full-page loading state, via the initial `loading` value. While any
  // refetch is in flight the header's refresh icon spins instead.
  const load = useCallback(async () => {
    setInflightLoads((n) => n + 1);
    try {
      const overview = await fetchShipOverview();
      setProjects(overview.projects);
      setError(null);
      // Stale selection (project merged away / server removed) falls back to All.
      setSelectedKey((key) => (key && !overview.projects.some((p) => projectKey(p) === key) ? null : key));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load overview');
    } finally {
      setLoading(false);
      setInflightLoads((n) => n - 1);
    }
  }, []);

  useEffect(() => {
    void load();
    const poll = setInterval(() => void load(), OVERVIEW_POLL_MS);
    return () => clearInterval(poll);
  }, [load]);

  // Drop optimistic deploy records the moment the overview supersedes them:
  // the real running record arrived, the run already finished (lastDeploy id
  // changed), the project vanished, or the TTL backstop lapsed.
  useEffect(() => {
    if (!projects) return;
    setOptimisticDeploys((current) => {
      const next: Record<string, OptimisticDeploy> = {};
      let changed = false;
      for (const [key, opt] of Object.entries(current)) {
        const p = projects.find((pp) => projectKey(pp) === key);
        const superseded =
          !p ||
          p.runningDeploy != null ||
          (p.lastDeploy?.id ?? null) !== opt.lastDeployIdAtTrigger ||
          Date.now() > opt.expiresAt;
        if (superseded) changed = true;
        else next[key] = opt;
      }
      return changed ? next : current;
    });
  }, [projects]);

  // Record the accepted deploy so the card shows "Deploying to …" immediately,
  // then refetch — once now, once shortly after so the start-of-run mirror
  // (which races the first refetch) is picked up without waiting a full poll.
  const followUpTimersRef = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => {
    const timers = followUpTimersRef.current;
    return () => timers.forEach(clearTimeout);
  }, []);
  const onDeployTriggered = useCallback(
    (p: ShipProject, env: { environmentId: string; environmentName: string | null }) => {
      setOptimisticDeploys((current) => ({
        ...current,
        [projectKey(p)]: {
          environmentId: env.environmentId,
          environmentName: env.environmentName,
          startedAt: new Date().toISOString(),
          lastDeployIdAtTrigger: p.lastDeploy?.id ?? null,
          expiresAt: Date.now() + OPTIMISTIC_DEPLOY_TTL_MS,
        },
      }));
      void load();
      const timer = setTimeout(() => {
        followUpTimersRef.current.delete(timer);
        void load();
      }, 5_000);
      followUpTimersRef.current.add(timer);
    },
    [load],
  );

  /** The deploy to show as in flight for a card: mirrored truth, else ours. */
  const effectiveRunningDeploy = useCallback(
    (p: ShipProject): ShipDeploy | null => {
      if (p.runningDeploy) return p.runningDeploy;
      const opt = optimisticDeploys[projectKey(p)];
      if (!opt) return null;
      return {
        id: `optimistic-${projectKey(p)}`,
        environmentId: opt.environmentId,
        environmentName: opt.environmentName,
        outcome: 'running',
        startedAt: opt.startedAt,
        finishedAt: null,
        triggeredByName: null,
      };
    },
    [optimisticDeploys],
  );

  // Projects rank by ready count once (first data), then hold their positions
  // for the rest of the session — deleting/merging a ticket changes counts,
  // and re-ranking on those would reshuffle the list under the user. The ref
  // remembers every key ever ordered (a project that transiently drops out of
  // a refetch resumes its slot instead of re-ranking as new). Updating it
  // inside the memo is idempotent: re-running with the same input yields the
  // same order, so a StrictMode double-render is safe.
  const seenOrderRef = useRef<string[]>([]);
  const sorted = useMemo(() => {
    const next = stableSortProjects(projects ?? [], seenOrderRef.current);
    const known = new Set(seenOrderRef.current);
    const newcomers = next.map(projectKey).filter((k) => !known.has(k));
    if (newcomers.length > 0) seenOrderRef.current = [...seenOrderRef.current, ...newcomers];
    return next;
  }, [projects]);
  const total = useMemo(() => totalReadyToMerge(sorted), [sorted]);
  const selected = useMemo(
    () => (selectedKey ? sorted.find((p) => projectKey(p) === selectedKey) ?? null : null),
    [sorted, selectedKey],
  );
  const selectedTicket = useMemo(
    () => selected?.tickets.find((t) => t.id === selectedTicketId) ?? null,
    [selected, selectedTicketId],
  );

  // Distinct reporters across every ticket (including in-progress ones hidden
  // in All-projects mode — filtering to such a person shows the empty-state
  // note rather than pretending they don't exist). The active selection is
  // kept in the list even when a refetch drops their last ticket, so the
  // select never lands on an unlisted value.
  const creators = useMemo(() => {
    const names = new Set<string>();
    for (const p of sorted) for (const t of p.tickets) if (t.createdByName) names.add(t.createdByName);
    if (creatorFilter) names.add(creatorFilter);
    return [...names].sort((a, b) => a.localeCompare(b));
  }, [sorted, creatorFilter]);

  // Workspace enrichment (session + PRs + audits + jobs + deploy config) for
  // the selected project only.
  const enrichment = useProjectEnrichment(selected);

  const selectProject = (key: string | null) => {
    setSelectedKey(key);
    setSelectedTicketId(null);
  };
  const openTicket = (p: ShipProject, t: ShipTicket) => {
    setSelectedKey(projectKey(p));
    setSelectedTicketId(t.id);
  };

  if (loading && projects === null) {
    return (
      <div className="mx-auto w-full max-w-3xl px-8 py-7 flex items-center gap-2 text-sm text-slate-400">
        <Loader2 className="w-4 h-4 animate-spin" /> Loading tickets…
      </div>
    );
  }
  if (error && projects === null) {
    return <div className="mx-auto w-full max-w-3xl px-8 py-7 text-sm text-red-300">{error}</div>;
  }

  const refreshing = inflightLoads > 0;
  const refreshButton = (
    <button
      onClick={() => void load()}
      aria-label="Refresh"
      title="Refresh"
      aria-busy={refreshing}
      disabled={refreshing}
      className="p-2 rounded-lg border border-slate-700 text-slate-400 hover:text-slate-100 hover:bg-slate-700/60 transition-colors disabled:hover:bg-transparent disabled:hover:text-slate-400"
    >
      <RefreshCw className={`w-4 h-4${refreshing ? ' animate-spin' : ''}`} />
    </button>
  );

  if (sorted.length === 0) {
    return (
      <div className="h-full overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-8 py-7">
          <div className="flex items-center justify-between gap-3">
            <h1 className="text-[22px] font-semibold tracking-tight text-slate-100">PR reviews</h1>
            {refreshButton}
          </div>
          <div className="mt-6 rounded-xl border border-slate-700/70 bg-slate-800/50 px-6 py-12 text-center">
            <GitPullRequest className="mx-auto mb-3 w-5 h-5 text-slate-500" aria-hidden="true" />
            <p className="text-sm text-slate-300">Nothing in progress or ready to merge.</p>
          </div>
        </div>
      </div>
    );
  }

  // Selected project shows its full working set (in-progress + ready). "All
  // projects" is the cross-project ship queue: only ready-to-merge tickets,
  // plus projects with merged work still queued for deployment (their card
  // shows the queue line even with no ticket rows) — though while a creator
  // filter is active, queued-only cards hide too: the user is looking for
  // that person's tickets, not deploy state.
  const readyOnly = !selected;
  const visibleTicketsFor = (p: ShipProject) =>
    p.tickets.filter(
      (t) =>
        (!readyOnly || t.status !== 'in_progress') &&
        (creatorFilter === '' || t.createdByName === creatorFilter),
    );
  const middleProjects = (selected ? [selected] : sorted).filter(
    (p) =>
      !readyOnly ||
      visibleTicketsFor(p).length > 0 ||
      (creatorFilter === '' && queuedForDeployCount(p) > 0),
  );

  return (
    <div className="h-full min-h-0 flex flex-col bg-slate-900 overflow-hidden">
      <div className="px-5 py-3 border-b border-slate-700/70 flex items-center justify-between gap-3 shrink-0">
        <h1 className="text-[15px] font-semibold text-slate-100">PR reviews</h1>
        <div className="flex items-center gap-2 min-w-0">
          {error && (
            <span className="text-xs text-amber-300 truncate" title={error}>
              Refresh failed — showing last known state
            </span>
          )}
          {creators.length > 0 && (
            <select
              aria-label="Filter by creator"
              title="Filter tickets by who created them"
              value={creatorFilter}
              onChange={(e) => setCreatorFilter(e.target.value)}
              className="max-w-[11rem] h-8 px-2 rounded-lg bg-slate-900 border border-slate-600 text-xs text-slate-100 focus:outline-none focus:border-blue-300"
            >
              <option value="">Everyone</option>
              {creators.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          )}
          {refreshButton}
        </div>
      </div>

      {/* Narrow viewports: sidebar becomes a chip strip. */}
      <div className="md:hidden shrink-0">
        <ProjectsSidebar projects={sorted} total={total} selectedKey={selectedKey} onSelect={selectProject} variant="chips" />
      </div>

      <div className="flex-1 min-h-0 flex relative overflow-hidden">
        {/* overflow-hidden + min-h-0 keep this column a scroll container so a
            tall sidebar/list never drags the whole cockpit past the viewport. */}
        <div className="hidden md:flex h-full min-h-0 overflow-hidden">
          <ProjectsSidebar projects={sorted} total={total} selectedKey={selectedKey} onSelect={selectProject} variant="sidebar" />
        </div>

        {/* Middle: project column(s) */}
        <div className="flex-1 min-w-0 overflow-y-auto p-4 space-y-6">
          {middleProjects.length === 0 && creatorFilter !== '' && (
            <div className="text-sm text-slate-400 flex items-center gap-2">
              <GitPullRequest className="w-4 h-4" /> No tickets created by {creatorFilter}
              {readyOnly ? ' are ready to merge' : ''}.
            </div>
          )}
          {middleProjects.map((p) => {
            const running = effectiveRunningDeploy(p);
            return (
            <section key={projectKey(p)} className="rounded-xl border border-slate-700/70 bg-slate-800/50 overflow-hidden">
              <header className="px-5 py-3.5 border-b border-slate-700/70 flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <button
                    onClick={() => selectProject(projectKey(p))}
                    className="text-[15px] font-semibold text-slate-100 truncate hover:underline"
                  >
                    {displayName(p)}
                  </button>
                  <div className="text-xs text-slate-400 truncate">
                    {p.repo ? `${p.repo.owner}/${p.repo.name}` : p.projectId} · {p.serverName}
                  </div>
                  <div className="mt-1.5 space-y-1">
                    <DeployStrip last={p.lastDeploy} />
                    <DeployQueueStrip queue={p.deployQueue} serverId={p.serverId} projectId={p.projectId} />
                  </div>
                </div>
                <DeployControls
                  project={p}
                  enrichment={selected ? enrichment : null}
                  runningDeploy={running}
                  onDeployed={(env) => onDeployTriggered(p, env)}
                />
              </header>

              {running && <DeployingBanner deploy={running} />}

              {selected && enrichmentNotice(enrichment) && (
                <div className="px-4 py-2 text-xs text-amber-300 bg-amber-500/10 border-b border-slate-700 flex items-center justify-between gap-2">
                  <span>{enrichmentNotice(enrichment)}</span>
                  <button onClick={enrichment.retry} className="shrink-0 underline hover:text-amber-200">
                    Retry
                  </button>
                </div>
              )}

              {visibleTicketsFor(p).length === 0 ? (
                <div className="px-4 py-4 text-sm text-slate-400 flex items-center gap-2">
                  {creatorFilter !== '' ? (
                    <>
                      <GitPullRequest className="w-4 h-4" /> No tickets created by {creatorFilter}.
                    </>
                  ) : (
                    <>
                      <Rocket className="w-4 h-4" /> All clear — nothing waiting to merge.
                    </>
                  )}
                </div>
              ) : (
                <ul className="divide-y divide-slate-700/60">
                  {visibleTicketsFor(p).map((t) => (
                    <li key={t.id}>
                      <TicketRow
                        ticket={t}
                        active={selected != null && selectedTicketId === t.id}
                        serverId={p.serverId}
                        projectId={p.projectId}
                        enrichment={selected ? enrichment : null}
                        onOpen={() => openTicket(p, t)}
                        onMerged={() => void load()}
                        onRejected={() => void load()}
                      />
                    </li>
                  ))}
                </ul>
              )}
            </section>
            );
          })}
        </div>

        {/* Detail pane: static column on wide screens, slide-over below xl. */}
        {selected && selectedTicket && (
          <div className="absolute inset-y-0 right-0 z-20 w-full max-w-md shadow-2xl xl:shadow-none xl:static xl:w-[26rem] xl:max-w-none shrink-0 bg-slate-900 border-l border-slate-700 overflow-y-auto">
            <TicketDetail
              key={selectedTicket.id}
              project={selected}
              ticket={selectedTicket}
              enrichment={enrichment}
              onClose={() => setSelectedTicketId(null)}
              onMerged={() => void load()}
            />
          </div>
        )}
      </div>
    </div>
  );
}
