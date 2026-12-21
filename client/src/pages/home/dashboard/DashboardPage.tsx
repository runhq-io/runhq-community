/**
 * DashboardPage — the Account Dashboard, the Home hub's landing: every server
 * you can reach, as a card, with how it is performing. (The Server Dashboard —
 * one server's projects, the same way — is `DashboardView`.)
 *
 * This is the successor of the old "Your servers" roster and keeps its job —
 * switch to, create, rename, delete and leave servers — so there is exactly
 * ONE "all servers as cards" surface. What it adds is the performance layer:
 * a KPI row across the account and, per card, active jobs, work in review,
 * traffic (with a 30-day sparkline), revenue and AI spend.
 *
 * It is customizable, and the customization decides the WHOLE page:
 * "Customize" pins chosen PROJECTS, from any server, as cards of their own
 * above the servers, and picks WHICH servers are shown at all — every one the
 * user can reach (the default) or exactly the ones they ticked, in their
 * order, down to none. Both are one per-user BE preference
 * (`/api/home/dashboard/pins`), so they follow the user across devices; the
 * figures for every reachable server ride in on the same aggregate either way,
 * because the totals are account-wide and showing a server again must not need
 * another round trip.
 *
 * Two data sources, deliberately:
 *  - The roster itself comes from the cloud server store (`useCloudServerList`),
 *    which is already hydrated when the hub opens and updates the instant a
 *    server is renamed or deleted here. Cards render from it immediately.
 *  - The performance figures come from `GET /api/home/dashboard`, a
 *    pure-Postgres BE aggregate that never wakes a machine. They overlay the
 *    cards by server id, with placeholders until they arrive — so a slow
 *    aggregate can never hold the roster hostage.
 *
 * Server-agnostic: nothing here needs a workspace connection.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties } from 'react';
import { useOnScreenPoll } from '@/hooks/useOnScreenPoll';
import { Link, useNavigate } from 'react-router';
import {
  EyeOff,
  LogOut,
  MoreVertical,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useServerStore, useCloudServerList, useAuthStore, useNotificationsStore } from '@runhq/ui';
import { CreateServerModal } from '@/components/CreateServerModal';
import { DeleteServerModal } from '@/components/DeleteServerModal';
import { ByodDeleteNotice } from '@/components/byod/ByodDeleteNotice';
import { ComputerDeleteNotice } from '@/components/computers/ComputerDeleteNotice';
import { isByodServer } from '@runhq/ui/lib/serverKinds';
import { ServerIcon } from '@/components/ServerIcon';
import { LeaveServerConfirmModal } from '@/components/sidebar/SidebarModals';
import { leaveServer } from '@/lib/serversApi';
import { getRecentServerIds, pushRecentServer } from '@/lib/recentServers';
import { isDevMode, checkLocalServer } from '@/utils/localDev';
import {
  DEFAULT_SERVER_VISIBILITY,
  fetchHomeDashboard,
  saveDashboardLayout,
  type DashboardLayoutInput,
  type DashboardProject,
  type DashboardServer,
  type DashboardServerVisibility,
  type HomeDashboard,
} from '@/api/homeDashboardApi';
import { useDragReorder, type DragReorderApi } from '@/hooks/useDragReorder';
import { CustomizeDashboardModal } from './CustomizeDashboardModal';
import { PinnedProjectCard } from './PinnedProjectCard';
import { pinKey, reorderServers, sameVisibility, toggleServerChoice, visibleServers } from './dashboardLayout';
import { Traffic } from './Traffic';
import { formatCompact, formatRevenue, formatSpendCents, formatWindow } from './format';
import { Figure, figureFrame } from '@/components/dashboard/Figure';
import { rowShares, tileStyle, useMeasuredRow } from '@/components/dashboard/TileRow';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '@/components/users/crmControls';
import { isUserFacingServer } from '@runhq/ui/lib/serverKinds';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';
import { COUNT_PILL_TONE } from '@/components/shell/shellStyles';

interface CardServer {
  id: string;
  name: string;
  iconUrl?: string | null;
  status?: string;
  role?: string;
}

function isOnline(status?: string | null): boolean {
  return status === 'started' || status === 'online';
}

/** A server is "owned" when the viewer is its owner (or role is unknown). */
function isOwned(s: CardServer): boolean {
  return !s.role || s.role === 'owner';
}

const GRID = 'grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4';

/** A tile that adds to the grid — Create server, Local Development — the size of a card's header. */
const ADD_TILE =
  'self-start flex items-center gap-3 rounded-xl border border-dashed border-slate-600 p-5 text-left transition-colors hover:border-slate-500 hover:bg-slate-800/50';

/** A square icon button the height of the header's buttons. */
const ICON_BUTTON =
  'inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-600 bg-slate-800/60 text-slate-300 transition-colors hover:border-slate-500 hover:bg-slate-700/60 hover:text-slate-100';

/** A card's ⋯ menu and its items. */
const MENU = 'absolute right-0 z-50 mt-1 w-48 overflow-hidden rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl shadow-black/40';
const MENU_ITEM = 'flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-slate-200 hover:bg-slate-700/60';

/**
 * The second server group when there is only one — a stable empty array, so
 * the drag hook standing in for the group that isn't rendered sees the same
 * list every render rather than a fresh one.
 */
const NO_SERVERS: CardServer[] = [];

/**
 * Silent background refresh cadence for the performance layer. The aggregate
 * is pure Postgres on the BE, so a modest poll keeps active-job counts moving
 * while the page is open without stampeding anything.
 */
const REFRESH_MS = 60_000;

/** One figure of the account-wide row: a stat tile, the CRM Overview's. */
function StatTile({ label, value, hint, title, style }: {
  label: string;
  value: string;
  /** Under the value: the caveat that changes how it reads ("not added together"). */
  hint?: string;
  /** What the figure counts, for the hover. */
  title?: string;
  style?: CSSProperties;
}) {
  return (
    <div title={title} style={style} className={figureFrame('page', false)}>
      <Figure label={label} value={value} density="page" hint={hint} />
    </div>
  );
}

/** The performance half of a card; `metrics` is undefined until the aggregate has answered. */
function CardPerformance({
  metrics,
  days,
  loading,
  unavailable,
}: {
  metrics: DashboardServer | undefined;
  days: string[];
  loading: boolean;
  /** The aggregate failed and has never answered: no figures, and no placeholders promising them. */
  unavailable: boolean;
}) {
  if (!metrics && unavailable) return null;
  if (!metrics) {
    // Placeholders keep the card's height stable while the aggregate loads;
    // once it has answered, a server it did not list simply has no figures.
    return (
      <div className="mt-4 grid grid-cols-4 gap-3" aria-busy={loading}>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="space-y-1.5">
            <div className={`h-3 w-12 rounded bg-slate-700/60 ${loading ? 'animate-pulse' : ''}`} />
            <div className={`h-5 w-8 rounded bg-slate-700/60 ${loading ? 'animate-pulse' : ''}`} />
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className="mt-4 space-y-4">
      <div className="grid grid-cols-4 gap-3">
        {/* "Working" is the live job status the workspace mirrors — an agent is
            on the ticket NOW — not the board's "in progress" column, which a
            ticket sits in long after its session went idle. Together with
            "To merge" the card answers two questions at a glance: is this
            server slacking (0 working), and is finished work piling up
            unmerged. */}
        <div title="Jobs an agent is working on right now">
          <Figure label="Working" value={formatCompact(metrics.activeJobs)} density="card" />
        </div>
        <div title="Tickets done or reviewed — finished, not merged yet">
          <Figure label="To merge" value={formatCompact(metrics.inReview)} density="card" />
        </div>
        <Figure label="Projects" value={formatCompact(metrics.projects)} density="card" />
        <Figure label="Members" value={formatCompact(metrics.memberCount)} density="card" />
      </div>
      <div className="grid grid-cols-[1fr_auto] items-end gap-6 border-t border-slate-700/60 pt-4">
        <Traffic tracking={metrics.tracking} visits={metrics.visits} visitsByDay={metrics.visitsByDay} days={days} />
        <div className="space-y-2 text-right">
          <div>
            <div className="text-xs text-slate-400">Revenue</div>
            <div className="text-sm font-semibold tabular-nums text-slate-100">{formatRevenue(metrics.revenue)}</div>
          </div>
          <div>
            <div className="text-xs text-slate-400">AI spend</div>
            <div className="text-sm font-semibold tabular-nums text-slate-100" title={metrics.aiSpendCents === null ? 'Billed to this server’s owner' : undefined}>
              {formatSpendCents(metrics.aiSpendCents)}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * The account's figures, across every server it can reach: balanced rows of
 * stat tiles that fill the width, the project dashboards' own (`TileRow`).
 */
function AccountTotals({ totals }: { totals: HomeDashboard['totals'] }) {
  const row = useMeasuredRow(16);
  const tiles: Array<ComponentProps<typeof StatTile>> = [
    { label: 'Servers online', value: `${totals.online} / ${totals.servers}` },
    { label: 'Working', value: formatCompact(totals.activeJobs), title: 'Agents on a job right now' },
    { label: 'To merge', value: formatCompact(totals.inReview), title: 'Done, not merged yet' },
    { label: 'Visits', value: formatCompact(totals.visits), title: 'Across the projects that track traffic' },
    {
      label: 'Revenue',
      value: formatRevenue(totals.revenue),
      hint: totals.revenue.length > 1 ? 'per currency, not added together' : undefined,
    },
    { label: 'AI spend', value: formatSpendCents(totals.aiSpendCents), hint: 'servers you own' },
  ];
  const shares = rowShares(tiles.map(() => 1), row.width, 200, 16);
  return (
    <section ref={row.ref} aria-label="Account totals" className="mb-8" style={row.style}>
      {tiles.map((tile, i) => <StatTile key={tile.label} {...tile} style={tileStyle(1, shares[i]!, 16)} />)}
    </section>
  );
}

export function DashboardPage() {
  const navigate = useNavigate();
  const serverList = useCloudServerList();
  const renameCloudServer = useServerStore((s) => s.renameCloudServer);
  const deleteCloudServer = useServerStore((s) => s.deleteCloudServer);
  const fetchCloudServers = useServerStore((s) => s.fetchCloudServers);
  const currentServerId = useServerStore((s) => s.currentServerId);
  const user = useAuthStore((s) => s.user);
  const token = useAuthStore((s) => s.token);

  const [search, setSearch] = useState('');
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [renameId, setRenameId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [leaveId, setLeaveId] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [showCustomize, setShowCustomize] = useState(false);
  const [localDevAvailable, setLocalDevAvailable] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // The performance layer.
  const [dashboard, setDashboard] = useState<HomeDashboard | null>(null);
  const [dashboardLoading, setDashboardLoading] = useState(true);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  /**
   * Generation of the latest load. Only the newest load may land, and a local
   * edit (unpinning) bumps it too — so a poll already in flight when the user
   * unpinned cannot put the card back with the answer it fetched before.
   */
  const loadGeneration = useRef(0);
  /**
   * The layout as the user has it RIGHT NOW, including edits not yet
   * acknowledged by the BE. Two edits in quick succession must each build on
   * the previous one, which the rendered state may not have caught up with.
   */
  const pinsRef = useRef<DashboardProject[]>([]);
  const visibilityRef = useRef<DashboardServerVisibility>(DEFAULT_SERVER_VISIBILITY);
  /** The tail of the layout-save chain — see `saveLayout`. */
  const pinSave = useRef<Promise<unknown>>(Promise.resolve());

  // Unread notifications per server — the same projection the rail badges show.
  const unseen = useNotificationsStore((st) => st.unreadByServer);

  useEffect(() => {
    if (isDevMode()) checkLocalServer().then(setLocalDevAvailable).catch(() => {});
  }, []);

  const loadDashboard = useCallback(async (silent = false) => {
    const generation = ++loadGeneration.current;
    if (!silent) setDashboardLoading(true);
    try {
      const next = await fetchHomeDashboard();
      if (generation !== loadGeneration.current) return;
      setDashboard(next);
      setDashboardError(null);
    } catch (err) {
      if (generation !== loadGeneration.current) return;
      setDashboardError(err instanceof Error ? err.message : 'Could not load server performance.');
    } finally {
      if (generation === loadGeneration.current) setDashboardLoading(false);
    }
  }, []);

  // The first load shows its spinner; the rest refresh in place, and only
  // while this copy of the app is on screen (it re-reads the moment it is).
  const loadedOnce = useRef(false);
  const pollDashboard = useCallback(async () => {
    const silent = loadedOnce.current;
    loadedOnce.current = true;
    await loadDashboard(silent);
  }, [loadDashboard]);
  useOnScreenPoll(pollDashboard, REFRESH_MS);

  useEffect(() => {
    pinsRef.current = dashboard?.projects ?? [];
    visibilityRef.current = dashboard?.serverVisibility ?? DEFAULT_SERVER_VISIBILITY;
  }, [dashboard]);

  useEffect(() => {
    if (!menuOpenId) return;
    const onDoc = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpenId(null);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [menuOpenId]);

  /**
   * Every server the user can reach, in the order the page puts them before
   * anything else touches it: most recently used first, then by name.
   *
   * This is also the baseline an ARRANGEMENT is expressed against — dragging
   * one card stores this list with that drag applied — so it has to be the
   * order the user was looking at, not the store's arrival order.
   */
  const rosterServers: CardServer[] = useMemo(() => {
    const recent = getRecentServerIds();
    const rank = (id: string) => {
      const i = recent.indexOf(id);
      return i === -1 ? Number.POSITIVE_INFINITY : i;
    };
    return serverList
      .filter((s) => isUserFacingServer(s))
      .sort((a, b) => {
        const ra = rank(a.id);
        const rb = rank(b.id);
        if (ra !== rb) return ra - rb;
        return a.name.localeCompare(b.name);
      });
  }, [serverList]);

  const reachableServerIds = useMemo(() => rosterServers.map((s) => s.id), [rosterServers]);

  /** The roster narrowed by the search box. The user's choice applies after it. */
  const servers: CardServer[] = useMemo(() => {
    const query = search.trim().toLowerCase();
    return query ? rosterServers.filter((s) => s.name.toLowerCase().includes(query)) : rosterServers;
  }, [rosterServers, search]);

  const metricsById = useMemo(
    () => new Map((dashboard?.servers ?? []).map((s) => [s.id, s])),
    [dashboard],
  );

  /** Record a server as the most recently used one (cold-open + MRU ordering). */
  const remember = (id: string) => {
    pushRecentServer(id);
    try { localStorage.setItem('last_server_id', id); } catch { /* ignore */ }
  };

  /** Programmatic open (e.g. right after creating a server). Cards use <Link>. */
  const open = (id: string) => {
    remember(id);
    navigate(`/server/${id}`);
  };

  const doRename = async () => {
    if (!renameId || !renameValue.trim()) return;
    await renameCloudServer(renameId, renameValue.trim());
    setRenameId(null);
    setRenameValue('');
  };

  const doDelete = async (confirmedServerName: string) => {
    if (!deleteId) return;
    setDeleteError(null);
    const server = serverList.find((s) => s.id === deleteId);
    if (!server) {
      setDeleteError('Failed to find server for delete confirmation');
      return;
    }
    try {
      await deleteCloudServer(deleteId, confirmedServerName);
      setDeleteId(null);
      void loadDashboard(true);
    } catch (e) {
      setDeleteError(e instanceof Error ? e.message : 'Failed to delete server');
    }
  };

  /**
   * Send a layout, one save at a time. Each save replaces the WHOLE list it
   * carries, so two in flight at once could be committed in the other order
   * and bring a just-removed card back; chaining them keeps the last edit the
   * last word. Only the save that is still the tail of the chain refreshes, so
   * a burst of edits costs one reload.
   */
  const saveLayout = useCallback((layout: DashboardLayoutInput): Promise<unknown> => {
    const run = pinSave.current
      .catch(() => {})
      .then(() => saveDashboardLayout(layout))
      .then(
        () => { if (pinSave.current === run) void loadDashboard(true); },
        (e: unknown) => {
          setError(e instanceof Error ? e.message : 'Failed to save your dashboard');
          // The BE is the truth about what is pinned; show what it has.
          if (pinSave.current === run) void loadDashboard(true);
        },
      );
    pinSave.current = run;
    return run;
  }, [loadDashboard]);

  /**
   * Unpin one project straight from its card: the card goes at once, and the
   * saved list is the pins as they stand minus this one. A failed save puts
   * the truth back by reloading.
   *
   * The visibility is deliberately NOT sent: this edit is about the pins, and
   * leaving it out is how the BE is told to keep the server choice as it is.
   */
  const unpin = (project: DashboardProject) => {
    const remaining = pinsRef.current.filter((p) => pinKey(p) !== pinKey(project));
    pinsRef.current = remaining;
    // A poll already in flight answers with the pin still there; ignore it.
    loadGeneration.current += 1;
    setError(null);
    setDashboard((current) => (current ? { ...current, projects: remaining } : current));
    void saveLayout({ projects: remaining.map(({ serverId, projectId }) => ({ serverId, projectId })) });
  };

  /**
   * Take one server off the dashboard straight from its card — the direct
   * answer to "why am I being shown every server I have". While the mode is
   * still 'all' this is the moment the roster becomes a choice, so it is every
   * OTHER reachable server that gets chosen (see `toggleServerChoice`), never
   * just this one dropped into an empty list.
   */
  const hideServer = (serverId: string) => {
    const next = toggleServerChoice(visibilityRef.current, serverId, reachableServerIds);
    visibilityRef.current = next;
    // A poll already in flight answers with the old choice; ignore it.
    loadGeneration.current += 1;
    setError(null);
    setMenuOpenId(null);
    setDashboard((current) => (current ? { ...current, serverVisibility: next } : current));
    void saveLayout({
      projects: pinsRef.current.map(({ serverId: s, projectId }) => ({ serverId: s, projectId })),
      servers: next,
    });
  };

  const doLeave = async (id: string) => {
    setLeaveId(null);
    if (!user?.id || !token) return;
    try {
      await leaveServer(id, user.id, token);
      await fetchCloudServers();
      void loadDashboard(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to leave server');
    }
  };

  const visibility = dashboard?.serverVisibility ?? DEFAULT_SERVER_VISIBILITY;
  /**
   * The servers this page actually renders: the ones the user chose, in THEIR
   * order. While the choice is "all" that is every server — the ones they
   * dragged leading, the rest in roster order (see `visibleServers`).
   */
  const shownServers = visibleServers(servers, visibility);
  const hiddenCount = servers.length - shownServers.length;
  const owned = shownServers.filter(isOwned);
  const shared = shownServers.filter((s) => !isOwned(s));
  // Only split into labelled sections when there's actually a mix; otherwise a
  // lone header is just noise. A chosen list is never split: the user put it in
  // an order, and owned/shared would tear it in half.
  const showSections = visibility.mode === 'all' && owned.length > 0 && shared.length > 0;

  /**
   * Arrange the pinned cards, straight from the grid. The order the drag
   * hands back IS the new pin order, so the save carries the pins ALONE — it
   * must not restate a server choice it never touched, exactly as unpinning
   * from a card does not.
   */
  const commitPinOrder = useCallback((orderedIds: string[]) => {
    const byKey = new Map(pinsRef.current.map((pin) => [pinKey(pin), pin]));
    const named = new Set(orderedIds);
    const reordered = [
      ...orderedIds.flatMap((key) => {
        const pin = byKey.get(key);
        return pin ? [pin] : [];
      }),
      // A pin that arrived mid-drag (a poll landed, or another tab pinned
      // one) is in no order this drag knows about. Keep it: the save replaces
      // the WHOLE list, so leaving it out would unpin it by omission.
      ...pinsRef.current.filter((pin) => !named.has(pinKey(pin))),
    ];
    pinsRef.current = reordered;
    // A poll already in flight answers with the old order; ignore it.
    loadGeneration.current += 1;
    setError(null);
    setDashboard((current) => (current ? { ...current, projects: reordered } : current));
    void saveLayout({ projects: reordered.map(({ serverId, projectId }) => ({ serverId, projectId })) });
  }, [saveLayout]);

  /**
   * Arrange the server cards. `orderedIds` is only the part of the roster the
   * drag could see — one section, narrowed further by the search box — which
   * is why `reorderServers` deals it back into the slots it held, and why it
   * leaves the mode alone: this is an order, not a choice of what to show.
   */
  const commitServerOrder = useCallback((orderedIds: string[]) => {
    const next = reorderServers(visibilityRef.current, orderedIds, reachableServerIds);
    if (sameVisibility(next, visibilityRef.current)) return;
    visibilityRef.current = next;
    // A poll already in flight answers with the old order; ignore it.
    loadGeneration.current += 1;
    setError(null);
    setDashboard((current) => (current ? { ...current, serverVisibility: next } : current));
    void saveLayout({
      projects: pinsRef.current.map(({ serverId, projectId }) => ({ serverId, projectId })),
      servers: next,
    });
  }, [reachableServerIds, saveLayout]);

  /** The pins as an identified list — a project id is only unique within its server. */
  const pinItems = useMemo(
    () => (dashboard?.projects ?? []).map((project) => ({ id: pinKey(project), project })),
    [dashboard],
  );
  const pinDrag = useDragReorder(pinItems, commitPinOrder);
  /**
   * `useDragReorder` is per list, and the server grid is one list or two: the
   * roster splits into "servers you own" and "shared with you" only while
   * every server is shown. So each rendered group gets its own drag, and both
   * commit through `commitServerOrder`, which puts the part back into the
   * whole. The second is inert while there is only one group.
   */
  const mainDrag = useDragReorder(showSections ? owned : shownServers, commitServerOrder);
  const sharedDrag = useDragReorder(showSections ? shared : NO_SERVERS, commitServerOrder);

  /**
   * One server card. `drag` is the reorder wiring of the group it is rendered
   * in: the whole card is the drag handle (the anchor inside starts the drag
   * and it bubbles out to here), and Alt+↑/↓ from anywhere in the card is the
   * same move for keyboard and touch, as every other sortable list in the app
   * spells it.
   */
  const renderCard = (s: CardServer, drag: DragReorderApi<CardServer>) => {
    const isActive = s.id === currentServerId;
    const count = unseen.get(s.id) ?? 0;
    const canRename = s.role === 'owner' || s.role === 'admin';
    // Community runs one server, on this computer: RunHQ does not delete it
    // (its DeleteServerModal is a stand-in that draws nothing).
    const canDelete = s.role === 'owner' && !IS_COMMUNITY;
    const canLeave = !!s.role && s.role !== 'owner';
    const metrics = metricsById.get(s.id);
    // The live store knows machine state first; the aggregate's status is the
    // fallback for a server the store has no status for.
    const online = isOnline(s.status ?? metrics?.status);
    const role = s.role || 'member';
    return (
      <div
        key={s.id}
        data-testid={`server-card-${s.id}`}
        draggable
        onDragStart={(e) => drag.onDragStart(e, s.id)}
        onDragEnter={(e) => drag.onDragEnter(e, s.id)}
        onDragOver={(e) => e.preventDefault()}
        onDrop={drag.onDrop}
        onDragEnd={drag.onDragEnd}
        onKeyDown={(e) => {
          if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
          e.preventDefault();
          drag.move(s.id, e.key === 'ArrowUp' ? -1 : 1);
        }}
        className={`relative rounded-xl border bg-slate-800/50 p-5 transition-colors cursor-grab active:cursor-grabbing ${
          isActive ? 'border-blue-300/60' : 'border-slate-700/70 hover:border-slate-600'
        } ${drag.draggedId === s.id ? 'opacity-30' : ''}`}
      >
        {/* Real anchor so ctrl/cmd/middle-click opens the server in a new tab;
            plain clicks stay SPA navigation via react-router. */}
        <Link to={`/server/${s.id}`} onClick={() => remember(s.id)} className="w-full flex items-center gap-3 text-left pr-8">
          <div className="relative shrink-0">
            <ServerIcon name={s.name} iconUrl={s.iconUrl} size="lg" />
            <span
              title={online ? 'Online' : 'Offline'}
              className={`absolute -top-1 -right-1 w-3 h-3 rounded-full border-2 border-slate-800 ${
                online ? 'bg-emerald-300' : 'bg-slate-500'
              }`}
            />
          </div>
          <div className="min-w-0 flex-1">
            <div className="truncate text-[15px] font-semibold text-slate-100">{s.name}</div>
            <div className="truncate text-xs text-slate-400">
              <span className="capitalize">{role}</span>
              {metrics?.region && <span> · {metrics.region}</span>}
            </div>
          </div>
          {count > 0 && (
            <span className={`flex h-5 min-w-[20px] items-center justify-center rounded-full ${COUNT_PILL_TONE} px-1.5 text-xs font-semibold tabular-nums`} title={`${count} unread`}>
              {count > 99 ? '99+' : count}
            </span>
          )}
        </Link>

        <CardPerformance
          metrics={metrics}
          days={dashboard?.days ?? []}
          loading={dashboardLoading}
          unavailable={dashboardError !== null && dashboard === null}
        />

        {/* Always rendered: even a plain member may take a server off their
            own dashboard, which is the one action here that is nobody else's
            business. */}
        <div className="absolute top-3 right-3">
          <button
            aria-label={`Actions for ${s.name}`}
            onClick={() => setMenuOpenId(menuOpenId === s.id ? null : s.id)}
            className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 hover:bg-slate-700/60 hover:text-slate-100"
          >
            <MoreVertical className="h-4 w-4" />
          </button>
          {menuOpenId === s.id && (
            <div
              ref={menuRef}
              className={MENU}
            >
              {canRename && (
                <button
                  onClick={() => { setMenuOpenId(null); setRenameId(s.id); setRenameValue(s.name); }}
                  className={MENU_ITEM}
                >
                  <Pencil className="h-3.5 w-3.5" /> Rename
                </button>
              )}
              {canDelete && (
                <button
                  onClick={() => { setMenuOpenId(null); setDeleteError(null); setDeleteId(s.id); }}
                  className={`${MENU_ITEM} text-rose-300`}
                >
                  <Trash2 className="h-3.5 w-3.5" /> Delete
                </button>
              )}
              <button
                onClick={() => hideServer(s.id)}
                className={`${MENU_ITEM} whitespace-nowrap`}
              >
                <EyeOff className="h-3.5 w-3.5 shrink-0" /> Hide from dashboard
              </button>
              {canLeave && (
                <button
                  onClick={() => { setMenuOpenId(null); setLeaveId(s.id); }}
                  className={`${MENU_ITEM} text-rose-300`}
                >
                  <LogOut className="h-3.5 w-3.5" /> Leave
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    );
  };

  const extras = (
    <>
      {localDevAvailable && (
        <Link
          to="/server/local"
          onClick={() => remember('local')}
          className={ADD_TILE}
        >
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-700/60 text-emerald-300">
            <Terminal className="h-5 w-5" />
          </span>
          <span className="text-sm font-medium text-slate-200">Local Development</span>
        </Link>
      )}
      <button onClick={() => setShowCreate(true)} className={ADD_TILE}>
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-slate-700/60 text-slate-300">
          <Plus className="h-5 w-5" />
        </span>
        <span className="text-sm font-medium text-slate-200">Create server</span>
      </button>
    </>
  );

  const pendingDeleteServer = deleteId ? serverList.find((s) => s.id === deleteId) : null;

  const sectionHeader = (label: string, n: number) => (
    <div className="mb-3 flex items-baseline gap-2">
      <h2 className="text-[15px] font-semibold text-slate-100">{label}</h2>
      <span className="text-sm tabular-nums text-slate-400">{n}</span>
    </div>
  );

  const totals = dashboard?.totals;

  const renderProjectCard = ({ id, project }: { id: string; project: DashboardProject }) => {
    // The live store knows the server's name, icon and machine state first;
    // the aggregate's server row is the fallback.
    const live = serverList.find((s) => s.id === project.serverId);
    const metrics = metricsById.get(project.serverId);
    return (
      <PinnedProjectCard
        key={id}
        project={project}
        server={{ name: live?.name ?? metrics?.name ?? 'Server', iconUrl: live?.iconUrl ?? metrics?.iconUrl }}
        online={isOnline(live?.status ?? metrics?.status)}
        days={dashboard?.days ?? []}
        onOpen={() => remember(project.serverId)}
        onUnpin={() => unpin(project)}
        drag={{
          onDragStart: (e) => pinDrag.onDragStart(e, id),
          onDragEnter: (e) => pinDrag.onDragEnter(e, id),
          onDrop: pinDrag.onDrop,
          onDragEnd: pinDrag.onDragEnd,
          onMove: (delta) => pinDrag.move(id, delta),
          dragged: pinDrag.draggedId === id,
        }}
      />
    );
  };

  /**
   * What the page says about a roster the user has narrowed — otherwise a
   * missing server reads as a bug, and the way back is not obvious.
   */
  const hiddenNote = hiddenCount > 0 && (
    <p className="mt-3 text-sm text-slate-400">
      {hiddenCount} {hiddenCount === 1 ? 'server is' : 'servers are'} hidden from your dashboard.{' '}
      {/* Not "Customize": the header button already owns that name, and two
          controls with one accessible name is two ways to say nothing. */}
      <button type="button" onClick={() => setShowCustomize(true)} className="text-blue-300 hover:text-blue-200">
        Change what's shown
      </button>
    </p>
  );

  const serverGrid = showSections ? (
    <>
      <section>
        {sectionHeader('Servers you own', owned.length)}
        <div className={GRID}>
          {mainDrag.items.map((s) => renderCard(s, mainDrag))}
          {extras}
        </div>
      </section>
      <section>
        {sectionHeader('Shared with you', shared.length)}
        <div className={GRID}>{sharedDrag.items.map((s) => renderCard(s, sharedDrag))}</div>
        {hiddenNote}
      </section>
    </>
  ) : (
    <section>
      {/* Beside pinned projects the servers need a name; alone, a header is noise. */}
      {(pinItems.length > 0 || visibility.mode === 'chosen') &&
        shownServers.length > 0 &&
        sectionHeader('Servers', shownServers.length)}
      <div className={GRID}>
        {mainDrag.items.map((s) => renderCard(s, mainDrag))}
        {extras}
      </div>
      {hiddenNote}
    </section>
  );

  return (
    <div className="mx-auto max-w-6xl px-5 py-6 text-roomy sm:px-8 sm:py-8">
      <header className="mb-6 flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
        <div className="min-w-0">
          <h1 className="text-[22px] font-semibold tracking-tight text-slate-100">Account Dashboard</h1>
          <p className="mt-1 text-sm text-slate-400">
            {dashboard
              ? `${visibility.mode === 'all' ? 'Every server you can reach' : 'The projects and servers you chose'} · ${formatWindow(dashboard.from, dashboard.to)}`
              : 'Every server you can reach'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative w-56 max-w-[60vw]">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-500" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search servers"
              aria-label="Search servers"
              className="h-8 w-full rounded-lg border border-slate-600 bg-slate-900 pl-8 pr-3 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none"
            />
          </div>
          <button
            type="button"
            onClick={() => setShowCustomize(true)}
            aria-label="Customize"
            title="Choose the projects and servers shown"
            className={SECONDARY_BUTTON}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden />
            <span className="hidden sm:inline">Customize</span>
          </button>
          <button
            type="button"
            onClick={() => void loadDashboard()}
            aria-label="Refresh"
            title="Refresh"
            className={ICON_BUTTON}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${dashboardLoading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </header>

      {error && <p role="alert" className="mb-4 text-sm text-rose-300">{error}</p>}
      {dashboardError && (
        <p role="alert" className="mb-4 rounded-lg border border-amber-300/25 bg-amber-300/10 px-4 py-2.5 text-sm text-amber-200">
          Performance figures are unavailable — {dashboardError}. Your servers are still listed below.
        </p>
      )}

      {totals && <AccountTotals totals={totals} />}

      <div className="space-y-8">
        {pinItems.length > 0 && (
          <section aria-label="Pinned projects">
            {sectionHeader('Pinned projects', pinItems.length)}
            <div className={GRID}>{pinDrag.items.map(renderProjectCard)}</div>
          </section>
        )}
        {/* A dashboard narrowed down to nothing is a state the user CAN choose;
            say so, and offer both ways out, rather than showing a bare page. */}
        {pinItems.length === 0 && shownServers.length === 0 && visibility.mode === 'chosen' && !search.trim() && (
          <div className="rounded-xl border border-dashed border-slate-700 px-6 py-10 text-center">
            <p className="text-sm text-slate-300">Nothing is on your dashboard yet.</p>
            <button type="button" onClick={() => setShowCustomize(true)} className={`${PRIMARY_BUTTON} mt-4`}>
              Pick projects and servers
            </button>
          </div>
        )}
        {serverGrid}
      </div>

      {shownServers.length === 0 && search.trim() && (
        <p className="mt-6 text-sm text-slate-400">No servers match “{search}”.</p>
      )}

      {showCustomize && (
        <CustomizeDashboardModal
          // An unpin's save may still be on the wire; reading the pin list
          // before it lands would show the project as still pinned, and saving
          // that back would re-pin it.
          waitForPendingSaves={() => pinSave.current}
          onClose={() => setShowCustomize(false)}
          onSaved={() => {
            setShowCustomize(false);
            void loadDashboard();
          }}
        />
      )}

      <CreateServerModal
        isOpen={showCreate}
        onClose={() => setShowCreate(false)}
        onCreated={(server) => {
          setShowCreate(false);
          fetchCloudServers().finally(() => open(server.id));
        }}
      />

      {renameId && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
          <div className="w-full max-w-sm rounded-xl border border-slate-700 bg-slate-800 p-5 shadow-xl">
            <h3 className="mb-3 text-[15px] font-semibold text-slate-100">Rename server</h3>
            <input
              autoFocus
              value={renameValue}
              onChange={(e) => setRenameValue(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') doRename(); }}
              aria-label="Server name"
              className="mb-4 h-9 w-full rounded-lg border border-slate-600 bg-slate-900 px-3 text-sm text-slate-100 placeholder:text-slate-500 focus:border-blue-300 focus:outline-none"
            />
            <div className="flex justify-end gap-2">
              <button onClick={() => { setRenameId(null); setRenameValue(''); }} className={SECONDARY_BUTTON}>Cancel</button>
              <button onClick={doRename} className={PRIMARY_BUTTON}>Save</button>
            </div>
          </div>
        </div>
      )}

      {pendingDeleteServer && (
        <DeleteServerModal
          serverName={pendingDeleteServer.name}
          description={`Delete ${pendingDeleteServer.name}? This cannot be undone.`}
          notice={pendingDeleteServer.computer ? <ComputerDeleteNotice computerName={pendingDeleteServer.computer.name} />
            : isByodServer(pendingDeleteServer) ? <ByodDeleteNotice serverId={pendingDeleteServer.id} /> : undefined}
          onConfirm={doDelete}
          onCancel={() => { setDeleteId(null); setDeleteError(null); }}
          error={deleteError}
        />
      )}

      <LeaveServerConfirmModal
        serverId={leaveId}
        serverName={serverList.find((s) => s.id === leaveId)?.name || 'this server'}
        onConfirm={doLeave}
        onCancel={() => setLeaveId(null)}
      />
    </div>
  );
}
