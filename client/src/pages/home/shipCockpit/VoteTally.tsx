/**
 * VoteTally — a ticket's community vote counts (up / down), shown as the
 * leading indicator on each cockpit row in place of the old PR icon. Downvotes
 * are hidden when zero to keep the common case quiet; a ticket with no votes at
 * all shows a muted "0".
 */
import { ChevronDown, ChevronUp } from 'lucide-react';

export function VoteTally({ upvotes, downvotes }: { upvotes: number; downvotes: number }) {
  return (
    <span
      className="flex flex-col items-center justify-center w-8 shrink-0 leading-none tabular-nums"
      title={`${upvotes} up · ${downvotes} down`}
    >
      <span className={`flex items-center gap-0.5 text-xs ${upvotes > 0 ? 'text-emerald-300' : 'text-slate-500'}`}>
        <ChevronUp className="w-3 h-3" />
        {upvotes}
      </span>
      {downvotes > 0 && (
        <span className="flex items-center gap-0.5 text-xs text-slate-500">
          <ChevronDown className="w-3 h-3" />
          {downvotes}
        </span>
      )}
    </span>
  );
}
