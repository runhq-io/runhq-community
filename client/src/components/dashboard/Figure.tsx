/**
 * Figure — one labelled number on a dashboard, and the tile it sits in.
 *
 * Every dashboard draws its numbers through this: the project Overview's
 * tiles, the Server Dashboard's strip and its project cards, the Account
 * Dashboard's totals and server cards. One shape is what lets a business
 * figure, a work figure and a server's total sit side by side and read as
 * the same kind of thing.
 *
 * Two densities, as everywhere on the dashboards (`DashboardDensity`):
 *  - `page` — a stat tile of its own: the label, a big figure, and a short
 *    NOTE beside it in a status colour (a change, "1 needs help", "Set up
 *    widget →"), with any small print under it. The CRM Overview's tiles.
 *  - `card` — a figure inside someone else's card (a project on the Server
 *    Dashboard, a server on the Account Dashboard): no frame of its own, a
 *    smaller figure, the note beside it.
 *
 * The frame is separate (`figureFrame`) because the element that carries it
 * differs: a figure that opens a tool is a `<button>`, a plain total is a
 * `<div>`, and the tile's own test hooks and hover text live on that element.
 */
import React from 'react';
import type { DashboardDensity } from './cardContext';

/** What a note's colour says. `muted` is small print; the rest are statuses. */
export type FigureTone = 'muted' | 'good' | 'bad' | 'warn' | 'accent';

const TONE: Record<FigureTone, string> = {
  muted: 'text-slate-400',
  good: 'text-emerald-300',
  bad: 'text-rose-300',
  warn: 'text-amber-300',
  accent: 'text-blue-300',
};

/**
 * The tile's frame. At `page` density a figure is a card of its own; at
 * `card` density it sits inside one already, and a border each would turn a
 * card's figures into a wall of boxes — hover alone answers "is this a link".
 */
export function figureFrame(density: DashboardDensity, interactive: boolean): string {
  if (density === 'page') {
    return `rounded-xl border border-slate-700/70 bg-slate-800/50 px-5 py-4 ${
      interactive ? 'transition-colors hover:border-slate-600 hover:bg-slate-800/80' : ''
    }`;
  }
  return `rounded-lg px-2 py-1.5 -mx-2 ${interactive ? 'transition-colors hover:bg-slate-700/40' : ''}`;
}

export interface FigureProps {
  label: string;
  /** The figure, already formatted. */
  value: string;
  density: DashboardDensity;
  /** Beside the value: a change, a count that needs someone, a remedy. */
  note?: React.ReactNode;
  noteTone?: FigureTone;
  /** An accessible name for the note, when its text alone is a bare symbol ("+20.7%"). */
  noteLabel?: string;
  /** Under the value, in small print — `page` density only. */
  hint?: string;
}

/**
 * The label, the value and its note — frameless; the caller supplies the
 * frame. The label is its own element inside a row of its own, so the label
 * and the value share a parent (what a test, or a screen reader walking the
 * tile, reads as one figure).
 */
export const Figure: React.FC<FigureProps> = ({ label, value, density, note, noteTone = 'muted', noteLabel, hint }) => {
  const page = density === 'page';
  return (
    <div className="min-w-0">
      <div className={`flex min-w-0 items-center ${page ? 'text-sm' : 'text-xs'} text-slate-400`}>
        <span className="truncate">{label}</span>
      </div>
      <div className={`flex min-w-0 items-baseline ${page ? 'mt-2 gap-2.5' : 'mt-0.5 gap-1.5'}`}>
        <span
          className={`min-w-0 shrink-0 truncate font-semibold tabular-nums text-slate-100 ${
            page ? 'text-[28px] leading-none tracking-tight' : 'text-base leading-6'
          }`}
        >
          {value}
        </span>
        {note != null && note !== false && (
          <span className={`min-w-0 truncate text-xs ${TONE[noteTone]}`} aria-label={noteLabel}>
            {note}
          </span>
        )}
      </div>
      {page && hint && <p className="mt-2 truncate text-xs text-slate-400">{hint}</p>}
    </div>
  );
};

/** The placeholder that keeps a tile's size until its figure has answered. */
export const FigureSkeleton: React.FC<{ density: DashboardDensity; className?: string }> = ({ density, className }) => (
  <div aria-busy="true" className={`h-full ${figureFrame(density, false)} ${className ?? ''}`}>
    <div className={`${density === 'page' ? 'h-4 w-20' : 'h-3 w-12'} rounded bg-slate-700/60 animate-pulse`} />
    <div className={`${density === 'page' ? 'mt-3 h-7 w-16' : 'mt-1.5 h-5 w-10'} rounded bg-slate-700/50 animate-pulse`} />
  </div>
);
