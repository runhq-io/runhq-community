/**
 * Ship Cockpit sidebar — every project (across all servers) with tickets
 * awaiting merge, count-badged, in the parent's session-stable order (count
 * desc at first paint, then frozen). A pulsing dot marks a deploy in flight;
 * an emerald rocket badge counts tickets queued for deployment (merged, not
 * yet shipped everywhere). On narrow viewports the same rows render as a
 * horizontal chip strip (the parent decides which layout via `variant`).
 */
import { Rocket } from 'lucide-react';
import type { ShipProject } from '@/lib/shipOverview';
import { displayName, projectKey, queuedForDeployCount, readyToMergeCount } from './shipGrouping';
import { activeRowClass } from '../../../components/shell/shellStyles';

interface Props {
  /** Pre-sorted (session-stable) projects. */
  projects: ShipProject[];
  total: number;
  /** null = All projects. */
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
  variant: 'sidebar' | 'chips';
}

const CountBadge = ({ n, active }: { n: number; active: boolean }) => (
  <span
    className={`shrink-0 min-w-[1.5rem] text-center text-xs rounded-full px-1.5 py-0.5 tabular-nums ${
      active ? 'bg-blue-300/20 text-blue-200' : 'bg-slate-700 text-slate-300'
    }`}
  >
    {n}
  </span>
);

/** Tickets queued for deployment (merged, not yet shipped everywhere). */
const QueuedBadge = ({ n, active }: { n: number; active: boolean }) => (
  <span
    title={`${n} ticket${n === 1 ? '' : 's'} queued for deployment`}
    className={`shrink-0 inline-flex items-center gap-0.5 text-xs rounded-full px-1.5 py-0.5 tabular-nums ${
      active ? 'bg-emerald-500/25 text-emerald-200' : 'bg-emerald-500/15 text-emerald-300'
    }`}
  >
    <Rocket className="w-3 h-3" />
    {n}
  </span>
);

const RunningDot = () => (
  <span
    className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse shrink-0"
    title="Deploy in progress"
  />
);

export function ProjectsSidebar({ projects, total, selectedKey, onSelect, variant }: Props) {
  const horizontal = variant === 'chips';
  const rowBase = horizontal
    ? 'flex items-center gap-2 px-3 py-1.5 rounded-full border text-sm whitespace-nowrap shrink-0'
    : 'w-full flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-left';
  const rowState = (active: boolean) =>
    active
      ? horizontal
        ? 'border-blue-300/60 bg-blue-300/10 text-slate-100'
        : activeRowClass()
      : horizontal
        ? 'border-slate-700 text-slate-300 hover:border-slate-500'
        : 'text-slate-300 hover:bg-slate-700/50 hover:text-slate-100';

  return (
    <nav
      aria-label={horizontal ? 'Projects quick switch' : 'Projects'}
      className={
        horizontal
          ? 'flex gap-2 overflow-x-auto px-4 py-2 border-b border-slate-700'
          : // h-full + min-h-0 make this a bounded scroll container: without a
            // definite height it grows to fit every project and drags the whole
            // cockpit past the viewport (so the outer pane scrolls, not the list).
            'w-56 shrink-0 h-full min-h-0 border-r border-slate-700 overflow-y-auto p-2 space-y-0.5'
      }
    >
      <button
        onClick={() => onSelect(null)}
        aria-current={selectedKey === null ? 'true' : undefined}
        className={`${rowBase} ${rowState(selectedKey === null)}`}
      >
        <span className="truncate font-medium">All projects</span>
        <span className="ml-auto shrink-0 inline-flex items-center gap-1">
          <CountBadge n={total} active={selectedKey === null} />
        </span>
      </button>
      {projects.map((p) => {
        const key = projectKey(p);
        const active = selectedKey === key;
        // The blue badge counts ONLY tickets ready to merge; a project with
        // just in-progress work carries no badge (it still lists, sorted
        // lower). The emerald badge counts tickets queued for deployment.
        const ready = readyToMergeCount(p);
        const queued = queuedForDeployCount(p);
        return (
          <button
            key={key}
            onClick={() => onSelect(key)}
            aria-current={active ? 'true' : undefined}
            className={`${rowBase} ${rowState(active)}`}
            title={`${displayName(p)} — ${p.serverName}`}
          >
            {p.runningDeploy && <RunningDot />}
            {horizontal ? (
              // A pill has no room for a second line — the server rides along
              // as a muted suffix instead.
              <>
                <span className="truncate">{displayName(p)}</span>
                <span className="text-xs text-slate-500 truncate max-w-[8rem]">{p.serverName}</span>
              </>
            ) : (
              // Which server a project lives on disambiguates same-named
              // projects (two "Homepage"s) — small second line under the name.
              <span className="min-w-0 flex-1">
                <span className="block truncate">{displayName(p)}</span>
                <span className={`block truncate text-xs ${active ? 'text-slate-400' : 'text-slate-500'}`}>
                  {p.serverName}
                </span>
              </span>
            )}
            {(ready > 0 || queued > 0) && (
              <span className="ml-auto shrink-0 inline-flex items-center gap-1">
                {queued > 0 && <QueuedBadge n={queued} active={active} />}
                {ready > 0 && <CountBadge n={ready} active={active} />}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}
