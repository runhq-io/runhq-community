/**
 * Each node type's accent, as a theme-aware fill class (the palette re-points
 * every family per theme — client/tailwind.config.js). The canvas reads by
 * node type: the accent is the dot in a node's header and the swatch beside
 * the type in the palette, menus and path lists. Nodes themselves stay
 * neutral cards so the graph reads calm in every theme.
 */
export const NODE_DOT = {
  trigger: 'bg-orange-300',
  terminal: 'bg-emerald-300',
  http: 'bg-amber-300',
  file: 'bg-violet-300',
  chat: 'bg-rose-300',
  worktree: 'bg-purple-500',
  'live-coder': 'bg-teal-300',
  end: 'bg-slate-400',
} as const;

export type NodeColorKey = keyof typeof NODE_DOT;

/** Legacy types still found in persisted graphs (removed from the palette). */
export const LEGACY_NODE_DOT = {
  agent: 'bg-pink-400',
  router: 'bg-purple-300',
} as const;

/** The accent class for any node type, legacy included; none for an unknown or deleted one. */
export function nodeDotClass(type: string | null | undefined): string {
  if (!type) return 'bg-transparent';
  return (NODE_DOT as Record<string, string>)[type] ?? (LEGACY_NODE_DOT as Record<string, string>)[type] ?? 'bg-slate-500';
}
