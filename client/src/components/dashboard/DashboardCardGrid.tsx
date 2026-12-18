/**
 * DashboardCardGrid — a project's dashboard, as the cards its enabled tools
 * declare, in the order that project's owner arranged them.
 *
 * One grid, not two. The project Overview used to draw a fixed row of six
 * business tiles, then a row of four work tiles, then two list panels, each
 * hardcoded; a card could not move between them and a tool could not add or
 * remove one. Here a card is a card in one list, in the user's order: on a
 * page, runs of figures are laid out as balanced tile rows and runs of
 * panels side by side (see `bandsOf`); in a project card, three figures
 * abreast.
 *
 * Rendered by both dashboards, which is what keeps them honest with each
 * other — a project's card on the Server Dashboard and the project's own
 * Overview read from the same catalog, the same context and the same saved
 * order, so they can never disagree about what the project has.
 *
 * Dragging is the `page` surface's. A card on the Server Dashboard is a few
 * millimetres of a card inside a grid that is itself draggable, and nesting a
 * second drag there would fight the first for every dragover; the order is
 * the project's own, so it is set on the project's page.
 */
import React, { useCallback, useMemo } from 'react';
import { GripVertical } from 'lucide-react';
import {
  visibleDashboardCards,
  type ToolDashboardCardEntry, type ToolDashboardCardId, type ToolDashboardSurface, type ToolId,
} from '@runhq/ui';
import { useDragReorder } from '@/hooks/useDragReorder';
import { TOOL_DASHBOARD_CARDS } from '@/tools/dashboardCards';
import { bandBreak, rowShares, tileStyle, useMeasuredRow } from './TileRow';
import type { ToolDashboardContext } from './cardContext';

/**
 * Inside a project card (`card` density) the cards are one three-column grid:
 * a metric is a cell, a `wide` card two. No panel declares the `server`
 * surface — a panel would be the whole width of a project card.
 */
const CARD_SPAN = { metric: 'col-span-1', wide: 'col-span-2', panel: 'col-span-3' } as const;

/** Tile units per declared size, on a page. */
const UNITS = { metric: 1, wide: 2, panel: 1 } as const;

/** The gap between a page's tiles and between its bands, in px (matches `gap-4`/`space-y-4`). */
const PAGE_GAP = 16;

/** A figure tile's narrowest; a row holds as many as fit, then balances. */
const FIGURE_MIN_WIDTH = 200;

/**
 * The cards this surface shows for this project, in the user's order — the
 * shared rule (`@runhq/ui`), which the app's Overview reads too. Re-exported
 * for the surfaces' own tests.
 */
export { visibleDashboardCards };

export interface DashboardCardGridProps {
  surface: ToolDashboardSurface;
  /** The tools this user has enabled for this project — `enabledTools(stripTabs)`. */
  enabled: readonly ToolId[];
  /** The user's saved card order; empty when they have arranged none. */
  savedOrder: readonly string[];
  ctx: ToolDashboardContext;
  /**
   * Commit a new order. Omitted, the grid is not draggable — which is the
   * Server Dashboard's case, and also anyone's before their layout has
   * hydrated (committing then would persist the default order as a choice).
   */
  onReorder?: (orderedCardIds: string[]) => void;
  className?: string;
  'aria-label'?: string;
}

/** A card that has something to say, with what it says. */
interface DrawnCard {
  entry: ToolDashboardCardEntry;
  body: React.ReactNode;
}

/**
 * A page's cards as BANDS: each unbroken run of figures in the user's order
 * is a band of balanced tile rows, each run of panels a band of half-page
 * panels. Bands, rather than one grid of cells, because the sizes do not
 * tile: seven figures and two panels in a six-column grid left one figure and
 * one panel sharing a ragged row, and the second panel alone under them.
 *
 * The bands are a LAYOUT, not containers: every card stays a direct child of
 * the one list, in the user's order, with a zero-height line break where a
 * run ends. A card dragged across a band boundary is therefore moved, never
 * remounted — a remounted drag source loses its dragend, and the drag with it.
 */
function bandsOf(cards: DrawnCard[]): DrawnCard[][] {
  const bands: DrawnCard[][] = [];
  for (const card of cards) {
    const last = bands[bands.length - 1];
    if (last && (last[0]!.entry.spec.size === 'panel') === (card.entry.spec.size === 'panel')) last.push(card);
    else bands.push([card]);
  }
  return bands;
}

/** Narrower than this, panels stack rather than pair. */
const PANELS_PAIR_FROM = 720;

export const DashboardCardGrid: React.FC<DashboardCardGridProps> = ({
  surface, enabled, savedOrder, ctx, onReorder, className, 'aria-label': ariaLabel,
}) => {
  const cards = useMemo(
    () => visibleDashboardCards(surface, enabled, savedOrder),
    [surface, enabled, savedOrder],
  );

  // `useDragReorder` is shared with the channel pane, the Server Dashboard's
  // project grid and server settings, so every list in the product reorders
  // the same way — and its `move` gives the keyboard the same operation the
  // mouse gets, which is the only accessible path a drag has.
  const commit = useCallback((orderedIds: string[]) => onReorder?.(orderedIds), [onReorder]);
  const drag = useDragReorder(cards, commit);
  const draggable = onReorder !== undefined;
  const ordered = draggable ? drag.items : cards;

  // A card that decides it has nothing to say (a business figure the wording
  // did not produce) renders nothing — and must not leave a hole where a
  // cell used to be, nor count towards a row's share of the width.
  const drawn: DrawnCard[] = ordered
    .map((entry) => ({ entry, body: TOOL_DASHBOARD_CARDS[entry.id as ToolDashboardCardId](ctx) }))
    .filter((card) => card.body !== null && card.body !== undefined);

  // Measured before the early return: hooks run on every render.
  const row = useMeasuredRow(PAGE_GAP);

  if (drawn.length === 0) return null;

  /**
   * One card's cell. The test hook is on BOTH paths: a surface that cannot be
   * dragged (the Server Dashboard's project cards, and the Overview before its
   * layout has hydrated) still has an order worth asserting.
   */
  const cell = ({ entry, body }: DrawnCard, style?: React.CSSProperties, spanClass = '') => {
    if (!draggable) {
      return (
        <div key={entry.id} data-testid={`dashboard-card-${entry.id}`} style={style} className={`${spanClass} min-w-0`}>
          {body}
        </div>
      );
    }
    return (
      <div
        key={entry.id}
        data-testid={`dashboard-card-${entry.id}`}
        draggable
        onDragStart={(e) => drag.onDragStart(e, entry.id)}
        onDragEnter={(e) => drag.onDragEnter(e, entry.id)}
        onDragOver={(e) => e.preventDefault()}
        onDrop={drag.onDrop}
        onDragEnd={drag.onDragEnd}
        style={style}
        className={`group relative ${spanClass} min-w-0 rounded-xl transition-opacity ${
          drag.draggedId === entry.id ? 'opacity-40' : ''
        }`}
      >
        {body}
        {/* The handle is decoration for the mouse — the whole card is the
            drag source — and the real control for the keyboard: ← / →
            move the card one place, which is `move` under another name. */}
        <button
          type="button"
          aria-label={`Move ${entry.spec.title} card`}
          title={`Drag to move · ← → to reorder`}
          onKeyDown={(e) => {
            if (e.key === 'ArrowLeft') { e.preventDefault(); drag.move(entry.id, -1); }
            if (e.key === 'ArrowRight') { e.preventDefault(); drag.move(entry.id, 1); }
          }}
          className="absolute top-1.5 right-1.5 p-1 rounded-md text-slate-500 opacity-0 group-hover:opacity-100 focus:opacity-100 hover:text-slate-300 focus:outline-none focus:ring-1 focus:ring-blue-300 cursor-grab active:cursor-grabbing"
        >
          <GripVertical className="w-3.5 h-3.5" aria-hidden />
        </button>
      </div>
    );
  };

  if (ctx.density === 'card') {
    return (
      <div className={`grid grid-cols-3 items-stretch gap-x-3 gap-y-2 ${className ?? ''}`} aria-label={ariaLabel}>
        {drawn.map((card) => cell(card, undefined, CARD_SPAN[card.entry.spec.size]))}
      </div>
    );
  }

  const bands = bandsOf(drawn);
  return (
    <div ref={row.ref} style={row.style} className={className} aria-label={ariaLabel}>
      {bands.flatMap((band, i) => {
        const isPanels = band[0]!.entry.spec.size === 'panel';
        const spans = band.map((card) => UNITS[card.entry.spec.size]);
        const shares = rowShares(spans, row.width, FIGURE_MIN_WIDTH, PAGE_GAP);
        const pairs = row.width >= PANELS_PAIR_FROM;
        const cells = band.map((card, j) => {
          if (!isPanels) return cell(card, tileStyle(spans[j]!, shares[j]!, PAGE_GAP));
          // Panels pair up, half the page each; a run of one — or the odd
          // one out — takes the row rather than leaving half of it empty.
          const alone = !pairs || (j === band.length - 1 && band.length % 2 === 1);
          return cell(card, tileStyle(1, alone ? 1 : 2, PAGE_GAP));
        });
        return i === 0 ? cells : [<div key={`band-${i}`} aria-hidden style={bandBreak(PAGE_GAP)} />, ...cells];
      })}
    </div>
  );
};
