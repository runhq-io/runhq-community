/**
 * A figure that is also the way into the tool that lists it.
 *
 * Extracted from Overview so the per-tool dashboard cards
 * (`client/src/tools/dashboardCards.tsx`) can use it without importing the
 * surface that renders them, which would be a cycle.
 *
 * Its frame is `BusinessTile`'s (`figureFrame`), tile for tile, because the
 * two sit in ONE grid: a work figure and a business figure beside it must
 * read as the same kind of thing, or the grid looks like two grids that
 * happened to collide.
 */
import React from 'react';
import type { DashboardDensity } from './cardContext';
import { figureFrame } from './Figure';

export function FigureLink({
  onClick,
  title,
  density = 'page',
  children,
}: {
  onClick: () => void;
  title: string;
  density?: DashboardDensity;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      className={`block w-full h-full min-w-0 overflow-hidden text-left ${figureFrame(density, true)}`}
    >
      {children}
    </button>
  );
}
