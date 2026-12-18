/**
 * The settings pages' layout kit — every settings page (server, project,
 * account) is built from the same three pieces, so every page reads alike:
 *
 *   PAGE            the page's column (width and padding);
 *   PageHeader      its title and the one line saying what the page is for
 *                   (none where the page says it itself), and at the right
 *                   the page's one primary action;
 *   SettingsSection a card: a header row with the section's title (and, at
 *                   the right, the one action that hands the section's work
 *                   to someone — the coding agent), then its body.
 *
 * Sections stack with a gap ({@link SECTIONS}); a card never draws a rule
 * against its neighbour, so a section that renders nothing leaves no trace.
 */
import React from 'react';

export const PAGE = 'max-w-4xl px-5 py-6 lg:px-10 lg:py-8';

/** A page built around a {@link ListDetail} — the rail takes a column, so the form needs the room back. */
export const PAGE_WIDE = 'max-w-6xl px-5 py-6 lg:px-10 lg:py-8';

/** The gap between a page's cards. */
export const SECTIONS = 'space-y-5';

export const PageHeader: React.FC<{ title: string; purpose: string; aside?: React.ReactNode }> = ({ title, purpose, aside }) => (
  <header className="mb-6 flex flex-wrap items-end gap-x-6 gap-y-3">
    <div className="min-w-0 flex-1">
      <h2 className="text-[22px] font-semibold tracking-tight text-slate-100">{title}</h2>
      {purpose && <p className="mt-1 text-sm text-slate-400">{purpose}</p>}
    </div>
    {aside}
  </header>
);

export const SettingsSection: React.FC<{
  /** Absent for the page's only card, which the page's own header already names. */
  title?: React.ReactNode;
  /** Beside the title, e.g. an "On" chip. */
  badge?: React.ReactNode;
  action?: React.ReactNode;
  testId?: string;
  children: React.ReactNode;
}> = ({ title, badge, action, testId, children }) => (
  <section className="rounded-xl border border-slate-700/70 bg-slate-800/50" data-testid={testId}>
    {(title || badge || action) && (
      <div className="flex min-h-[52px] flex-wrap items-center gap-x-2 gap-y-1 border-b border-slate-700/70 px-5 py-2.5">
        {title && <h3 className="text-[15px] font-semibold text-slate-100">{title}</h3>}
        {badge}
        {action && <span className="ml-auto">{action}</span>}
      </div>
    )}
    <div className="space-y-4 px-5 py-4">{children}</div>
  </section>
);
