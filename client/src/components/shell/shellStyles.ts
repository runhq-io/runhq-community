/**
 * The shell's own look, in one place — the rows of the left panes, the small
 * group labels over them, and the dropdown menus every shell control opens
 * (account, server, project switcher, a row's or a tab's context menu).
 *
 * Written in dark-theme terms, as the whole app is (tailwind.config.js): the
 * light themes mirror every scale, so the same classes read right in all three.
 */

/**
 * A pane row's look when it is the selected one: a quiet fill and an accent
 * edge, the way every rail in the app marks where you are (a solid accent bar
 * shouted louder than anything on the page). `muted` is the SECOND selection
 * in one column: two full-strength marks read as two selections rather than
 * as a foreground and what is behind it, so the one behind keeps a fainter
 * mark, without the edge.
 */
export const activeRowClass = (muted = false): string =>
  muted
    ? 'bg-slate-700/40 text-slate-200'
    : 'bg-slate-700/80 font-medium text-slate-100 shadow-[inset_2px_0_0_rgb(var(--blue-300))]';

/** A pane row that is not the selected one. */
export const IDLE_ROW_CLASS = 'text-slate-300 hover:bg-slate-700/50 hover:text-slate-100';

/** The label over a group of pane rows ("My App", "Account"): small, but in plain case. */
export const GROUP_LABEL_CLASS = 'text-xs font-semibold text-slate-400';

/** A dropdown's card. Callers add their own position and width. */
export const MENU_SURFACE = 'rounded-xl border border-slate-700 bg-slate-800 py-1 shadow-xl shadow-black/30';

/** One row of a dropdown. */
export const MENU_ITEM =
  'w-full flex items-center gap-2.5 px-3 py-1.5 text-[13px] text-slate-200 text-left transition-colors hover:bg-slate-700/60 hover:text-slate-100 disabled:opacity-50 disabled:hover:bg-transparent';

/** The destructive row of a dropdown (Leave server, Delete chat). */
export const MENU_ITEM_DANGER =
  'w-full flex items-center gap-2.5 px-3 py-1.5 text-[13px] text-red-300 text-left transition-colors hover:bg-red-500/10';

/** A dropdown row's icon. */
export const MENU_ICON = 'w-4 h-4 shrink-0 text-slate-400';

/** The hairline between a dropdown's groups. */
export const MENU_DIVIDER = 'my-1 border-t border-slate-700';

/**
 * The fill and ink of every notification count pill — the tool rows' waiting
 * badge, the server rail and switcher, the bell, the dashboard's unread.
 *
 * Step 500, not the 300 the app draws text and buttons with: a 300 red is
 * light enough to read as pink, and a counter's colour has to say "red" at a
 * glance. Dark ink rather than white, because it is the pairing that passes
 * contrast here (5.1:1 on the dark theme's red-500; white manages 3.5) and
 * the one the light themes mirror correctly.
 */
export const COUNT_PILL_TONE = 'bg-red-500 text-slate-950';
