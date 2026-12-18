/**
 * BusinessTile — one business figure, as a stat tile that is also the way
 * into the tab that lists what it counts.
 *
 * Label, figure, and a signed change vs the previous window whose colour is
 * direction × whether up is good (the Revenue tab's own tile contract). A
 * figure that cannot be answered yet shows its remedy instead of a change —
 * "Connect Stripe", "Track traffic", "Set up widget" — and the tile then
 * opens where the fix lives.
 *
 * Drawn through `Figure`, at either density: `page` for the project Overview
 * and the Server Dashboard's own strip (a stat tile — the figure big, the
 * change beside it, the small print under it), `card` for a Server Dashboard
 * project card (the figure and its change; the small print and a remedy the
 * card's SDK line already asks for are left to the hover text). A tile with
 * a trend draws it beside the figure: it is declared `wide` and has the room.
 */
import React from 'react';
import { formatDelta } from '@/lib/numberFormat';
import type { BusinessFigure, BusinessTarget } from './businessFigures';
import { Figure, FigureSkeleton, figureFrame, type FigureTone } from './Figure';
import { rowShares, tileStyle, useMeasuredRow } from './TileRow';

/** Which figures read "up is good"; open requests is the one where more is more work. */
const UP_IS_GOOD: Record<BusinessFigure['key'], boolean> = {
  revenue: true, mrr: true, users: true, activeUsers: true, traffic: true, requests: false,
};

export type BusinessDensity = 'page' | 'card';

export interface BusinessTileProps {
  figure: BusinessFigure;
  density: BusinessDensity;
  /** Open where the figure points (the tab that lists it, or its remedy's home); omitted, the tile is a plain figure. */
  onOpen?: (target: BusinessTarget) => void;
  /** A trend drawn with the figure (the traffic sparkline). */
  trend?: React.ReactNode;
  className?: string;
}

export const BusinessTile: React.FC<BusinessTileProps> = ({ figure, density, onOpen, trend, className }) => {
  const page = density === 'page';
  const delta = figure.delta;
  const direction = delta === null || delta === undefined || delta === 0 ? 'flat' : delta > 0 ? 'up' : 'down';
  const good = direction === 'flat' ? null : (direction === 'up') === UP_IS_GOOD[figure.key];
  const target: BusinessTarget = figure.remedy?.target ?? figure.target;
  const Tag = onOpen ? 'button' : 'div';

  // The note beside the figure: the remedy when it cannot be answered yet,
  // otherwise the change — coloured by whether this direction is good news.
  // A change against a window that had nothing in it (null) is no change
  // worth a mark beside the figure.
  const compared = delta !== undefined && delta !== null;
  // A card has room for the change and nothing else: the small print, and a
  // remedy the card's SDK line already asks for, are left to the hover text.
  const note = figure.remedy
    ? page ? <><span>{figure.remedy.label}</span><span aria-hidden="true"> →</span></> : undefined
    : compared ? formatDelta(delta) : undefined;
  const noteTone: FigureTone = figure.remedy ? 'accent' : !compared || good === null ? 'muted' : good ? 'good' : 'bad';
  const noteLabel = !figure.remedy && compared ? `Change vs previous period: ${formatDelta(delta)}` : undefined;

  const body = (
    <Figure
      label={page ? figure.label : figure.shortLabel}
      value={figure.value}
      density={density}
      note={note}
      noteTone={noteTone}
      noteLabel={noteLabel}
      hint={figure.hint}
    />
  );

  return (
    <Tag
      type={onOpen ? 'button' : undefined}
      onClick={onOpen ? () => onOpen(target) : undefined}
      title={[figure.title, !page && figure.hint, !page && figure.remedy?.label].filter(Boolean).join(' · ')}
      data-testid={`business-${figure.key}`}
      className={`block w-full h-full min-w-0 overflow-hidden text-left ${figureFrame(density, !!onOpen)} ${
        trend != null ? 'flex items-center gap-4' : ''
      } ${className ?? ''}`}
    >
      {trend != null ? (
        <>
          <div className="min-w-0 flex-1">{body}</div>
          {/* SHRINKABLE, and capped: a trend is context for the figure and
              gives way to it, rather than setting the tile's width from its
              date readout and painting over the tiles beside it. */}
          <div className="min-w-0 basis-1/2 max-w-[50%]">{trend}</div>
        </>
      ) : body}
    </Tag>
  );
};

/** The placeholders that keep a tile grid's height stable until the API answers. */
export const BusinessTileSkeleton: React.FC<{ density: BusinessDensity; className?: string }> = ({ density, className }) => (
  <FigureSkeleton density={density} className={className} />
);

export interface BusinessGridProps {
  /**
   * `pending` until the aggregate has answered (placeholders); `unavailable`
   * when it failed and nothing has ever arrived (dashes — an unknown, never a
   * claim); `answered` once it has (figures, or their remedies).
   */
  state: 'pending' | 'unavailable' | 'answered';
  figures: BusinessFigure[];
  /** The traffic trend, drawn in the Traffic tile. */
  sparkline?: React.ReactNode;
  density: BusinessDensity;
  onOpen?: BusinessTileProps['onOpen'];
  className?: string;
}

/**
 * The six business figures of one project (or one server), as tiles: on a
 * page, balanced rows that fill the width (`TileRow`); in a card, three
 * across, the traffic tile taking a last row of its own for its trend.
 */
export const BusinessGrid: React.FC<BusinessGridProps> = ({ state, figures, sparkline, density, onOpen, className }) => {
  const row = useMeasuredRow(16);
  const card = density === 'card';
  const ordered = card ? [...figures.filter((f) => f.key !== 'traffic'), ...figures.filter((f) => f.key === 'traffic')] : figures;
  /** Tile units: Traffic carries a trend beside its figure and needs two. */
  const units = (f: BusinessFigure) => (f.key === 'traffic' && sparkline != null ? 2 : 1);
  const shares = rowShares(ordered.map(units), row.width, 200, 16);
  const cardSpan = (key: BusinessFigure['key']) => (key === 'traffic' ? 'col-span-3' : key === 'requests' ? 'col-span-2' : '');

  const tile = (f: BusinessFigure) =>
    state === 'pending' ? (
      <BusinessTileSkeleton key={f.key} density={density} className={card ? cardSpan(f.key) : ''} />
    ) : (
      <BusinessTile
        key={f.key}
        figure={f}
        density={density}
        onOpen={onOpen}
        trend={f.key === 'traffic' ? sparkline : undefined}
        className={card ? cardSpan(f.key) : ''}
      />
    );

  if (card) {
    return (
      <div className={`grid grid-cols-3 gap-x-3 gap-y-2 ${className ?? ''}`} aria-busy={state === 'pending' || undefined}>
        {ordered.map(tile)}
      </div>
    );
  }
  return (
    <div ref={row.ref} style={row.style} className={className} aria-busy={state === 'pending' || undefined}>
      {ordered.map((f, i) => (
        <div key={f.key} style={tileStyle(units(f), shares[i]!, 16)}>{tile(f)}</div>
      ))}
    </div>
  );
};
