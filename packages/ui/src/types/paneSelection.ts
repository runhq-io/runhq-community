import { DEFAULT_STRIP_TOOLS, DEFAULT_TOOL, legacyPinnedTools, resolveDashboardCardId, isOfferedTool, isToolId, resolveToolId, retiredToolSection, type ToolId } from '../tools';

/**
 * What a project's channel pane currently has selected.
 *
 * Two kinds:
 *  - `tab` — one of the project's TOOLS is on screen (the common case).
 *  - `library` — the TOOL LIBRARY is on screen: the page that lists every
 *    tool, which are enabled here and which are available to add. It is a
 *    page rather than a menu because the catalog is built to grow, and it is
 *    a SELECTION rather than a tool of its own because nobody should be able
 *    to give the library a tab or hide it.
 *
 * Chat used to be a third kind (`{ kind: 'chat', channelId }`) — a room
 * selected in the pane replaced the workspace — but chat is not a page any
 * more: it lives in the chat dock beside whatever is open (`chatDockStore`).
 */
export type PaneSelection =
  | { kind: 'tab'; tab: ToolId }
  | { kind: 'library' };

/** The selection kind that names a TOOL — what the strip's tabs always are. */
export type ToolSelection = Extract<PaneSelection, { kind: 'tab' }>;

export const DEFAULT_SELECTION: PaneSelection = { kind: 'tab', tab: DEFAULT_TOOL };

/** The tool library, as a selection. */
export const LIBRARY_SELECTION: PaneSelection = { kind: 'library' };

/**
 * Stable string key — used for React keys and keep-alive sets. The tool keys
 * are namespaced (`tab:`) so no kind can ever collide with a tool id.
 */
export function selectionKey(sel: PaneSelection): string {
  return sel.kind === 'library' ? 'library' : `tab:${sel.tab}`;
}

/** The tool a selection names, or undefined when it names none (the library). */
export function selectionTool(sel: PaneSelection): ToolId | undefined {
  return sel.kind === 'tab' ? sel.tab : undefined;
}

export function selectionsEqual(a: PaneSelection, b: PaneSelection): boolean {
  return selectionKey(a) === selectionKey(b);
}

/**
 * Per-project pane state. Replaces `ProjectTabLayout { openTabs, activeTab }`.
 *
 * `stripTabs` — the tools the top bar's strip shows as tabs, in the user's
 * order. Added/removed through the strip's "+" library, dragged into order
 * there; every other tool waits behind the "+". Never empty (see
 * `layoutFromWire`). The left sidebar lists PROJECTS only — a project's
 * tools are this strip, never rows of the sidebar.
 */
export interface ProjectPaneLayout {
  selection: PaneSelection;
  stripTabs: ToolId[];
  /**
   * Whether `stripTabs` is the user's OWN arrangement — they added, removed
   * or dragged a tab — rather than the catalog's defaults. Only an arranged
   * strip is written to the server; one that never was stays unwritten, so it
   * follows `DEFAULT_STRIP_TOOLS` when the catalog's defaults change instead
   * of freezing whatever they were on the day the project was first opened.
   *
   * OPTIONAL, and absent means NOT arranged.
   */
  stripArranged?: boolean;
  /**
   * The DASHBOARD CARDS in the user's order — card ids (`'todo:open'`), not
   * tool ids: a tool contributes several cards and they are arranged
   * individually.
   *
   * An ORDER, not the set: which cards a dashboard shows follows from which
   * TOOLS are enabled (`stripTabs`), so this list neither adds a card nor
   * takes one away. A card it names whose tool is currently off stays in the
   * list and is filtered at render, so turning that tool back on restores
   * where the card was.
   *
   * OPTIONAL because it has no default: the tab lists have
   * defaults and are always something, while a user who has never dragged a
   * card has arranged nothing. Absent and empty differ only on the wire.
   */
  dashboardCards?: string[];
}

export function defaultPaneLayout(): ProjectPaneLayout {
  return { selection: DEFAULT_SELECTION, stripTabs: [...DEFAULT_STRIP_TOOLS], };
}

/**
 * The persisted wire shape. A SUPERSET, because the layout is stored on the
 * workspace server — a Fly machine routinely running an older image than the
 * client. `openTabs`/`activeTab` are legacy compatibility fields; `selection`
 * is authoritative. See the spec's "Persisting the selection" section.
 */
export interface PaneLayoutWire {
  openTabs?: string[];
  activeTab?: string;
  selection?: PaneSelection;
  /**
   * LEGACY: the retired sidebar's pinned tool rows (see `legacyPinnedTools`).
   * Read once on hydrate — a pinned tool keeps its strip tab — and written
   * back EMPTY on every save, which clears it on the server (a list sent is
   * the client's statement; an absent one would be carried over for ever).
   */
  pinnedTabs?: string[];
  /**
   * The strip's tabs, explicitly, in order. Also NOT `openTabs`: that legacy
   * mirror carries the active tab too (the server clamps `activeTab` into
   * it), so it cannot say which tabs the user chose to keep. Written only
   * once the user has arranged the strip, and read only beside
   * `stripArranged: true`. A server too old to store this field drops it,
   * and the strip shows the defaults.
   */
  stripTabs?: string[];
  /**
   * `true` beside a `stripTabs` the user arranged. Without it a stored strip
   * is NOT theirs and reads as the defaults: until 2026-10-23 every client
   * wrote the strip on every save, so a stored list was usually just the
   * defaults of the day the project was first opened — and a client still
   * running that code keeps writing them. The server's one-time migration
   * marks the stored strips a user had reordered and drops the rest.
   */
  stripArranged?: boolean;
  /**
   * The dashboard cards in the user's order — CARD ids, which is why neither
   * side runs them through the tool vocabulary. A server too old to store
   * this field drops it, and every dashboard shows its default order.
   */
  dashboardCards?: string[];
}

/**
 * Narrow unknown JSON from the server into a PaneSelection, or undefined.
 *
 * A persisted `{ kind: 'chat' }` — written while chat rooms were pane
 * selections — is deliberately `undefined`: `layoutFromWire` then migrates
 * from `activeTab`, which those clients always wrote as the project's last
 * workspace tab. So a user who left a project on a chat room lands on the tool
 * they used last, and the room is a dock away.
 */
function parseSelection(value: unknown): PaneSelection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const sel = value as { kind?: unknown; tab?: unknown };
  if (sel.kind === 'library') return LIBRARY_SELECTION;
  if (sel.kind === 'tab') {
    const tab = resolveToolId(sel.tab);
    return tab ? { kind: 'tab', tab } : undefined;
  }
  return undefined;
}

/**
 * Read a persisted layout. `selection` wins; otherwise a legacy
 * `{openTabs, activeTab}` payload migrates — which is exactly the behaviour
 * wanted on first load after a redesign: the user's last active tab becomes
 * their selection.
 */
export function layoutFromWire(wire: PaneLayoutWire | null): ProjectPaneLayout {
  if (!wire) return defaultPaneLayout();
  // A stored strip MARKED as the user's arrangement is theirs; anything else
  // (none, an unmarked one, nothing usable left in one) is the defaults, and
  // stays unwritten until they arrange it — see `PaneLayoutWire.stripArranged`.
  const arrangedStrip = wire.stripArranged === true ? parseTabList(wire.stripTabs) : null;
  const baseStrip = arrangedStrip ?? [...DEFAULT_STRIP_TOOLS];
  // A legacy sidebar pin was a strip tab too — on an unarranged strip, the
  // only record of it. It keeps its tab, and a strip it grew becomes the
  // user's own arrangement: the next save writes that strip and clears the
  // pins (`layoutToWire`), so the tools they chose outlive the pins.
  const stripTabs = withTabs(baseStrip, legacyPinnedTools(wire.pinnedTabs));
  const arranged = !!arrangedStrip || stripTabs.length > baseStrip.length;
  const dashboardCards = parseCardList(wire.dashboardCards);
  const rest = {
    stripTabs,
    ...(arranged ? { stripArranged: true } : {}),
    ...(dashboardCards ? { dashboardCards } : {}),
  };
  const explicit = parseSelection(wire.selection);
  if (explicit) return { selection: explicit, ...rest };
  const migrated = resolveToolId(wire.activeTab);
  return { selection: migrated ? { kind: 'tab', tab: migrated } : DEFAULT_SELECTION, ...rest };
}

/**
 * The place inside its successor a persisted layout's retired tool still
 * implies (`RETIRED_TOOLS[id].section`: a layout saved on a tool that was
 * folded into another reopens on that part of it). Read from the same field
 * `layoutFromWire` takes the selection from (`selection`, else the legacy
 * `activeTab`), so the place belongs to the tool that layout selects;
 * undefined for every live tool.
 */
export function retiredPlaceFromWire(wire: PaneLayoutWire | null): string | undefined {
  if (!wire) return undefined;
  const sel = wire.selection as { kind?: unknown; tab?: unknown } | undefined;
  if (sel && typeof sel === 'object' && sel.kind === 'tab') return retiredToolSection(sel.tab);
  return parseSelection(wire.selection) ? undefined : retiredToolSection(wire.activeTab);
}

/**
 * Narrow the persisted dashboard-card order: junk and duplicates drop, and so
 * does an id that names no declared card — a card removed from the catalog
 * must not keep a slot in everyone's arrangement for ever. A card of a tool
 * that was folded into another keeps its slot under its new id
 * (`resolveDashboardCardId`: `support:requests` → `users:requests`).
 *
 * Deliberately NOT `parseTabList`: there is no fallback — an empty result is
 * "this user has arranged nothing", which is a real answer.
 * `undefined` when the field is absent; see `ProjectPaneLayout.dashboardCards`.
 */
function parseCardList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const raw of value) {
    const id = resolveDashboardCardId(raw);
    if (!id || out.includes(id)) continue;
    out.push(id);
  }
  return out;
}

/** `tabs` plus every tab of `required` it lacks, appended in `required` order. */
function withTabs(tabs: ToolId[], required: readonly ToolId[]): ToolId[] {
  const out = [...tabs];
  for (const tab of required) if (!out.includes(tab)) out.push(tab);
  return out;
}

/**
 * Narrow the persisted `stripTabs`, keeping the order given: retired ids
 * migrate (the retired `chat` tab has no successor and simply drops), junk
 * and duplicates drop, parked tools (not offered, so never a tab of their
 * own) drop. Nothing usable ⇒ `null`, and the caller applies its defaults,
 * so the strip is never empty.
 */
function parseTabList(value: unknown): ToolId[] | null {
  if (!Array.isArray(value)) return null;
  const out: ToolId[] = [];
  for (const raw of value) {
    const tab = resolveToolId(raw);
    if (tab && isOfferedTool(tab) && !out.includes(tab)) out.push(tab);
  }
  return out.length > 0 ? out : null;
}

/**
 * Write a layout. `openTabs` MUST be non-empty: `TabLayoutService.sanitize()`
 * falls back to its own default layout when `openTabs` is `[]` and clamps
 * `activeTab` to a member of it, so an empty array makes an older server
 * persist `jobs` for every user on every save regardless of what they picked.
 */
export function layoutToWire(layout: ProjectPaneLayout): PaneLayoutWire {
  const stripTabs = layout.stripTabs.length > 0 ? [...layout.stripTabs] : [...DEFAULT_STRIP_TOOLS];
  // The legacy mirror can only name a TOOL, so a library selection writes the
  // default there; `selection` carries the truth and wins on hydrate.
  const tab = selectionTool(layout.selection);
  const safeTab: ToolId = isToolId(tab) ? tab : DEFAULT_TOOL;
  // `openTabs` is the legacy mirror: the strip's tabs plus the active tab,
  // so it is never empty (the one thing the server insists on) AND
  // `activeTab` stays exact — the server clamps activeTab into openTabs, and
  // an old server migrates the user's tab from activeTab alone.
  const openTabs = stripTabs.includes(safeTab) ? stripTabs : [...stripTabs, safeTab];
  return {
    openTabs, activeTab: safeTab, selection: layout.selection,
    // Clears the retired sidebar pins — see `PaneLayoutWire.pinnedTabs`.
    pinnedTabs: [],
    // Only the user's own arrangement, and marked as such: an unwritten strip
    // follows the catalog's defaults (see `ProjectPaneLayout.stripArranged`).
    // The server carries a stored one over when this is absent, which is
    // right — a marked one can only have come from arranging it.
    ...(layout.stripArranged ? { stripTabs, stripArranged: true } : {}),
    // Written whenever the layout HAS the field — an empty order included:
    // it is the statement "I dragged them back to the catalog's order", and
    // omitting it would make the server carry the old one over and the cards
    // jump back on reload.
    ...(layout.dashboardCards === undefined ? {} : { dashboardCards: [...layout.dashboardCards] }),
  };
}
