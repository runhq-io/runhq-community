/**
 * PinnedProjectCard — one pinned project on the Account Dashboard.
 *
 * The server card's shape, one level down: the project's live work (agents on
 * it now, finished work to merge) and how it is doing out in the world
 * (traffic with its sparkline, revenue). Its server is named under the title,
 * since pins mix projects from every server. The whole header is a real link
 * to the project, so ctrl/cmd/middle-click opens it in a new tab.
 *
 * The card is also the drag handle for arranging the pins — the anchor inside
 * is what the browser picks up, and the dragstart bubbles out to the card.
 */
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Folder, MoreVertical, PinOff } from 'lucide-react';
import type { DashboardProject } from '@/api/homeDashboardApi';
import { ServerIcon } from '@/components/ServerIcon';
import { buildProjectPath } from '../../serverPath';
import { Figure } from '@/components/dashboard/Figure';
import { Traffic } from './Traffic';
import { formatCompact, formatRevenue } from './format';

export function PinnedProjectCard({
  project,
  server,
  online,
  days,
  onOpen,
  onUnpin,
  drag,
}: {
  project: DashboardProject;
  server: { name: string; iconUrl?: string | null };
  online: boolean;
  days: string[];
  /** Before the link navigates — the page records the server as recently used. */
  onOpen: () => void;
  onUnpin: () => void;
  /** Reorder wiring from the page's `useDragReorder`; absent = not sortable. */
  drag?: {
    onDragStart: (e: React.DragEvent) => void;
    onDragEnter: (e: React.DragEvent) => void;
    onDrop: (e: React.DragEvent) => void;
    onDragEnd: (e: React.DragEvent) => void;
    /** Keyboard and touch reorder: negative = towards the front. */
    onMove: (delta: number) => void;
    dragged: boolean;
  };
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, [menuOpen]);

  return (
    <div
      data-testid={`pinned-project-${project.serverId}-${project.projectId}`}
      draggable={drag ? true : undefined}
      onDragStart={drag?.onDragStart}
      onDragEnter={drag?.onDragEnter}
      onDragOver={drag ? (e) => e.preventDefault() : undefined}
      onDrop={drag?.onDrop}
      onDragEnd={drag?.onDragEnd}
      onKeyDown={drag ? (e) => {
        if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
        e.preventDefault();
        drag.onMove(e.key === 'ArrowUp' ? -1 : 1);
      } : undefined}
      className={`relative rounded-xl border border-slate-700/70 bg-slate-800/50 p-5 transition-colors hover:border-slate-600 ${
        drag ? 'cursor-grab active:cursor-grabbing' : ''
      } ${drag?.dragged ? 'opacity-30' : ''}`}
    >
      <Link
        to={buildProjectPath(project.serverId, project.projectId)}
        onClick={onOpen}
        className="w-full flex items-center gap-3 text-left pr-8"
      >
        <div className="relative shrink-0">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-blue-300/15 text-blue-300">
            <Folder className="w-5 h-5" />
          </span>
          <span
            title={online ? 'Server online' : 'Server offline'}
            className={`absolute -top-1 -right-1 w-3 h-3 rounded-full border-2 border-slate-800 ${
              online ? 'bg-emerald-300' : 'bg-slate-500'
            }`}
          />
        </div>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[15px] font-semibold text-slate-100" title={project.name}>
            {project.name}
          </div>
          <div className="flex items-center gap-1.5 text-xs text-slate-400 min-w-0">
            <ServerIcon name={server.name} iconUrl={server.iconUrl} size="sm" />
            <span className="truncate">{server.name}</span>
          </div>
        </div>
      </Link>

      <div className="absolute top-3 right-3" ref={menuRef}>
        <button
          type="button"
          aria-label={`Actions for ${project.name}`}
          onClick={() => setMenuOpen((open) => !open)}
          className="flex h-7 w-7 items-center justify-center rounded-md text-slate-400 hover:bg-slate-700/60 hover:text-slate-100"
        >
          <MoreVertical className="h-4 w-4" />
        </button>
        {menuOpen && (
          <div className="absolute right-0 z-50 mt-1 w-40 overflow-hidden rounded-lg border border-slate-700 bg-slate-800 py-1 shadow-xl shadow-black/40">
            <button
              type="button"
              onClick={() => { setMenuOpen(false); onUnpin(); }}
              className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-slate-200 hover:bg-slate-700/60"
            >
              <PinOff className="h-3.5 w-3.5" /> Unpin
            </button>
          </div>
        )}
      </div>

      <div className="mt-4 space-y-4">
        {/* The server card's figure columns, so the two figures line up across both kinds of card. */}
        <div className="grid grid-cols-4 gap-3">
          <div title="Jobs an agent is working on right now">
            <Figure label="Working" value={formatCompact(project.activeJobs)} density="card" />
          </div>
          <div title="Tickets done or reviewed — finished, not merged yet">
            <Figure label="To merge" value={formatCompact(project.inReview)} density="card" />
          </div>
        </div>
        <div className="grid grid-cols-[1fr_auto] items-end gap-6 border-t border-slate-700/60 pt-4">
          <Traffic tracking={project.tracking} visits={project.visits} visitsByDay={project.visitsByDay} days={days} />
          <div className="text-right">
            <div className="text-xs text-slate-400">Revenue</div>
            <div className="text-sm font-semibold tabular-nums text-slate-100">{formatRevenue(project.revenue)}</div>
          </div>
        </div>
      </div>
    </div>
  );
}
