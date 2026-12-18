/**
 * Traffic — a dashboard card's visits over the window: the count, and its
 * trend under it. Shared by the Account Dashboard's server cards and its
 * pinned project cards, so the two read the same.
 *
 * A server or project that tracks nothing says so plainly — "Not tracking"
 * — rather than drawing a flat line, which would be a claim of zero visits.
 */
import { Sparkline } from './Sparkline';
import { formatCompact } from './format';

export function Traffic({ tracking, visits, visitsByDay, days }: {
  tracking: boolean;
  visits: number;
  /** One per day in `days`, oldest first. */
  visitsByDay: number[];
  days: string[];
}) {
  return (
    <div className="min-w-0">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-xs text-slate-400">Traffic</span>
        {tracking && <span className="text-sm font-semibold tabular-nums text-slate-100">{formatCompact(visits)} visits</span>}
      </div>
      {tracking ? (
        <Sparkline days={days} values={visitsByDay} unit="visits" className="mt-1" />
      ) : (
        <p className="mt-1 text-xs text-slate-400">Not tracking</p>
      )}
    </div>
  );
}
