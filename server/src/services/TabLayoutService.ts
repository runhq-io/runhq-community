import { randomUUID } from 'node:crypto';
import type { Database } from 'better-sqlite3';

/**
 * Persisted navbar tab layout for a single (server, project, user) scope.
 */
export interface TabLayout {
  openTabs: string[];
  activeTab: string;
  /**
   * The client's pane selection, stored and returned OPAQUELY.
   *
   * Deliberately unvalidated, for the same reason `LEGACY_TAB_ALIASES` below is
   * not an allowlist: the client owns this vocabulary and re-validates it on
   * read. A shape check here would drop a newer client's selection kind and
   * silently reset the user's pane — the exact class of regression that note
   * describes, one level up.
   */
  selection?: unknown;
  /**
   * Which tabs the client's channel pane shows as rows of their own (the
   * rest sit behind its Workspace row). Same hygiene as `openTabs` — alias,
   * dedupe, drop junk, never an allowlist — but no default: an absent or
   * empty set stays absent and the client applies its own defaults, so a
   * layout written by an older client is never given pins it did not choose.
   */
  pinnedTabs?: string[];
  /**
   * Which tabs the client's top-bar strip shows, in the user's order. Same
   * hygiene and same no-default rule as `pinnedTabs`.
   */
  stripTabs?: string[];
  /**
   * `true` when `stripTabs` is the user's own arrangement. The client reads a
   * strip only beside it (an unmarked one is the defaults it was written
   * from — see `PaneLayoutWire.stripArranged`), so it travels WITH the strip:
   * carried over together when a client sends no strip, replaced together
   * when one does, and dropped when there is no strip to vouch for.
   */
  stripArranged?: boolean;
  /**
   * The DASHBOARD CARDS in the user's order, for every dashboard of this
   * project. Per viewer, same hygiene as the tab lists above — dedupe, drop
   * junk, never an allowlist — and no default.
   *
   * These are CARD ids (`todo:open` — a tool id, a colon, the tool's own key
   * for the card), not tool ids, so `LEGACY_TAB_ALIASES` must NOT be applied
   * to them either: a card of the retired `pulls` tool would be rewritten
   * into a `commits:…` card that no tool declares, and the user's
   * arrangement would quietly lose it. The list is an ORDER, not the set of
   * cards shown — that follows from which TOOLS are enabled — so the client
   * is free to keep an id here whose card is currently hidden.
   */
  dashboardCards?: string[];
}

/**
 * Retired tab ids → the live tab they were folded into. This is the ONLY piece
 * of client-vocabulary knowledge this layer keeps, and it only ever REWRITES an
 * id, never drops one. `pulls` (the old "Pull Requests" tab) is now a sub-tab of
 * the unified "Git" tab, whose stable internal id is `commits`.
 *
 * Deliberately NOT an allowlist. This service persists the client's per-user
 * navbar layout as opaque UI state; it must stay forward-compatible with tab
 * ids it has never heard of. The canonical tool registry is the shared catalog
 * (`TOOL_IDS` in `packages/protocol/src/tools/`), and the client re-sanitizes
 * every layout against it on hydrate — so an id this layer doesn't recognise
 * is harmless (it
 * simply won't render), whereas DROPPING a valid-but-newer id here permanently
 * destroys the user's tab the moment they reload. A hardcoded allowlist that
 * drifted out of sync did exactly that to `members` and `deploy`; removing the
 * allowlist makes that class of regression structurally impossible.
 */
const LEGACY_TAB_ALIASES: Record<string, string> = {
  pulls: 'commits',
};

/** Migrate a retired tab id to its live id; pass everything else through. */
function resolveTab(id: string): string {
  return LEGACY_TAB_ALIASES[id] ?? id;
}

// Mirrors the catalog's `DEFAULT_TOOL` (Overview) — only ever used when a
// stored layout has nothing usable left after hygiene.
const DEFAULT_LAYOUT: TabLayout = { openTabs: ['overview'], activeTab: 'overview' };

/**
 * Structural hygiene for a list of tab ids: migrate retired ids, drop
 * non-string / empty entries, dedupe in first-seen order. Never an allowlist.
 */
function cleanTabIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const tab = resolveTab(entry);
    if (!tab || seen.has(tab)) continue;
    seen.add(tab);
    out.push(tab);
  }
  return out;
}

/** Two id lists, equal entry for entry. */
function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

/**
 * Structural hygiene for a list of ids from a vocabulary that is NOT the tab
 * vocabulary — the CARD ids of `dashboardCards`: drop non-string / empty
 * entries, dedupe in first-seen order, and nothing else.
 *
 * Deliberately NOT `cleanTabIds`. A card id is not a tab id, so the
 * retired-TAB alias table has no business rewriting one: the card `pulls:x`
 * of some tool would come back as `commits:x` and point at nothing the client
 * can find (see the note on `TabLayout.dashboardCards`). The
 * ids stay OPAQUE here for the same reason the tab ids are not allowlisted:
 * the client owns both vocabularies and re-validates on read, so an id this
 * layer has never heard of is harmless, while dropping or rewriting a
 * valid-but-newer one destroys the user's arrangement on the next reload.
 */
function cleanOpaqueIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out;
}

/**
 * Persists a per-user, per-project navbar tab layout. Backed by the
 * `project_tab_layouts` table; one row per (serverId, projectId, userId),
 * upserted on the unique key.
 */
export class TabLayoutService {
  constructor(private readonly sqlite: Database) {}

  /**
   * Returns the saved layout for the scope, or null when none exists.
   */
  get(serverId: string, projectId: string, userId: string): TabLayout | null {
    const row = this.sqlite
      .prepare(
        `SELECT layout FROM project_tab_layouts WHERE server_id = ? AND project_id = ? AND user_id = ?`,
      )
      .get(serverId, projectId, userId) as { layout: string } | undefined;
    if (!row) return null;
    return this.parse(row.layout);
  }

  /**
   * Every layout this user has saved on this server, keyed by project id.
   *
   * One query, because the caller needs them all at once: a dashboard that
   * draws a card per project has to know which TOOLS each project has
   * enabled (the layout's `stripTabs`) and in which order that project's
   * cards go, for projects the user has never selected this session. Reading
   * them one `get()` at a time would be a round trip per project on first
   * paint.
   *
   * A corrupt row is SKIPPED rather than thrown on, exactly as `get` returns
   * null for one: one unreadable layout must not cost the caller the other
   * ninety-nine.
   */
  listForUser(serverId: string, userId: string): Record<string, TabLayout> {
    const rows = this.sqlite
      .prepare(
        `SELECT project_id, layout FROM project_tab_layouts WHERE server_id = ? AND user_id = ?`,
      )
      .all(serverId, userId) as { project_id: string; layout: string }[];
    const out: Record<string, TabLayout> = {};
    for (const row of rows) {
      const layout = this.parse(row.layout);
      if (layout) out[row.project_id] = layout;
    }
    return out;
  }

  /**
   * Sanitizes and upserts the layout for the scope. Returns the layout exactly
   * as persisted (after sanitizing).
   */
  put(serverId: string, projectId: string, userId: string, layout: TabLayout): TabLayout {
    // The row is replaced whole, so a list the client did not send (an
    // older client, still open after a deploy, that has never heard of the
    // field) is carried over from what is stored rather than erased. A list
    // the client sends — even one that sanitizes to nothing — is its own
    // statement and replaces the stored one.
    const existing = this.get(serverId, projectId, userId);
    const merged: TabLayout = {
      ...layout,
      ...(layout.pinnedTabs === undefined && existing?.pinnedTabs ? { pinnedTabs: existing.pinnedTabs } : {}),
      // The strip and its mark are one statement (see `TabLayout.stripArranged`).
      ...(layout.stripTabs === undefined && existing?.stripTabs
        ? { stripTabs: existing.stripTabs, stripArranged: existing.stripArranged }
        : {}),
      // The mark vouches for a LIST, so the very list it vouches for, sent back
      // unmarked — an older client re-saving the strip it hydrated — keeps it.
      ...(layout.stripTabs !== undefined && layout.stripArranged === undefined && existing?.stripArranged === true
        && sameIds(cleanTabIds(layout.stripTabs), existing.stripTabs ?? [])
        ? { stripArranged: true }
        : {}),
      ...(layout.dashboardCards === undefined && existing?.dashboardCards ? { dashboardCards: existing.dashboardCards } : {}),
    };
    const sanitized = this.sanitize(merged);
    const now = Date.now();
    this.sqlite
      .prepare(
        `INSERT INTO project_tab_layouts (id, server_id, project_id, user_id, layout, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(server_id, project_id, user_id)
         DO UPDATE SET layout = excluded.layout, updated_at = excluded.updated_at`,
      )
      .run(randomUUID(), serverId, projectId, userId, JSON.stringify(sanitized), now, now);
    return sanitized;
  }

  /**
   * Structural hygiene only — NOT vocabulary gatekeeping (see the note on
   * `LEGACY_TAB_ALIASES`):
   *  - migrate retired ids to their live id (never drop a valid-but-unknown id),
   *  - drop non-string / empty entries and dedupe (first-seen order),
   *  - fall back to the default layout when nothing usable remains,
   *  - clamp activeTab to a member of openTabs.
   */
  private sanitize(layout: TabLayout): TabLayout {
    // `selection`, `pinnedTabs`, `stripTabs` and `dashboardCards` are
    // carried through BOTH return paths below.
    // `selection` is the field the client actually navigates from, and the
    // three lists are the user's own arrangement of the pane, the strip and
    // their dashboard cards; losing any on the empty-openTabs path would
    // silently reset them.
    const pinnedTabs = cleanTabIds(layout.pinnedTabs);
    const stripTabs = cleanTabIds(layout.stripTabs);
    // Card ids: no alias rewrite (see `cleanOpaqueIds`).
    const dashboardCards = cleanOpaqueIds(layout.dashboardCards);
    const withExtras = (base: TabLayout): TabLayout => ({
      ...base,
      ...(layout.selection === undefined ? {} : { selection: layout.selection }),
      ...(pinnedTabs.length === 0 ? {} : { pinnedTabs }),
      ...(stripTabs.length === 0 ? {} : { stripTabs }),
      ...(stripTabs.length > 0 && layout.stripArranged === true ? { stripArranged: true } : {}),
      ...(dashboardCards.length === 0 ? {} : { dashboardCards }),
    });

    const openTabs = cleanTabIds(layout.openTabs);
    if (openTabs.length === 0) {
      return withExtras({
        openTabs: [...DEFAULT_LAYOUT.openTabs],
        activeTab: DEFAULT_LAYOUT.activeTab,
      });
    }
    const resolvedActive = typeof layout.activeTab === 'string' ? resolveTab(layout.activeTab) : '';
    const activeTab = openTabs.includes(resolvedActive) ? resolvedActive : openTabs[0];
    return withExtras({ openTabs, activeTab });
  }

  private parse(raw: string): TabLayout | null {
    try {
      const parsed = JSON.parse(raw) as TabLayout;
      const base: TabLayout = { openTabs: parsed.openTabs, activeTab: parsed.activeTab };
      return {
        ...base,
        ...(parsed.selection === undefined ? {} : { selection: parsed.selection }),
        ...(Array.isArray(parsed.pinnedTabs) ? { pinnedTabs: parsed.pinnedTabs } : {}),
        ...(Array.isArray(parsed.stripTabs) ? { stripTabs: parsed.stripTabs } : {}),
        ...(parsed.stripArranged === true ? { stripArranged: true } : {}),
        ...(Array.isArray(parsed.dashboardCards) ? { dashboardCards: parsed.dashboardCards } : {}),
      };
    } catch {
      // Corrupt JSON in the stored layout column — treat as "no saved layout"
      // rather than throwing and 500-ing the request.
      return null;
    }
  }
}
