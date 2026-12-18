/**
 * The full-width strip above the app — the one look every app-wide banner
 * (workspace health, account credit) shares. One shows at a time: a banner
 * steps aside while another is up.
 *
 * It takes its own row at the top of the app (App.tsx's banner row), above the
 * page, which gets the height that is left: it never floats over the shell. (It
 * used to be `fixed` under the title bar, covering the rail's Home square and
 * the server header while it was up.)
 */
import type React from 'react';

export type AppBannerTone = 'info' | 'warn' | 'bad';

/** A calm tint of the status colour, its ink a step darker or lighter — readable in every theme. */
const TONES: Record<AppBannerTone, string> = {
  info: 'border-sky-800/70 bg-sky-950 text-sky-100',
  warn: 'border-amber-800/70 bg-amber-950 text-amber-100',
  bad: 'border-rose-800/70 bg-rose-950 text-rose-100',
};

/** The strip's verb: outlined in the banner's own ink. */
export const APP_BANNER_ACTION =
  'shrink-0 rounded-md px-2.5 py-0.5 text-xs font-semibold ring-1 ring-inset ring-current opacity-80 transition-opacity hover:opacity-100';

/** The full-width strip above the app, in the app's banner row, sliding in from the top. */
export function AppBanner({ role, tone, children }: { role: 'alert' | 'status'; tone: AppBannerTone; children: React.ReactNode }) {
  return (
    <div
      role={role}
      data-testid="app-banner"
      className={`flex shrink-0 animate-[auto-heal-banner-slide-in_0.2s_ease-out] flex-wrap items-center justify-center gap-x-3 gap-y-1 border-b px-4 py-2 text-center text-sm font-medium ${TONES[tone]}`}
    >
      {children}
    </div>
  );
}
