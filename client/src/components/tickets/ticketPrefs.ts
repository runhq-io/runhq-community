/**
 * How each person last left a project's Tickets list — tab, grouping, sort,
 * narrowing, folded groups — kept per person, per project, on this device.
 *
 * The channel is not here: which todo channel is shown is the host's
 * selection (TabContent), shared with the rest of the shell.
 */
import { parseTicketCategory, type TicketCategory } from '@runhq/server-protocol';
import {
  isTicketGroupBy, isTicketView, VALID_SORTS,
  type SortMode, type TicketGroupBy, type TicketView,
} from '@runhq/ui';

export interface TicketPrefs {
  view: TicketView;
  groupBy: TicketGroupBy;
  sort: SortMode;
  /** A ticket creator key (`member:<id>`, `public`, `automation`), or null for anyone. */
  creator: string | null;
  agent: 'assigned' | 'unassigned' | null;
  /** A widget ticket category, or null for any. */
  category: TicketCategory | null;
  /** Group keys folded shut, per view: "Live on production" folded in Closed stays open in a search. */
  collapsed: Partial<Record<TicketView, string[]>>;
}

export const DEFAULT_TICKET_PREFS: TicketPrefs = {
  view: 'open',
  groupBy: 'stage',
  sort: 'created',
  creator: null,
  agent: null,
  category: null,
  collapsed: {},
};

const key = (userId: string | undefined, projectId: string) => `runhq:tickets:${userId ?? 'anon'}:${projectId}`;

export function loadTicketPrefs(userId: string | undefined, projectId: string): TicketPrefs {
  try {
    const raw = localStorage.getItem(key(userId, projectId));
    if (!raw) return DEFAULT_TICKET_PREFS;
    const p = JSON.parse(raw) as Partial<Record<keyof TicketPrefs, unknown>>;
    const collapsed: TicketPrefs['collapsed'] = {};
    if (p.collapsed && typeof p.collapsed === 'object') {
      for (const [view, keys] of Object.entries(p.collapsed as Record<string, unknown>)) {
        if (isTicketView(view) && Array.isArray(keys)) collapsed[view] = keys.filter((k): k is string => typeof k === 'string');
      }
    }
    return {
      view: isTicketView(p.view) ? p.view : DEFAULT_TICKET_PREFS.view,
      groupBy: isTicketGroupBy(p.groupBy) ? p.groupBy : DEFAULT_TICKET_PREFS.groupBy,
      sort: (VALID_SORTS as readonly unknown[]).includes(p.sort) ? (p.sort as SortMode) : DEFAULT_TICKET_PREFS.sort,
      creator: typeof p.creator === 'string' ? p.creator : null,
      agent: p.agent === 'assigned' || p.agent === 'unassigned' ? p.agent : null,
      category: parseTicketCategory(p.category),
      collapsed,
    };
  } catch {
    return DEFAULT_TICKET_PREFS;
  }
}

export function saveTicketPrefs(userId: string | undefined, projectId: string, prefs: TicketPrefs): void {
  try {
    localStorage.setItem(key(userId, projectId), JSON.stringify(prefs));
  } catch {
    // Storage full or blocked: the list still works, it just forgets.
  }
}
