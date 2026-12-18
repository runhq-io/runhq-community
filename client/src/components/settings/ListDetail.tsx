/**
 * ListDetail — one settings card for a section that is a LIST of things (the
 * preview's tabs, a project's deploy environments): every item a row on the
 * left, the selected one's form on the right.
 *
 * A stack of full forms, one per item, makes the page as long as the list and
 * hides the list's order (often the thing that matters — the first tab opens
 * by default, an environment's position is its deploy priority) behind a
 * scroll. Here the whole list fits in the rail, reorders right there, and the
 * page shows one item's fields at a time.
 *
 *   - Rows are grouped ({@link ListDetailGroup}); a group with `onReorder`
 *     reorders by dragging a row, or by ↑/↓ on its grip (keyboard and touch,
 *     which never see HTML5 drag events) — one {@link useDragReorder} each.
 *   - Selection is the caller's: {@link useListSelection} keeps it on a live
 *     row, moving to the neighbour when the selected one is removed.
 *   - The detail side is the caller's `children`, usually a
 *     {@link ListDetailPane}.
 *
 * Below `sm` the rail stacks above the detail.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { GripVertical } from 'lucide-react';
import { useDragReorder } from '../../hooks/useDragReorder';

export interface ListDetailItem {
  id: string;
  /** Before the title; omitted, the row starts with its title. */
  icon?: React.ReactNode;
  title: React.ReactNode;
  /** The item's name as plain text — the grip's accessible name says which row it moves. */
  label: string;
  /** One quiet line under the title (a URL, a branch). */
  subtitle?: React.ReactNode;
  /** At the row's right edge (a rank, a count). */
  badge?: React.ReactNode;
  /** Draws the row as needing attention (a required field is empty). */
  invalid?: boolean;
  testId?: string;
}

export interface ListDetailGroup {
  id: string;
  heading?: string;
  /** One line under the heading — what the group's order means. */
  hint?: React.ReactNode;
  items: ListDetailItem[];
  /** Enables drag and ↑/↓ reordering within the group. */
  onReorder?: (orderedIds: string[]) => void;
  /** Shown in place of rows when the group is empty. */
  empty?: React.ReactNode;
  /** A rule above it: a group of another kind than the one before. */
  divided?: boolean;
}

interface ListDetailProps {
  /** Names the rail for assistive tech ("Preview items"). */
  label: string;
  /** Above the rows: the section's Add / Auto-detect. */
  toolbar?: React.ReactNode;
  /** Under the toolbar: what the toolbar's last press said. */
  notice?: React.ReactNode;
  groups: ListDetailGroup[];
  /** Under the rows: the section's Add, when it reads after the list. */
  footer?: React.ReactNode;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Grip tooltip, e.g. "Drag to reorder, or press ↑/↓". */
  reorderHint: string;
  /** Grip accessible name for a row, e.g. `Move ${label}`. */
  reorderLabel: (itemLabel: string) => string;
  testId?: string;
  /** `data-*` attributes spread onto the card (assistant anchors). */
  rootProps?: Record<`data-${string}`, string>;
  children: React.ReactNode;
}

export const ListDetail: React.FC<ListDetailProps> = ({
  label,
  toolbar,
  notice,
  groups,
  footer,
  selectedId,
  onSelect,
  reorderHint,
  reorderLabel,
  testId,
  rootProps,
  children,
}) => (
  <section
    {...rootProps}
    data-testid={testId}
    className="grid rounded-xl border border-slate-700/70 bg-slate-800/50 sm:grid-cols-[17rem_minmax(0,1fr)]"
  >
    <nav aria-label={label} className="min-w-0 border-b border-slate-700/70 sm:border-b-0 sm:border-r">
      {/* Sticky so the list stays in reach while a long form scrolls past. */}
      <div className="space-y-4 p-3 sm:sticky sm:top-0">
        {toolbar && <div className="flex flex-wrap items-center gap-2">{toolbar}</div>}
        {notice}
        {groups.map((group) => (
          <ListGroup
            key={group.id}
            group={group}
            selectedId={selectedId}
            onSelect={onSelect}
            reorderHint={reorderHint}
            reorderLabel={reorderLabel}
          />
        ))}
        {footer}
      </div>
    </nav>
    <div className="min-w-0" data-testid={testId ? `${testId}-detail` : undefined}>{children}</div>
  </section>
);

const ListGroup: React.FC<{
  group: ListDetailGroup;
  selectedId: string | null;
  onSelect: (id: string) => void;
  reorderHint: string;
  reorderLabel: (itemLabel: string) => string;
}> = ({ group, selectedId, onSelect, reorderHint, reorderLabel }) => {
  const { onReorder } = group;
  const commit = useCallback((ids: string[]) => onReorder?.(ids), [onReorder]);
  const { items, draggedId, onDragStart, onDragEnter, onDrop, onDragEnd, move } = useDragReorder(group.items, commit);
  const canReorder = !!onReorder && group.items.length > 1;
  const headingId = `list-detail-${group.id}`;

  return (
    <div
      role="group"
      aria-labelledby={group.heading ? headingId : undefined}
      data-testid={`list-group-${group.id}`}
      className={group.divided ? 'border-t border-slate-700/70 pt-4' : undefined}
    >
      {group.heading && (
        <div className="mb-1.5 px-2">
          <h4 id={headingId} className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">{group.heading}</h4>
          {group.hint && <p className="mt-0.5 text-[11px] leading-snug text-slate-500">{group.hint}</p>}
        </div>
      )}
      {items.length === 0 ? (
        group.empty && <div className="px-2 text-xs text-slate-400">{group.empty}</div>
      ) : (
        <ul className="space-y-0.5">
          {items.map((item) => {
            const selected = item.id === selectedId;
            return (
              <li
                key={item.id}
                data-testid={item.testId}
                draggable={canReorder}
                onDragStart={canReorder ? (e) => onDragStart(e, item.id) : undefined}
                onDragEnter={canReorder ? (e) => onDragEnter(e, item.id) : undefined}
                onDragOver={canReorder ? (e) => e.preventDefault() : undefined}
                onDrop={canReorder ? onDrop : undefined}
                onDragEnd={canReorder ? onDragEnd : undefined}
                className={`group/row flex items-center rounded-lg transition-colors ${
                  selected ? 'bg-slate-700/70' : 'hover:bg-slate-700/30'
                } ${draggedId === item.id ? 'opacity-40' : ''}`}
              >
                {canReorder && (
                  <button
                    type="button"
                    data-testid="list-detail-grip"
                    onKeyDown={(e) => {
                      if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
                      e.preventDefault();
                      move(item.id, e.key === 'ArrowUp' ? -1 : 1);
                    }}
                    title={reorderHint}
                    aria-label={reorderLabel(item.label)}
                    className="ml-0.5 shrink-0 cursor-grab rounded p-1 text-slate-500 opacity-60 transition-opacity hover:text-slate-300 focus:text-slate-300 focus:opacity-100 focus:outline-none focus:ring-1 focus:ring-blue-300 active:cursor-grabbing group-hover/row:opacity-100"
                  >
                    <GripVertical className="h-3.5 w-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => onSelect(item.id)}
                  aria-current={selected ? 'true' : undefined}
                  className={`flex min-w-0 flex-1 items-center gap-2.5 rounded-lg py-2 pr-2 text-left focus:outline-none focus-visible:ring-1 focus-visible:ring-blue-300 ${
                    canReorder ? 'pl-1' : 'pl-2.5'
                  }`}
                >
                  {item.icon !== undefined && (
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center text-slate-400" aria-hidden>{item.icon}</span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate text-sm ${selected ? 'font-medium text-slate-100' : 'text-slate-200'}`}>{item.title}</span>
                    {item.subtitle && <span className="block truncate text-xs text-slate-400">{item.subtitle}</span>}
                  </span>
                  {item.invalid && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-rose-400" aria-hidden />}
                  {item.badge}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
};

/**
 * The detail side's frame: a header row (icon, title, what kind of item this
 * is, and its actions — Remove) above the form, matching a settings card's.
 */
export const ListDetailPane: React.FC<{
  icon: React.ReactNode;
  title: React.ReactNode;
  /** A quiet chip beside the title naming the item's kind ("Web page"). */
  kind?: React.ReactNode;
  actions?: React.ReactNode;
  /** One plain line under the header: what this item does. */
  about?: React.ReactNode;
  testId?: string;
  children: React.ReactNode;
}> = ({ icon, title, kind, actions, about, testId, children }) => (
  <div data-testid={testId}>
    <div className="flex min-h-[52px] flex-wrap items-center gap-x-2 gap-y-1 border-b border-slate-700/70 px-5 py-2.5">
      <span className="flex shrink-0 items-center" aria-hidden>{icon}</span>
      <h3 className="min-w-0 truncate text-[15px] font-semibold text-slate-100">{title}</h3>
      {kind && (
        <span className="rounded-md bg-slate-700/60 px-1.5 py-0.5 text-[11px] font-medium text-slate-300">{kind}</span>
      )}
      {actions && <span className="ml-auto flex items-center gap-1">{actions}</span>}
    </div>
    <div className="space-y-4 px-5 py-4">
      {about && <p className="text-xs text-slate-400">{about}</p>}
      {children}
    </div>
  </div>
);

/**
 * The selected row of a {@link ListDetail}. Returns `[selectedId, select]`;
 * `selectedId` is always one of `ids` (or null when there are none). When the
 * selected row disappears — removed, or not saved — selection moves to the
 * row that took its place (the next one, or the new last one), so a removal
 * never leaves the detail side empty while rows remain.
 *
 * `select` may name an id the caller is adding in the same update; it takes
 * effect once that id is in `ids`.
 */
export function useListSelection(ids: readonly string[]): [string | null, (id: string) => void] {
  const [chosen, setChosen] = useState<string | null>(ids[0] ?? null);
  const lastIndex = useRef(0);
  const selected =
    chosen !== null && ids.includes(chosen)
      ? chosen
      : ids.length === 0 ? null : ids[Math.min(lastIndex.current, ids.length - 1)];

  // Where the selection sits, so a removal can fall back to that slot.
  useEffect(() => {
    if (selected !== null) lastIndex.current = ids.indexOf(selected);
  });

  return [selected, setChosen];
}
