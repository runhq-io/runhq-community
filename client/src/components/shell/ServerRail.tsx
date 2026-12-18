import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bell, Home, Plus, Terminal, User, Users } from 'lucide-react';
import { ServerIcon } from '../ServerIcon';
import { ServerIconContextMenu } from '../sidebar/ContextMenus';
import { checkLocalServer, isDevMode } from '../../utils/localDev';
import { HomeNavLink } from './HomeNavLink';
import { isBrowserHandledClick } from '../../lib/browserHandledClick';
import { isByodServer } from '@runhq/ui/lib/serverKinds';
import { isServerOnline } from '@runhq/ui';
import { COUNT_PILL_TONE } from './shellStyles';
import { TOOL_ICONS } from '../../tools/icons';
import type { ServerActivity } from '../../api/serverActivityApi';
import { moveToSlot, railDividerY, railDropSlot } from './railDropSlot';
import { IS_COMMUNITY } from '@runhq/ui/edition/edition';
import { UpgradeAnchor } from '../edition/UpgradeLink';

const ADD_SERVER_CLASS =
  'w-10 h-10 bg-slate-800 rounded-[24px] hover:rounded-2xl hover:bg-slate-700 flex items-center justify-center text-slate-400 hover:text-slate-100 transition-all duration-200';

/**
 * ServerRail — the Discord-style column of server squares at the far left of
 * the shell.
 *
 * The rail's markup was deleted from `Layout.tsx` in 8c9f6be01 when a switcher
 * dropdown replaced it, but its drag-to-reorder algorithm, hover tooltip,
 * right-click menu and local-dev square were all left behind there, orphaned
 * and unreachable. This component is those pieces PORTED, not rewritten — the
 * 150ms hold delay and the 5px movement threshold are the original
 * implementation. The drop target is an insertion slot between squares
 * (`railDropSlot.ts`), so each gap is one position with one line.
 */

/** Exactly the shape `sortedWebServers` produces in Layout.tsx. */
export interface RailServer {
  id: string;
  name: string;
  status: string;
  memberCount: number;
  iconUrl: string | null;
  role: string | null;
  /** `byod` = the user's own machine: nothing RunHQ can restart. */
  deploymentType?: string | null;
  /** The member's computer it runs on; null for every other workspace. */
  computerName?: string | null;
}

export interface ServerRailProps {
  servers: RailServer[];
  activeServerId: string | undefined;
  /**
   * RunHQ desktop: a server opened for the first time, loading beneath this
   * one until it can be shown (desktop/serverViews.ts). Its square spins.
   */
  pendingServerId?: string | null;
  /** Per-server unseen activity counts, keyed by server id. */
  unseenCounts: ReadonlyMap<string, number>;
  /**
   * Live per-server badges (online, deploys running, agent jobs working),
   * keyed by server id — `useServerActivity`. A server missing here falls
   * back to its listed `status` for the online dot and shows no activity.
   */
  activity: ReadonlyMap<string, ServerActivity>;
  /** The acting user's role on the CURRENTLY ACTIVE server. Other servers fall
   *  back to their own `role` field, which is all the rail knows about them. */
  isAdmin: boolean;
  isOwner: boolean;
  restartingServerId: string | null;
  /**
   * The cloud-wide Home hub's URL, or `null` when there is no server to hang
   * it off (`/server/:id/home` needs one, even though what it shows —
   * Tickets, Servers, Marketing — spans every server the user belongs to).
   *
   * Supplied so the Home square can be a REAL link: it is addressable, so
   * cmd/ctrl/middle-click must open it in a new tab and "Copy link address"
   * must work, exactly as for the channel pane's rows. Without a URL the
   * square degrades to a disabled button rather than a dead anchor.
   */
  homeHref: string | null;
  /** True while the Home hub is the view on screen — moves the rail's
   *  selection pill up to the Home square. */
  isHomeActive: boolean;
  /** Plain click on Home. Modified clicks are left to the browser. */
  onGoHome: () => void;
  /** Plain click on a server square. Modified clicks (new tab/window) are
   *  left to the browser — the square is a real link to `/server/:id`. */
  onSelectServer: (id: string) => void;
  onCreateServer: () => void;
  onInvite: () => void;
  onRestart: (id: string) => void;
  onLeave: (id: string) => void;
  /**
   * A drag-reorder finished: `order` is the new order of the rail's squares.
   * The rail keeps no order of its own: the host applies it to `servers`
   * (client/src/lib/serverOrder.ts) and persists it with `PUT /api/servers/order`.
   */
  onReorder: (order: string[]) => void;
}

/** The local development server's pseudo-id, as used in `/server/local`. */
const LOCAL_SERVER_ID = 'local';

/** Tooltip key for the global Home square. */
const HOME_ID = '__home__';
/** Tooltip key for the create-server square. */
const ADD_ID = '__add__';

/** Rail entries that are NOT a listed server — `tooltipServer` must not look these up. */
const PSEUDO_RAIL_IDS = new Set<string>([HOME_ID, ADD_ID, LOCAL_SERVER_ID]);

type TooltipTarget = { id: string; x: number; y: number };

/** One square's badges: the live answer when there is one, else the list's status. */
function railBadges(ws: RailServer, activity: ServerActivity | undefined) {
  return {
    // No provider state (BYOD, local) → the BE's online verdict names it.
    status: activity ? activity.machineState ?? (activity.online ? 'online' : 'offline') : ws.status,
    online: activity ? activity.online : isServerOnline(ws.status),
    deploys: activity?.deploys ?? 0,
    jobs: activity?.jobs ?? 0,
  };
}

const DeployIcon = TOOL_ICONS.deploy;
const JobsIcon = TOOL_ICONS.jobs;

/** Bottom-right presence dot — the machine is up. */
const ONLINE_DOT = 'absolute -bottom-0.5 -right-0.5 w-3 h-3 bg-green-500 rounded-full border-2 border-slate-950 pointer-events-none z-10';
/** One activity badge in the top-right stack. */
const ACTIVITY_BADGE = 'w-4 h-4 rounded-full bg-slate-800 border-[1.5px] border-slate-950 flex items-center justify-center';

/** A server square's corner badges: what runs on it (top-right), presence (bottom-right), unread (bottom-left). */
function SquareBadges({ online, deploys, jobs, unseen }: { online: boolean; deploys: number; jobs: number; unseen: number }) {
  return (
    <>
      {/* Top-right: what is running on the server right now. The stack
          grows leftward from the corner — deploy first, then jobs. */}
      {(deploys > 0 || jobs > 0) && (
        <span className="absolute -top-1 -right-1 flex flex-row-reverse gap-0.5 pointer-events-none z-10" data-testid="rail-activity">
          {deploys > 0 && (
            <span className={ACTIVITY_BADGE} aria-label="Deploying">
              <DeployIcon className="w-2.5 h-2.5 text-amber-300" />
            </span>
          )}
          {jobs > 0 && (
            <span className={ACTIVITY_BADGE} aria-label="Jobs running">
              <JobsIcon className="w-2.5 h-2.5 text-blue-300" />
            </span>
          )}
        </span>
      )}
      {online && <span className={ONLINE_DOT} aria-label="Online" />}
      {/* Bottom-left: the unread count. Only a label: clicking anywhere on
          the square opens the server. */}
      {unseen > 0 && (
        <span
          aria-label={`${unseen} unread`}
          className={`absolute -bottom-1 -left-1 min-w-[18px] h-[18px] flex items-center justify-center rounded-full ${COUNT_PILL_TONE} text-[10px] font-bold px-0.5 border-[2px] border-slate-950 pointer-events-none z-10`}
        >
          {unseen > 99 ? '99+' : unseen}
        </span>
      )}
    </>
  );
}

/** The spinner around a square whose server is loading beneath the one on screen (RunHQ desktop). */
const LoadingRing = () => (
  <span
    aria-hidden
    data-testid="rail-server-loading"
    className="pointer-events-none absolute -inset-1 rounded-full border-2 border-blue-300/80 border-t-transparent animate-spin"
  />
);

/** Ported verbatim from the orphaned tooltip block in Layout.tsx. */
function statusPresentation(status: string): { color: string; label: string } {
  const color = isServerOnline(status) ? 'text-green-300'
    : status === 'stopped' || status === 'suspended' || status === 'offline' ? 'text-slate-400'
    : status === 'error' ? 'text-red-300'
    : 'text-amber-300';
  const label = isServerOnline(status) ? 'Online'
    : status === 'stopped' ? 'Stopped'
    : status === 'suspended' ? 'Suspended'
    : status === 'error' ? 'Error'
    : status.charAt(0).toUpperCase() + status.slice(1);
  return { color, label };
}

/**
 * The rail's Home square — the global hub's entry, shaped like a server square
 * (same 40px box, same squircle→rounded hover) but visually set apart: an icon
 * rather than a server's monogram/avatar, and blue rather than slate, so the
 * top of the rail never reads as "one more server". The link semantics come
 * from the shared `HomeNavLink`, which the mobile drawer's Home button also
 * renders.
 */
function HomeSquare({
  href,
  active,
  onGoHome,
  onMouseEnter,
  onMouseLeave,
}: {
  href: string | null;
  active: boolean;
  onGoHome: () => void;
  onMouseEnter: (e: React.MouseEvent) => void;
  onMouseLeave: () => void;
}) {
  return (
    <HomeNavLink
      href={href}
      active={active}
      onGoHome={onGoHome}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      className={`relative w-10 h-10 flex items-center justify-center transition-all duration-200 ${
        active
          ? 'rounded-2xl bg-slate-700 text-blue-300'
          : 'rounded-[24px] hover:rounded-2xl bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-slate-100'
      }`}
    >
      <Home className="w-5 h-5" />
    </HomeNavLink>
  );
}

export const ServerRail: React.FC<ServerRailProps> = ({
  servers,
  activeServerId,
  pendingServerId = null,
  unseenCounts,
  activity,
  isAdmin,
  isOwner,
  restartingServerId,
  homeHref,
  isHomeActive,
  onGoHome,
  onSelectServer,
  onCreateServer,
  onInvite,
  onRestart,
  onLeave,
  onReorder,
}) => {
  const { t } = useTranslation('computers');

  // Local dev server availability (only checked in dev mode).
  const [localDevAvailable, setLocalDevAvailable] = useState(false);
  useEffect(() => {
    if (!isDevMode()) return;
    let cancelled = false;
    const check = () => {
      checkLocalServer().then((status) => {
        if (!cancelled) setLocalDevAvailable(status.isAvailable);
      });
    };
    check();
    const interval = setInterval(check, 30_000);
    return () => { cancelled = true; clearInterval(interval); };
  }, []);

  // Drag-to-reorder state. The order itself is not kept here: `servers` comes
  // in already ordered from the shared server store, which `onReorder` updates
  // at once (and every other copy of the app with it), so a rail never shows
  // an order of its own.
  const [draggedWsId, setDraggedWsId] = useState<string | null>(null);
  const [wsDragPos, setWsDragPos] = useState<{ x: number; y: number } | null>(null);
  const [wsDividerY, setWsDividerY] = useState<number | null>(null);
  const wsDragStartPos = useRef<{ x: number; y: number } | null>(null);
  const wsIsDragging = useRef(false);
  const wsDragDelayTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wsCanStartDrag = useRef(false);
  /** The reordered id list the current drag would commit on release, or null. */
  const wsDropOrderRef = useRef<string[] | null>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const wsJustDragged = useRef(false);

  const [tooltip, setTooltip] = useState<TooltipTarget | null>(null);
  const [menuOpenId, setMenuOpenId] = useState<string | null>(null);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);

  // The reorder gesture is a pointer gesture, captured to the square it began
  // on, and it ends on ANY of the ways a press can end — not just a pointerup
  // the document happens to see. With plain document mouse listeners a release
  // that never reached the document (the browser's native image drag of a
  // server's <img> icon swallows it; so does an iframe under the cursor) left
  // the gesture alive, and the square stayed stuck to a cursor whose button was
  // already up.
  const handleWsPointerDown = (e: React.PointerEvent<HTMLElement>, wsId: string) => {
    if (e.button !== 0 || !e.isPrimary || e.pointerType === 'touch') return;
    const square = e.currentTarget;
    const pointerId = e.pointerId;
    // Capture routes this pointer's move/up/cancel to the square wherever the
    // cursor goes — over an iframe, outside the window.
    square.setPointerCapture(pointerId);
    wsDragStartPos.current = { x: e.clientX, y: e.clientY };
    wsCanStartDrag.current = false;

    wsDragDelayTimer.current = setTimeout(() => {
      wsCanStartDrag.current = true;
    }, 150);

    const onPointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== pointerId || !wsDragStartPos.current) return;
      // No button held means the press is over, whether or not its release was
      // delivered: a drag cannot outlive the button.
      if ((moveEvent.buttons & 1) === 0) {
        end(false);
        return;
      }
      const dx = moveEvent.clientX - wsDragStartPos.current.x;
      const dy = moveEvent.clientY - wsDragStartPos.current.y;

      if (!wsIsDragging.current && wsCanStartDrag.current && (Math.abs(dx) > 5 || Math.abs(dy) > 5)) {
        wsIsDragging.current = true;
        setDraggedWsId(wsId);
        moveEvent.preventDefault();
      }

      if (wsIsDragging.current) {
        setWsDragPos({ x: moveEvent.clientX, y: moveEvent.clientY });
        moveEvent.preventDefault();

        // Every square carries `data-ws-id`, in render order; the cursor
        // resolves to the insertion slot between them.
        const rail = railRef.current;
        const railBox = rail?.getBoundingClientRect();
        const overRail = !!railBox
          && moveEvent.clientX >= railBox.left && moveEvent.clientX <= railBox.right;
        const rowEls = rail ? Array.from(rail.querySelectorAll<HTMLElement>('[data-ws-id]')) : [];
        const ids = rowEls.map(el => el.getAttribute('data-ws-id') as string);
        const rows = rowEls.map(el => el.getBoundingClientRect());
        const fromIdx = ids.indexOf(wsId);
        const slot = overRail && rows.length > 0 ? railDropSlot(rows, moveEvent.clientY) : -1;
        const nextOrder = slot >= 0 ? moveToSlot(ids, fromIdx, slot) : null;

        wsDropOrderRef.current = nextOrder;
        setWsDividerY(nextOrder ? railDividerY(rows, slot) : null);
      }
    };

    const onPointerUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId === pointerId) end(true);
    };
    // The browser took the pointer away (a native drag started, the window lost
    // it, the OS cancelled it): the gesture is abandoned, never dropped.
    const onPointerCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId === pointerId) end(false);
    };
    const onLostCapture = () => end(false);

    let ended = false;
    function end(commit: boolean) {
      if (ended) return;
      ended = true;
      document.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('pointerup', onPointerUp);
      document.removeEventListener('pointercancel', onPointerCancel);
      square.removeEventListener('lostpointercapture', onLostCapture);
      window.removeEventListener('blur', onLostCapture);
      if (square.hasPointerCapture(pointerId)) square.releasePointerCapture(pointerId);
      if (wsDragDelayTimer.current) clearTimeout(wsDragDelayTimer.current);

      const dropOrder = wsDropOrderRef.current;
      const wasDragging = wsIsDragging.current;

      wsIsDragging.current = false;
      // Keep flag briefly so onClick (which fires after pointerup) knows a drag just ended
      if (wasDragging) {
        requestAnimationFrame(() => { wsJustDragged.current = false; });
        wsJustDragged.current = true;
      }
      wsDragStartPos.current = null;
      wsDropOrderRef.current = null;
      setDraggedWsId(null);
      setWsDragPos(null);
      setWsDividerY(null);

      if (commit && wasDragging && dropOrder) onReorder(dropOrder);
    }

    document.addEventListener('pointermove', onPointerMove);
    document.addEventListener('pointerup', onPointerUp);
    document.addEventListener('pointercancel', onPointerCancel);
    square.addEventListener('lostpointercapture', onLostCapture);
    window.addEventListener('blur', onLostCapture);
  };

  const handleServerIconContextMenu = useCallback((e: React.MouseEvent, wsId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setMenuPosition({ x: e.clientX, y: e.clientY });
    setMenuOpenId(wsId);
  }, []);

  const showTooltip = (e: React.MouseEvent, id: string) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setTooltip({ id, x: rect.right + 16, y: rect.top + rect.height / 2 });
  };
  const hideTooltip = () => setTooltip(null);

  // A square is a REAL link to `/server/:id` (see `HomeSquare` and the channel
  // pane's rows for the same contract): a modified click — cmd/ctrl (new tab),
  // shift (new window), middle button — is left to the browser, which opens
  // the href natively; "Copy link address" works; nothing here has to
  // `window.open`. Only a plain click is intercepted and handed to the host.
  const select = (e: React.MouseEvent, id: string) => {
    if (isBrowserHandledClick(e)) return;
    e.preventDefault();
    if (wsJustDragged.current) return;
    // Re-clicking the connected server is a no-op ONLY while its workspace is
    // what is on screen. On the Home hub it is still `activeServerId` (that is
    // what the ring says), but the hub is the view — so its square is the way
    // back to it, and must not be dead.
    // While another server loads, a click here means "stay": it goes through, and that load is dropped.
    if (id === activeServerId && !isHomeActive && !pendingServerId) return;
    onSelectServer(id);
  };

  const tooltipServer = tooltip && !PSEUDO_RAIL_IDS.has(tooltip.id)
    ? servers.find(w => w.id === tooltip.id)
    : null;

  return (
    <div ref={railRef} className="w-[72px] bg-slate-950 flex flex-col items-center pt-3 gap-2 shrink-0 overflow-y-auto border-r border-slate-700/70">
      {/* Home — the GLOBAL hub (Tickets, Servers, Marketing), so it leads the
          rail above every server square and above the divider that starts the
          per-server section. It used to be the first row of the project
          picker's dropdown, which filed a cloud-wide destination under one
          server; the rail is where "applies to all of these" belongs. */}
      <div className="relative flex items-center w-full justify-center group">
        <div className={`absolute left-0 w-1 rounded-r-full bg-blue-300 transition-all ${isHomeActive ? 'h-10' : 'h-0 group-hover:h-5'}`} />
        <HomeSquare
          href={homeHref}
          active={isHomeActive}
          onGoHome={onGoHome}
          onMouseEnter={(e) => showTooltip(e, HOME_ID)}
          onMouseLeave={hideTooltip}
        />
      </div>
      <div className="w-8 h-px bg-slate-700/70 my-0.5" />

      {/* Local dev server entry */}
      {localDevAvailable && (
        <>
          <div className="relative flex items-center w-full justify-center group">
            <div className={`absolute left-0 w-1 rounded-r-full bg-blue-300 transition-all ${activeServerId === LOCAL_SERVER_ID ? 'h-10' : 'h-0 group-hover:h-5'}`} />
            <button
              type="button"
              aria-label="Local Development Server"
              aria-current={activeServerId === LOCAL_SERVER_ID ? 'true' : undefined}
              onClick={(e) => select(e, LOCAL_SERVER_ID)}
              onMouseEnter={(e) => showTooltip(e, LOCAL_SERVER_ID)}
              onMouseLeave={hideTooltip}
              className={`relative w-10 h-10 flex items-center justify-center transition-all duration-200 overflow-visible border border-dashed ${
                activeServerId === LOCAL_SERVER_ID
                  ? 'bg-slate-700 border-slate-500 text-slate-100 rounded-2xl'
                  : 'bg-slate-800 border-slate-600 text-slate-300 rounded-[24px] hover:rounded-2xl hover:bg-slate-700 hover:text-slate-100'
              }`}
            >
              <Terminal className="w-5 h-5" />
              <span className={ONLINE_DOT} />
            </button>
          </div>
          <div className="w-8 h-px bg-slate-700/70 my-0.5" />
        </>
      )}

      {servers.map((ws) => {
        const isActive = ws.id === activeServerId;
        const isBeingDragged = draggedWsId === ws.id;
        const unseen = unseenCounts.get(ws.id) ?? 0;
        const badges = railBadges(ws, activity.get(ws.id));
        return (
          // data-ws-id is load-bearing: handleWsPointerDown reads the squares'
          // order and boxes through it to resolve the drop slot.
          <div key={ws.id} className="relative flex items-center w-full justify-center group" data-ws-id={ws.id}>
            {/* The pill is the "you are here" marker and the ring is "this is
                the server you are connected to" — two different facts, which
                come apart on the Home hub: connected to X, looking at Home. */}
            <div className={`absolute left-0 w-1 rounded-r-full bg-blue-300 transition-all ${isActive && !isHomeActive ? 'h-10' : 'h-0 group-hover:h-5'}`} />
            <a
              href={`/server/${ws.id}`}
              // The rail has its own press-and-hold reorder drag; the
              // browser's native drag would fight it. `draggable={false}`
              // covers the link itself; an image icon inside it is natively
              // draggable on its own, and its dragstart bubbles up here.
              draggable={false}
              onDragStart={(e) => e.preventDefault()}
              aria-label={ws.name}
              aria-current={isActive ? 'true' : undefined}
              onPointerDown={(e) => handleWsPointerDown(e, ws.id)}
              onClick={(e) => select(e, ws.id)}
              onContextMenu={(e) => handleServerIconContextMenu(e, ws.id)}
              onMouseEnter={(e) => showTooltip(e, ws.id)}
              onMouseLeave={hideTooltip}
              className={`relative w-10 h-10 flex items-center justify-center transition-all duration-200 overflow-visible ${
                isActive ? 'rounded-2xl ring-2 ring-blue-300/80 ring-offset-2 ring-offset-slate-950' : 'rounded-[24px] hover:rounded-2xl'
              } ${isBeingDragged ? 'opacity-50' : ''}`}
            >
              <ServerIcon name={ws.name} iconUrl={ws.iconUrl} size="rail" />
              {ws.id === pendingServerId && <LoadingRing />}
              <SquareBadges online={badges.online} deploys={badges.deploys} jobs={badges.jobs} unseen={unseen} />
              {/* Bottom-left, when nothing is unread: the invited marker. */}
              {unseen === 0 && ws.role && ws.role !== 'owner' && (
                <span className="absolute -bottom-0.5 -left-0.5 w-4 h-4 bg-slate-600 rounded-full border-[1.5px] border-slate-950 pointer-events-none z-10 flex items-center justify-center" title="Invited">
                  <User className="w-2.5 h-2.5 text-slate-300" />
                </span>
              )}
            </a>
          </div>
        );
      })}

      <div className="w-8 h-px bg-slate-700/70 my-1" />
      {IS_COMMUNITY ? (
        // Community runs one server; more servers are RunHQ cloud's.
        <UpgradeAnchor
          entry="add_server"
          aria-label="Add a server"
          onMouseEnter={(e) => showTooltip(e, ADD_ID)}
          onMouseLeave={hideTooltip}
          className={ADD_SERVER_CLASS}
        >
          <Plus className="w-5 h-5" />
        </UpgradeAnchor>
      ) : (
        <button
          type="button"
          aria-label="Add a server"
          onClick={onCreateServer}
          onMouseEnter={(e) => showTooltip(e, ADD_ID)}
          onMouseLeave={hideTooltip}
          className={ADD_SERVER_CLASS}
        >
          <Plus className="w-5 h-5" />
        </button>
      )}

      {/* Drag divider line */}
      {draggedWsId && wsDividerY !== null && (
        <div
          data-testid="rail-drop-line"
          className="fixed h-0.5 bg-blue-300 pointer-events-none z-40"
          style={{ top: wsDividerY - 1, left: 10, width: 52 }}
        />
      )}

      {/* Drag preview */}
      {draggedWsId && wsDragPos && (() => {
        const ws = servers.find(w => w.id === draggedWsId);
        if (!ws) return null;
        return (
          <div
            className="fixed pointer-events-none z-50 w-10 h-10 flex items-center justify-center rounded-2xl shadow-lg border border-slate-600 opacity-90 overflow-hidden"
            style={{ left: wsDragPos.x - 20, top: wsDragPos.y - 20 }}
          >
            <ServerIcon name={ws.name} iconUrl={ws.iconUrl} size="rail" />
          </div>
        );
      })()}

      {/* Right-click menu */}
      {menuOpenId && menuPosition && (() => {
        const ws = servers.find(w => w.id === menuOpenId);
        if (!ws) return null;
        const isCurrentServer = menuOpenId === activeServerId;
        const closeMenu = () => { setMenuOpenId(null); setMenuPosition(null); };
        return (
          <ServerIconContextMenu
            serverMenuPosition={menuPosition}
            serverMenuOpenId={menuOpenId}
            wsIsAdmin={isCurrentServer ? isAdmin : (ws.role === 'owner' || ws.role === 'admin')}
            canRestart={!isByodServer(ws)}
            wsIsOwner={isCurrentServer ? isOwner : ws.role === 'owner'}
            isRestarting={restartingServerId === menuOpenId}
            onClose={closeMenu}
            onInvite={onInvite}
            onRestart={(id) => { onRestart(id); closeMenu(); }}
            onLeave={(id) => { onLeave(id); closeMenu(); }}
          />
        );
      })()}

      {/* Hover tooltip (fixed position to escape the rail's overflow) */}
      {tooltip && (PSEUDO_RAIL_IDS.has(tooltip.id) || tooltipServer) && (
        <div
          className="fixed z-[100] px-3 py-2 bg-slate-950 rounded-lg shadow-xl border border-slate-700 whitespace-nowrap pointer-events-none"
          style={{ left: tooltip.x, top: tooltip.y, transform: 'translateY(-50%)' }}
        >
          <div className="absolute right-full top-1/2 -translate-y-1/2 border-[6px] border-transparent border-r-slate-950" />
          {tooltip.id === HOME_ID && (
            <>
              <div className="font-semibold text-sm text-slate-100">Home</div>
              <div className="text-xs text-slate-400">Across all servers</div>
            </>
          )}
          {tooltip.id === ADD_ID && (
            <div className="font-semibold text-sm text-slate-100">Add server</div>
          )}
          {tooltip.id === LOCAL_SERVER_ID && (
            <>
              <div className="font-semibold text-sm text-slate-100">Local Development</div>
              <div className="text-xs text-green-300">Running</div>
            </>
          )}
          {tooltipServer && (() => {
            const badges = railBadges(tooltipServer, activity.get(tooltipServer.id));
            const unread = unseenCounts.get(tooltipServer.id) ?? 0;
            const { color, label } = statusPresentation(badges.status);
            return (
              <>
                <div className="font-semibold text-sm text-slate-100">{tooltipServer.name}</div>
                {tooltipServer.computerName && (
                  <div className="text-xs text-slate-400">{t('onComputer', { name: tooltipServer.computerName })}</div>
                )}
                <div className="flex items-center gap-3 mt-1 text-xs">
                  <span className={color}>{label}</span>
                  {tooltipServer.role && tooltipServer.role !== 'owner' && (
                    <span className="text-blue-300">Invited</span>
                  )}
                  {tooltipServer.memberCount > 0 && (
                    <span className="text-slate-400 flex items-center gap-1">
                      <Users className="w-3 h-3" />
                      {tooltipServer.memberCount}
                    </span>
                  )}
                </div>
                {unread > 0 && (
                  <div className="flex items-center gap-1 mt-1 text-xs text-slate-300">
                    <Bell className="w-3 h-3 text-red-300" />
                    {unread === 1 ? '1 unread notification' : `${unread} unread notifications`}
                  </div>
                )}
                {(badges.deploys > 0 || badges.jobs > 0) && (
                  <div className="flex items-center gap-3 mt-1 text-xs text-slate-300">
                    {badges.deploys > 0 && (
                      <span className="flex items-center gap-1">
                        <DeployIcon className="w-3 h-3 text-amber-300" />
                        {badges.deploys === 1 ? 'Deploying' : `${badges.deploys} deploys`}
                      </span>
                    )}
                    {badges.jobs > 0 && (
                      <span className="flex items-center gap-1">
                        <JobsIcon className="w-3 h-3 text-blue-300" />
                        {badges.jobs === 1 ? '1 job running' : `${badges.jobs} jobs running`}
                      </span>
                    )}
                  </div>
                )}
              </>
            );
          })()}
        </div>
      )}
    </div>
  );
};
