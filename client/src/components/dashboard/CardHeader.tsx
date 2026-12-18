/** A card's header row: its title, a quiet count or note, and — when there is one — the way into the page behind it. */
export function CardHeader({ title, count, note, action, onAction }: {
  title: string;
  count?: number;
  note?: string;
  action?: string;
  onAction?: () => void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-2.5 border-b border-slate-700/70 px-5 py-3.5">
      <h3 className="text-[15px] font-semibold text-slate-100">{title}</h3>
      {typeof count === 'number' && count > 0 && <span className="text-sm tabular-nums text-slate-400">{count}</span>}
      {note && <span className="text-sm text-slate-400">{note}</span>}
      {action && onAction && (
        <button type="button" onClick={onAction} className="ml-auto text-sm text-blue-300 transition-colors hover:text-blue-200">
          {action} →
        </button>
      )}
    </div>
  );
}
