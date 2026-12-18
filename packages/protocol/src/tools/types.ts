/**
 * The TOOL LIBRARY's vocabulary — what a tool IS, independent of how any
 * surface draws it.
 *
 * A "tool" is one of the project's workspaces: Jobs, Git, Deploy, Revenue…
 * Every surface that lists them — the top bar's strip, the channel pane's
 * rows, the library page, the chat agent's `navigate` schema, the workspace
 * server's persisted layouts — reads one catalog built from these types
 * (`./catalog.ts`), so a tool is declared exactly once and nothing can drift.
 *
 * This layer is DATA ONLY: no React, no icons, no lucide. The presentation
 * bindings (the icon, the view a tool mounts) live where they can: the icon
 * in `@runhq/ui` (`TOOL_ICONS`), the view in the client's tool-view registry.
 * Both are exhaustive `Record<ToolId, …>`s, so adding a definition here fails
 * their typecheck until they are taught about it — which is what keeps a
 * catalog entry from ever pointing at nothing.
 *
 * Adding a tool is therefore three edits, none of which is a switch statement:
 *   1. a file in `./definitions/`, exported from `./catalog.ts`,
 *   2. its icon in `packages/ui/src/tools/icons.ts`,
 *   3. its view in `client/src/tools/toolViews.tsx`.
 */

import type { AssistantAnchorId } from '../assistant.js';
import type { ProjectSettingsTarget } from '../projectSettings.js';

/**
 * The library's shelves. A category is how a person FINDS a tool when there
 * are more of them than fit on one screen — not an implementation grouping,
 * so the labels are the user's words.
 */
export const TOOL_CATEGORY_IDS = ['workspace', 'delivery', 'growth', 'project'] as const;
export type ToolCategoryId = (typeof TOOL_CATEGORY_IDS)[number];

export interface ToolCategoryMeta {
  id: ToolCategoryId;
  label: string;
  /** One line under the shelf heading. */
  description: string;
}

/** The shelves, in the order the library lists them. */
export const TOOL_CATEGORIES: readonly ToolCategoryMeta[] = [
  { id: 'workspace', label: 'Workspace', description: 'Where the work happens — agents, the running app, the code' },
  { id: 'delivery', label: 'Delivery', description: 'From a branch to production' },
  { id: 'growth', label: 'Growth', description: 'The people who use it, and what it earns' },
  { id: 'project', label: 'Project', description: 'The project itself' },
];

/**
 * How finished a tool is, and therefore whether the library offers it.
 *
 * `stable` / `beta` are OFFERED: the library lists them and a user may add
 * one to their strip (`beta` says so on the card, so nobody is surprised by
 * a rough edge). `parked` is NOT offered — the tool still works, a URL still
 * opens it and a saved layout still shows it, it simply is not something the
 * product recommends yet. Parking is a one-word change here rather than an
 * exclusion list somewhere else, which is the whole point of the field.
 */
export type ToolStatus = 'stable' | 'beta' | 'parked';

/**
 * Where a tool starts for someone who has never arranged this project:
 *  - `strip`   — a tab in the top bar's strip;
 *  - `library` — not on the strip: it waits in the library until someone adds it.
 *
 * A user's own arrangement (`stripTabs` in the persisted pane layout) always
 * wins; this is only the starting point.
 */
export type ToolPlacement = 'strip' | 'library';

/**
 * Something a tool needs connected before it has anything to show — stated
 * on its library card, and the reason the card can offer a "Set it up" link
 * straight to the right settings section (and, in the CRM, the right tab).
 *
 * This is a STATIC fact about the tool ("Revenue reads a Stripe account"),
 * never a live check: whether THIS project has it is the assistant modules'
 * `readiness` to answer (`get_project_readiness`), and the library's own
 * reads (`ToolLibraryPane`) — which hide the card's "Needs …" once it is met.
 */
export type ToolRequirement = ProjectSettingsTarget & {
  /** What is needed, short and lower-case, read as "Needs <what>": "Stripe", "a GitHub repo". */
  what: string;
  /** The exact field on that page, when one is anchored. */
  focus?: AssistantAnchorId;
};

/**
 * How a tool phrases its ACTIVITY COUNT — the quiet "(3 working)" beside the
 * Jobs tab. The NUMBER is computed elsewhere (`countProjectToolActivity`);
 * this is only the wording, so the strip, the pane row and the library card
 * never word it three ways.
 *
 * This is deliberately not an "attention" count. The tabs used to carry red
 * pills for everything waiting on a human — jobs stuck, tickets to review,
 * tickets to deploy, new users — on every surface at once, which made the
 * whole shell read as a pile of unanswered alarms. What is left is one
 * neutral statement of what is HAPPENING right now, on the one tool where
 * that is worth a glance.
 */
export interface ToolActivity {
  /** The word after the number, inside the brackets: "(3 working)". */
  label: string;
  /** The tooltip when the count is 1: "1 job actively working". */
  singular: string;
  /** The tooltip otherwise: "3 jobs actively working". */
  plural: string;
}

/**
 * How a tool phrases its WAITING count — the count pill for things that are
 * finished and want a person. The NUMBER is computed elsewhere
 * (`countProjectToolCounts`); this is only the wording.
 *
 * One tool declares this, deliberately. It is the last notification counter
 * in the shell, and it survives because it is the one number a person acts
 * on: work that is done and waiting to be merged. It is never summed into
 * another row — see {@link ToolActivity} for why the others went.
 */
export interface ToolWaiting {
  /** Follows the count when it is 1: "job waiting to be merged". */
  singular: string;
  /** Follows the count otherwise: "jobs waiting to be merged". */
  plural: string;
}

/**
 * Which dashboard a tool's card may appear on.
 *
 * `project` is the project's Overview, `server` the server dashboard, `home`
 * the account dashboard. A tool declares where its card MAKES SENSE; where it actually
 * appears is still the surface's business.
 */
export type ToolDashboardSurface = 'project' | 'server' | 'home';

/**
 * How much room a card takes in a dashboard's grid.
 *
 * Three sizes, because a dashboard is ONE grid and a user drags cards across
 * it: a `metric` is one cell (a labelled figure), a `wide` is two (a figure
 * with a trend drawn beside it), a `panel` is three (a small list with a
 * heading). The grid's width is the surface's business — six columns on a
 * page, three in a project card — so a panel is half a page and the whole
 * width of a card.
 *
 * `wide` is not decoration. A sparkline has a minimum readable width, and a
 * tile that lays one out beside its figure cannot fit a sixth of a page:
 * squeezed into one cell it overflows its column and paints over the cards
 * next to it, which is exactly what Traffic did.
 */
export type ToolDashboardCardSize = 'metric' | 'wide' | 'panel';

/**
 * One card a tool contributes to a dashboard.
 *
 * This is the other half of {@link ToolActivity}, which declares the WORDING of
 * a tool's activity count while the number is computed elsewhere. The same idea
 * used to stop halfway on the dashboards: they were hand-assembled JSX, so a
 * tool could say nothing about itself and a new one had to be wired into each
 * surface by hand. Every figure a dashboard shows now belongs to the tool that
 * owns it — the six business tiles included, which is why Revenue's figures no
 * longer appear to someone who has not enabled Revenue.
 *
 * Kept to DATA, like everything in this package — the card's component lives in
 * the client's `TOOL_DASHBOARD_CARDS`, which is exhaustive over
 * {@link ToolDashboardCardId}, a union DERIVED from these declarations. So a
 * card declared here and never given a component fails the typecheck, and a
 * component for a card nobody declares cannot be written at all.
 */
export interface ToolDashboardCardSpec {
  /**
   * Unique within the tool. The card's id across the product is
   * `${toolId}:${key}` — see `dashboardCardId`. Persisted in the user's
   * arrangement, so renaming one forgets where they had put it.
   */
  key: string;
  /** The card's heading, in the user's words. */
  title: string;
  /** Where this card belongs. */
  surfaces: readonly ToolDashboardSurface[];
  /**
   * A tool that also earns this card a place. Its work outgrew its tool: the id
   * stays (it is persisted in people's arrangements) while the card follows the
   * work.
   */
  shownWith?: string;
  /**
   * Default ordering weight, low first. A user's own arrangement wins; this is
   * only the starting point, exactly like `placement`.
   */
  weight: number;
  size: ToolDashboardCardSize;
}

/**
 * One tool, as its definition file declares it. `id` is widened to `string`
 * here on purpose: the catalog derives the `ToolId` union FROM the
 * definitions, so this type cannot depend on it.
 */
export interface ToolSpec {
  id: string;
  /** The tool's name everywhere it is listed. */
  label: string;
  /** URL segment under `/server/:sid/project/:pid/<segment>`. Unique across the catalog. */
  segment: string;
  /** One line: what the tool is for. Shown under the label wherever tools are listed. */
  description: string;
  /**
   * The library card's paragraph — what you get, in a sentence or two. The
   * chat agent reads it too (`list_tools`), so it is written to be quoted.
   */
  summary: string;
  category: ToolCategoryId;
  /**
   * Extra words a search should match — what someone would type looking for
   * this tool without knowing its name ("pull request" → Git). The label,
   * description and summary are searched anyway; these are the synonyms.
   */
  keywords: readonly string[];
  status: ToolStatus;
  /**
   * The tool whose work this one's has moved into. Anything that names this tool
   * (a URL, a saved selection or tab list) resolves to that one instead; the code
   * stays until it is deleted. A `ToolId`, as a string here because the union is
   * derived from the definitions.
   */
  supersededBy?: string;
  placement: ToolPlacement;
  requires?: readonly ToolRequirement[];
  /** The inline "(3 working)" count, for a tool that has one. Most do not. */
  activity?: ToolActivity;
  /** The "waiting on you" count pill, for a tool that has one. Only Jobs does. */
  waiting?: ToolWaiting;
  /**
   * What this tool shows on a dashboard: a card per figure it owns, or
   * nothing at all. A tool with nothing to say declares no `dashboard` — it
   * used to have to be written down as a `null` in the client's map, which
   * made "decided" and "forgotten" look the same from here.
   */
  dashboard?: readonly ToolDashboardCardSpec[];
  /**
   * The places inside the tool's own strip that a URL, a saved layout or the
   * chat agent can land on. A tool without them is one page.
   */
  places?: ToolPlaces;
}

/** Where a place id lands today: a place in the tool, or the page of project settings it moved to. */
export type ToolPlaceDestination =
  | { kind: 'place'; place: string }
  | { kind: 'settings'; target: ProjectSettingsTarget };

/**
 * A tool's own strip: its sections, in order — each its own page — and the
 * views inside each section, each a place of its own. Ids are wire data
 * (saved layouts, assistant navigation, URLs) and outlive their labels.
 * Read through tools/places.ts, which is the parse boundary for them.
 */
export interface ToolPlaces {
  sections: readonly string[];
  sectionViews: Readonly<Record<string, readonly string[]>>;
  sectionLabels: Readonly<Record<string, string>>;
  viewLabels: Readonly<Record<string, string>>;
  /** Ids the tool no longer has, and where each went: saved layouts, URLs and older servers still name them. */
  retired?: Readonly<Record<string, ToolPlaceDestination>>;
}

/** A tool an edition adds to the catalog (edition.ts), and the tool it follows in the default order. */
export interface EditionToolSpec {
  tool: ToolSpec;
  after: string;
}

/**
 * A retired tool id an edition maps onto one of its tools: the tool, and the
 * place in it — or the page of its settings — the old id stood for.
 */
export interface EditionRetiredTool {
  tool: string;
  section?: string;
  settings?: { section: string; tab?: string };
}

/** A catalog entry: a definition whose `id` has been narrowed to the union. */
export type ToolCatalogEntry<Id extends string = string> = ToolSpec & { id: Id };

/**
 * Declare one tool. Exists so every definition file reads the same way and
 * so a typo in a category or status is caught in that file rather than in
 * the catalog that imports it.
 */
export function defineTool<const T extends ToolSpec>(definition: T): T {
  return definition;
}
