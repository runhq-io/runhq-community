/**
 * The tool catalog — the single registry every surface reads.
 *
 * `TOOL_DEFINITIONS` is the whole product's list of tools, in the order they
 * are listed by default: the shared tools, and the edition's own placed among
 * them (edition.ts). Adding one is a file in `./definitions/` and a line in
 * the array below (or in the edition's list); everything derived here (the `ToolId` union, the URL
 * segments, the defaults, the search index) follows, and the two exhaustive
 * `Record<ToolId, …>`s outside this package (the icon and the view) stop
 * compiling until the new tool is given both.
 *
 * Nothing here is ordered by category on purpose: the ARRAY order is the
 * product's own opinion about what matters first, and the library groups by
 * category for browsing without disturbing it.
 */

import type {
  ToolActivity, ToolWaiting, ToolCatalogEntry, ToolDashboardCardSpec, ToolDashboardSurface, EditionToolSpec,
} from './types.js';
import type { ProjectSettingsTarget } from '../projectSettings.js';
import { EDITION_RETIRED_TOOLS, EDITION_TOOLS } from '../edition.js';
import { insertAfter } from '../registryOrder.js';
import { commitsTool } from './definitions/commits.js';
import { deployTool } from './definitions/deploy.js';
import { editorTool } from './definitions/editor.js';
import { filesTool } from './definitions/files.js';
import { jobsTool } from './definitions/jobs.js';
import { overviewTool } from './definitions/overview.js';
import { previewTool } from './definitions/preview.js';
import { reportsTool } from './definitions/reports.js';
import { settingsTool } from './definitions/settings.js';
import { todoTool } from './definitions/todo.js';

/**
 * The tools every edition has, in DEFAULT ORDER: Overview (the project at a
 * glance) first, then the ones the work actually flows through (Jobs →
 * Preview → Todo → Git), then the rest, with Settings — the "configure this
 * place" tool — last. An edition places its own among them (edition.ts).
 * Which of them START on the strip is each tool's `placement`. A user's own
 * order (the persisted `stripTabs`) always wins over this one.
 */
const CORE_TOOL_DEFINITIONS = [
  overviewTool,
  jobsTool,
  previewTool,
  todoTool,
  commitsTool,
  filesTool,
  editorTool,
  deployTool,
  reportsTool,
  settingsTool,
] as const;

type ToolDefinition = (typeof CORE_TOOL_DEFINITIONS)[number] | (typeof EDITION_TOOLS)[number]['tool'];

/**
 * Every tool's id — derived from the definitions, so the union cannot name a
 * tool that does not exist and a tool cannot exist outside the union.
 */
export type ToolId = ToolDefinition['id'];
/** The tools every edition has. */
export type CoreToolId = (typeof CORE_TOOL_DEFINITIONS)[number]['id'];
/** The tools this edition adds (edition.ts); never in RunHQ Community. */
export type EditionToolId = (typeof EDITION_TOOLS)[number]['tool']['id'];

/** Every tool, in default order: the shared ones, with this edition's placed among them. */
export const TOOL_DEFINITIONS: readonly ToolCatalogEntry<ToolId>[] = Object.freeze(
  (() => {
    const byId = new Map<string, ToolCatalogEntry<ToolId>>(
      [...CORE_TOOL_DEFINITIONS, ...EDITION_TOOLS.map((e: EditionToolSpec) => e.tool as ToolDefinition)].map((t) => [t.id, t as ToolCatalogEntry<ToolId>]),
    );
    const order = insertAfter<string>(
      CORE_TOOL_DEFINITIONS.map((t) => t.id),
      EDITION_TOOLS.map((e: EditionToolSpec) => ({ id: e.tool.id, after: e.after })),
    );
    return order.map((id) => byId.get(id)!);
  })(),
);

export const TOOL_IDS: readonly ToolId[] = TOOL_DEFINITIONS.map((t) => t.id);

/**
 * Every tool by id. The values are the same objects as `TOOL_DEFINITIONS`,
 * so a lookup and a scan can never disagree.
 */
export const TOOLS: Readonly<Record<ToolId, ToolCatalogEntry<ToolId>>> = Object.freeze(
  TOOL_DEFINITIONS.reduce((byId, tool) => {
    byId[tool.id] = tool;
    return byId;
  }, {} as Record<ToolId, ToolCatalogEntry<ToolId>>),
);

const TOOL_ID_SET: ReadonlySet<string> = new Set<string>(TOOL_IDS);

export function isToolId(value: unknown): value is ToolId {
  return typeof value === 'string' && TOOL_ID_SET.has(value);
}

/**
 * Where a retired tool id now lives: the live tool it was folded into and,
 * when it became one SECTION of that tool rather than the whole of it, which
 * section. `pulls` (the old "Pull Requests" tool) is a sub-tab of the unified
 * Git tool, which keeps the stable internal id `commits`. An edition adds the
 * ids retired into its own tools (edition.ts). Saved layouts,
 * old URLs and the chat agent's navigation that still name a retired id are
 * migrated through here so nothing dangles.
 *
 * `agents` is retired with NO successor: it was never project-scoped (the
 * agents belong to the server), so it became a Server settings section rather
 * than another tool, and the client redirects its old URL there. `chat`
 * (briefly a tool in September 2026) has none either: chat is the dock.
 */
export interface RetiredTool {
  tool: ToolId;
  /** The place in `tool` it landed on, when it is one part of it (tools/places.ts). */
  section?: string;
  /** The page of project settings it landed on, when it left `tool` for its settings. */
  settings?: ProjectSettingsTarget;
}

export const RETIRED_TOOLS: Readonly<Record<string, RetiredTool>> = Object.freeze({
  pulls: { tool: 'commits' },
  ...(EDITION_RETIRED_TOOLS as Readonly<Record<string, RetiredTool>>),
});

/** Retired id → the live tool that replaced it; {@link RETIRED_TOOLS} without the sections. */
export const LEGACY_TOOL_ALIASES: Readonly<Record<string, ToolId>> = Object.freeze(
  Object.fromEntries(Object.entries(RETIRED_TOOLS).map(([id, to]) => [id, to.tool])),
);

/**
 * URL segment → tool, for the tools whose segment is not their id (Tickets
 * keeps the id `todo` and lives at `/tickets`). Its old URL, the id, still
 * resolves: ids are checked first.
 */
const TOOL_ID_BY_SEGMENT: Readonly<Record<string, ToolId>> = Object.freeze(
  Object.fromEntries(TOOL_DEFINITIONS.filter((t) => t.segment !== t.id).map((t) => [t.segment, t.id])),
);

/** Resolve a possibly-retired id or URL segment to a live `ToolId`, or undefined. */
export function resolveToolId(value: unknown): ToolId | undefined {
  if (typeof value !== 'string') return undefined;
  if (isToolId(value)) return (TOOLS[value].supersededBy as ToolId | undefined) ?? value;
  return TOOL_ID_BY_SEGMENT[value] ?? LEGACY_TOOL_ALIASES[value];
}

/**
 * The place a possibly-retired id lands on: `support` → `inbox`.
 * Undefined for a live id (it names the whole tool) and for a retired id that
 * was folded into the whole of its successor.
 */
export function retiredToolSection(value: unknown): string | undefined {
  if (typeof value !== 'string' || isToolId(value)) return undefined;
  return RETIRED_TOOLS[value]?.section;
}

/** The page of project settings a possibly-retired id lands on: `sales` → Sales & Support › Campaigns. Undefined otherwise. */
export function retiredToolSettings(value: unknown): ProjectSettingsTarget | undefined {
  if (typeof value !== 'string' || isToolId(value)) return undefined;
  return RETIRED_TOOLS[value]?.settings;
}

/** A tool's definition, or undefined for an id that is not one. */
export function toolById(value: unknown): ToolCatalogEntry<ToolId> | undefined {
  const id = resolveToolId(value);
  return id ? TOOLS[id] : undefined;
}

/**
 * The tools the LIBRARY offers — everything not parked, in default order.
 * The strip's list of what can be added, and the set the pane's Workbench row
 * stands for.
 */
export const OFFERED_TOOL_IDS: readonly ToolId[] = TOOL_DEFINITIONS.filter((t) => t.status !== 'parked').map((t) => t.id);

const OFFERED_TOOL_ID_SET: ReadonlySet<string> = new Set<string>(OFFERED_TOOL_IDS);

/** True when the library offers this tool — i.e. it is not parked. */
export function isOfferedTool(id: ToolId): boolean {
  return OFFERED_TOOL_ID_SET.has(id);
}

/**
 * The tools a project's top-bar STRIP shows as tabs, in order, until the user
 * says otherwise — the ones the work flows through (Overview, Jobs, Preview,
 * Todo, Files, Deploy) and Settings; every other tool waits in the library until someone
 * adds it. Persisted per user, per project as `stripTabs` — but only once the
 * user has arranged it (`ProjectPaneLayout.stripArranged`), so a project that
 * never was follows these defaults when they change. The library adds and
 * removes tabs, dragging reorders them. A parked tool is never a default,
 * whatever its placement: parking is the one switch, so it must not leave a
 * tab behind.
 */
export const DEFAULT_STRIP_TOOLS: readonly ToolId[] = TOOL_DEFINITIONS
  .filter((t) => isOfferedTool(t.id) && t.placement === 'strip')
  .map((t) => t.id);

/** Where a project opens: its Overview — the first tool, the project at a glance. */
export const DEFAULT_TOOL: ToolId = 'overview';

/**
 * Every dashboard card's id: `${toolId}:${cardKey}`, DERIVED from the
 * definitions rather than written down anywhere.
 *
 * This is the same trick `ToolId` is built with, one level deeper, and it buys
 * the same thing: the client's card registry is exhaustive over this union, so
 * a card declared in a definition and never given a component fails the
 * typecheck, and a component for a card no definition declares cannot be
 * written. Both used to be runtime tests over a `Record<ToolId, Card | null>`
 * — a map where "this tool has nothing to say" and "nobody has got to it yet"
 * were the same value.
 */
type CardIdsOf<T> = T extends { id: infer Id extends string; dashboard: infer Cards }
  ? Cards extends readonly (infer Card)[]
    ? Card extends { key: infer Key extends string }
      ? `${Id}:${Key}`
      : never
    : never
  : never;

export type ToolDashboardCardId = CardIdsOf<ToolDefinition>;
/** The dashboard cards of the tools every edition has. */
export type CoreDashboardCardId = CardIdsOf<(typeof CORE_TOOL_DEFINITIONS)[number]>;
/** The dashboard cards of the tools this edition adds; never in RunHQ Community. */
export type EditionDashboardCardId = CardIdsOf<(typeof EDITION_TOOLS)[number]['tool']>;

/** A card's id from its parts. The one place the two are joined. */
export function dashboardCardId(tool: ToolId, key: string): ToolDashboardCardId {
  return `${tool}:${key}` as ToolDashboardCardId;
}

/** One declared card: its id, the tool that owns it, and what it declared. */
export interface ToolDashboardCardEntry {
  id: ToolDashboardCardId;
  tool: ToolId;
  spec: ToolDashboardCardSpec;
}

/**
 * Every declared card, in default order (weight, then the catalog's own tool
 * order as the tie-break so equal weights never shuffle between reads).
 *
 * Read through TOOLS, not TOOL_DEFINITIONS: the definitions keep their literal
 * `as const` types, so a tool that declares no card has no `dashboard`
 * property at all and the union cannot be narrowed. TOOLS is the widened view
 * — the same reason `toolActivityCount` reads it.
 */
export const TOOL_DASHBOARD_CARD_ENTRIES: readonly ToolDashboardCardEntry[] = Object.freeze(
  TOOL_IDS.flatMap((tool, rank) =>
    (TOOLS[tool].dashboard ?? []).map((spec) => ({ entry: { id: dashboardCardId(tool, spec.key), tool, spec }, rank })),
  )
    .sort((a, b) => a.entry.spec.weight - b.entry.spec.weight || a.rank - b.rank)
    .map(({ entry }) => entry),
);

const CARD_BY_ID: ReadonlyMap<string, ToolDashboardCardEntry> = new Map(
  TOOL_DASHBOARD_CARD_ENTRIES.map((entry) => [entry.id as string, entry]),
);

/** The declared card with this id, or undefined for a string that is not one. */
export function dashboardCardById(id: unknown): ToolDashboardCardEntry | undefined {
  return typeof id === 'string' ? CARD_BY_ID.get(id) : undefined;
}

/**
 * A saved card id, resolved to a declared card: itself, or — for a card of a
 * RETIRED tool — the same card on the tool it was folded into, when that tool
 * declares it (`support:requests` → `users:requests`). A card moves with its
 * tool, so a user's arrangement keeps its place through the merge. Undefined
 * for anything else.
 */
export function resolveDashboardCardId(id: unknown): ToolDashboardCardId | undefined {
  if (typeof id !== 'string') return undefined;
  const live = CARD_BY_ID.get(id);
  if (live) return live.id;
  const colon = id.indexOf(':');
  const successor = colon > 0 && !isToolId(id.slice(0, colon)) ? RETIRED_TOOLS[id.slice(0, colon)]?.tool : undefined;
  return successor ? CARD_BY_ID.get(`${successor}:${id.slice(colon + 1)}`)?.id : undefined;
}

/**
 * The cards `surface` shows, in default order — from the tools in `enabled`,
 * or from every tool when a caller has no notion of enablement (the catalog's
 * own answer, which is what the tests and the tool library ask for).
 *
 * A user's own arrangement wins over this order; see {@link orderDashboardCards}.
 */
export function dashboardCardsFor(
  surface: ToolDashboardSurface,
  enabled?: readonly ToolId[],
): ToolDashboardCardEntry[] {
  const allowed = enabled ? new Set<ToolId>(enabled) : null;
  return TOOL_DASHBOARD_CARD_ENTRIES.filter(
    (entry) => entry.spec.surfaces.includes(surface) && (
      !allowed || allowed.has(entry.tool) || (entry.spec.shownWith !== undefined && allowed.has(entry.spec.shownWith as ToolId))
    ),
  );
}

/**
 * `defaults` in the user's saved order.
 *
 * The saved ids that are still real cards lead, in the order they were saved;
 * a card the saved order has never heard of is slotted at its CATALOG place —
 * before the first card declared after it — rather than appended.
 *
 * Appending is what the tab lists do (`reordered`), and it is wrong here: a
 * dashboard reads as rows of like-sized things, so enabling Revenue tomorrow
 * has to put its two tiles in the business row, not after a half-page panel.
 *
 * A saved id naming a card that no longer exists is dropped. A saved id naming
 * a card the caller did NOT pass in `defaults` — most often one whose tool is
 * currently disabled — is simply not in the output; the caller keeps the saved
 * list intact, so turning that tool back on restores where the card was.
 *
 * Pure; neither input is mutated.
 */
export function orderDashboardCards(
  defaults: readonly ToolDashboardCardId[],
  saved: readonly string[],
): ToolDashboardCardId[] {
  const available = new Set<string>(defaults);
  const out: ToolDashboardCardId[] = [];
  for (const id of saved) {
    if (available.has(id) && !out.includes(id as ToolDashboardCardId)) out.push(id as ToolDashboardCardId);
  }
  // Each card the saved order never named goes back where the catalog put it:
  // before the first card that follows it in `defaults` and is already placed.
  for (let i = 0; i < defaults.length; i += 1) {
    const id = defaults[i]!;
    if (out.includes(id)) continue;
    const after = defaults.slice(i + 1).find((later) => out.includes(later));
    const at = after === undefined ? -1 : out.indexOf(after);
    if (at === -1) out.push(id);
    else out.splice(at, 0, id);
  }
  return out;
}

/**
 * The tools on a user's strip — what "enabled" means, everywhere.
 *
 * Mirrors the client's own hydration (`parseTabList` in `paneSelection.ts`)
 * deliberately: retired ids migrate, junk and duplicates drop, parked tools
 * drop (they are not offered, so they are never a tab of their own), and a
 * layout with nothing usable left — or no layout at all, because this user
 * has never arranged this project — means the defaults, which is exactly
 * what their browser would show them. Reading it any other way would let a
 * dashboard hide a card for a tool that is on the user's screen, or let the
 * chat agent tell someone they are missing a tool they already have.
 *
 * Lives here rather than in the workspace server's assistant module (its first
 * home) because the dashboards ask the same question of the same list.
 */
export function enabledTools(stripTabs: readonly string[] | undefined): ToolId[] {
  if (!stripTabs) return [...DEFAULT_STRIP_TOOLS];
  const out: ToolId[] = [];
  for (const raw of stripTabs) {
    const id = resolveToolId(raw);
    if (id && isOfferedTool(id) && !out.includes(id)) out.push(id);
  }
  return out.length > 0 ? out : [...DEFAULT_STRIP_TOOLS];
}

/** The strip fields of a STORED pane layout, as the workspace server keeps them. */
export interface StoredStripLayout {
  stripTabs?: readonly string[];
  stripArranged?: boolean;
  /** Legacy: the retired sidebar pins — see `legacyPinnedTools`. */
  pinnedTabs?: readonly unknown[];
}

/**
 * The tools a layout stored before 2026-11-29 had PINNED as rows of the old
 * sidebar. Those rows are gone (the sidebar lists projects only), but a pin
 * was also a strip tab — on an unarranged strip, the only record of that tab
 * — so a pinned tool stays enabled. `overview` was the fixed Workbench row,
 * never a pin, and adds nothing. Shared by the client's hydration
 * (`layoutFromWire`) and `storedLayoutTools` so both read old rows the same.
 */
export function legacyPinnedTools(pinnedTabs: readonly unknown[] | undefined): ToolId[] {
  const out: ToolId[] = [];
  for (const raw of pinnedTabs ?? []) {
    const id = resolveToolId(raw);
    if (id && id !== DEFAULT_TOOL && isOfferedTool(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * The tools enabled by a layout as STORED — what the client's hydration
 * (`layoutFromWire`) puts on the strip, for a reader that has only the
 * stored row (the workspace server's chat agent).
 *
 * A stored strip counts only when it is marked as the user's arrangement;
 * an unmarked one is a snapshot of the defaults some older client wrote, so
 * it reads as today's defaults. A legacy pin adds its tool (`legacyPinnedTools`).
 */
export function storedLayoutTools(layout: StoredStripLayout | null | undefined): ToolId[] {
  const out = enabledTools(layout?.stripArranged === true ? layout.stripTabs : undefined);
  for (const id of legacyPinnedTools(layout?.pinnedTabs)) if (!out.includes(id)) out.push(id);
  return out;
}

/** A tool's activity count, worded: what the row shows and what it means. */
export interface ToolActivityCount {
  /** The bracketed text beside the tool's name: "(3 working)". */
  text: string;
  /** The tooltip that says what the number counts: "3 jobs actively working". */
  title: string;
}

/**
 * A tool's activity count, worded — or `null`, which is the usual answer.
 *
 * `null` for a count of zero AND for any tool that declared no `activity`
 * phrasing, whatever a caller's map says about it: a surface cannot invent a
 * counter for a tool by handing this a number. That is what keeps "one
 * counter, on Jobs" a property of the catalog rather than of each of the
 * three places tools are listed.
 */
export function toolActivityCount(id: ToolId, count: number): ToolActivityCount | null {
  const activity: ToolActivity | undefined = TOOLS[id].activity;
  if (!activity || count <= 0) return null;
  return {
    text: `(${count} ${activity.label})`,
    title: `${count} ${count === 1 ? activity.singular : activity.plural}`,
  };
}

/**
 * The count pill's tooltip for a tool — "2 jobs waiting to be merged" — or
 * `null`, which is the answer for every tool but Jobs and for a count of
 * zero. Same rule as {@link toolActivityCount}: a surface cannot invent a
 * pill for a tool by handing this a number.
 */
export function toolWaitingTitle(id: ToolId, count: number): string | null {
  const waiting: ToolWaiting | undefined = TOOLS[id].waiting;
  if (!waiting || count <= 0) return null;
  return `${count} ${count === 1 ? waiting.singular : waiting.plural}`;
}

/**
 * Rank the offered tools against a search query, best first.
 *
 * Built for a catalog that grows: the match is over the label, the
 * description, the summary and the declared keywords, scored so an exact or
 * prefix hit on the NAME beats a mention buried in a summary — which is what
 * keeps a 300-tool library usable from the keyboard. An empty query keeps
 * the catalog's own order.
 *
 * Pure, and deliberately not fuzzy: a typo-tolerant match makes a long list
 * feel random, and the keywords are what carry the synonyms instead.
 */
export function searchTools(query: string, ids: readonly ToolId[] = OFFERED_TOOL_IDS): ToolId[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...ids];
  const scored: { id: ToolId; score: number; rank: number }[] = [];
  ids.forEach((id, rank) => {
    const score = scoreTool(TOOLS[id], q);
    if (score > 0) scored.push({ id, score, rank });
  });
  // Score first, catalog order as the tie-break, so equal matches never
  // shuffle between keystrokes.
  scored.sort((a, b) => b.score - a.score || a.rank - b.rank);
  return scored.map((s) => s.id);
}

function scoreTool(tool: ToolCatalogEntry<ToolId>, q: string): number {
  const label = tool.label.toLowerCase();
  if (label === q) return 100;
  if (label.startsWith(q)) return 80;
  if (label.includes(q)) return 60;
  if (tool.keywords.some((k) => k.toLowerCase() === q)) return 50;
  if (tool.keywords.some((k) => k.toLowerCase().startsWith(q))) return 40;
  if (tool.description.toLowerCase().includes(q)) return 20;
  if (tool.summary.toLowerCase().includes(q)) return 10;
  if (tool.keywords.some((k) => k.toLowerCase().includes(q))) return 5;
  return 0;
}
