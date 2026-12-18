/**
 * The dashboard half of the catalog: which cards exist, what order they come
 * in by default, and what a user's own arrangement does to that order.
 *
 * The dashboards used to be hand-assembled JSX — six business tiles hardcoded
 * in `BusinessGrid`, four work tiles from a map keyed by tool — so a figure
 * appeared whether or not the tool that owns it was enabled, and adding a tool
 * meant editing every surface. Now a tool declares its cards and the catalog
 * answers the question. That moves three things out of the views and into
 * data, and all three are asserted here:
 *
 *   • a card's ID is derived (`${toolId}:${key}`), never written down, so the
 *     client's registry can be exhaustive over the union;
 *   • the DEFAULT ORDER is the declared weights, and it has to keep reading as
 *     rows of like-sized things (the business row, the work row, the panels);
 *   • a user's SAVED order wins, and a card they have never seen slots into
 *     its catalog place rather than being appended after a half-page panel.
 *
 * `enabledTools` is asserted here too. It is the one definition of a tool
 * being "enabled" — it is on your strip — and it moved here from the workspace
 * server's assistant module when the dashboards started asking the same
 * question of the same list.
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_STRIP_TOOLS,
  TOOLS,
  TOOL_DASHBOARD_CARD_ENTRIES,
  TOOL_IDS,
  dashboardCardById,
  dashboardCardId,
  resolveDashboardCardId,
  dashboardCardsFor,
  enabledTools,
  isOfferedTool,
  legacyPinnedTools,
  orderDashboardCards,
  resolveToolId,
  storedLayoutTools,
  type ToolDashboardCardId,
  type ToolId,
} from './catalog';
import type { ToolDashboardCardSize, ToolDashboardSurface } from './types';

/**
 * The surfaces and sizes, spelled out.
 *
 * Both are bare unions with no runtime list to check against, so the lists are
 * transcribed here and pinned to the unions with `satisfies` — the same
 * boundary trick `packages/ui/src/tools/catalog.test.ts` uses for a
 * requirement's settings section. Adding a surface or a size means adding it
 * here; until then a definition that names it fails this file rather than
 * reaching a grid that cannot lay it out.
 */
const SURFACES = ['project', 'server', 'home'] as const satisfies readonly ToolDashboardSurface[];
const SIZES = ['metric', 'wide', 'panel'] as const satisfies readonly ToolDashboardCardSize[];

const ids = (entries: readonly { id: ToolDashboardCardId }[]): ToolDashboardCardId[] => entries.map((e) => e.id);

/** A tool the catalog does not offer, when there is one — the parked case below skips without it. */
const parked: ToolId | undefined = TOOL_IDS.find((id) => !isOfferedTool(id) && !TOOLS[id].supersededBy);

// A handful of real card ids, typed against the derived union so that renaming
// a card's key breaks this file rather than quietly making a case vacuous.
const REVIEW: ToolDashboardCardId = 'todo:review';
const AWAITING: ToolDashboardCardId = 'deploy:awaiting';
const OPEN: ToolDashboardCardId = 'todo:open';
const ACTIVE_JOBS: ToolDashboardCardId = 'jobs:active';

describe('the declared cards', () => {
  it('gives every card a unique id, and hands the same entry back for it', () => {
    const seen = new Set<string>();
    for (const entry of TOOL_DASHBOARD_CARD_ENTRIES) {
      expect(seen.has(entry.id), `two cards claim the id ${entry.id}`).toBe(false);
      seen.add(entry.id);
      // The id is derived from its parts and resolves to the very same object,
      // so a lookup and a scan can never disagree about a card.
      expect(dashboardCardId(entry.tool, entry.spec.key)).toBe(entry.id);
      expect(dashboardCardById(entry.id)).toBe(entry);
    }
    expect(seen.size).toBe(TOOL_DASHBOARD_CARD_ENTRIES.length);
  });

  it('answers nothing for a string that is not a card, or for something that is not a string', () => {
    // A saved arrangement is user data off the wire: it can name a card that
    // was renamed away, a tool id on its own, or anything at all.
    expect(dashboardCardById('todo:gone')).toBeUndefined();
    expect(dashboardCardById('todo')).toBeUndefined();
    expect(dashboardCardById('')).toBeUndefined();
    expect(dashboardCardById('todo:open:extra')).toBeUndefined();
    expect(dashboardCardById(undefined)).toBeUndefined();
    expect(dashboardCardById(null)).toBeUndefined();
    expect(dashboardCardById(42)).toBeUndefined();
    expect(dashboardCardById({ id: 'todo:open' })).toBeUndefined();
  });

  it('never rewrites a live tool’s unknown card onto another tool', () => {
    expect(resolveDashboardCardId('todo:requests')).toBeUndefined();
    expect(resolveDashboardCardId('todo')).toBeUndefined();
    expect(resolveDashboardCardId(42)).toBeUndefined();
  });

  it('declares a real surface, a real size, a heading and a key unique within its tool', () => {
    const keysByTool = new Map<ToolId, Set<string>>();
    for (const { id, tool, spec } of TOOL_DASHBOARD_CARD_ENTRIES) {
      expect(spec.key, `${id} has no key`).toBeTruthy();
      expect(spec.title, `${id} has no heading`).toBeTruthy();
      expect(spec.surfaces.length, `${id} belongs on no dashboard`).toBeGreaterThan(0);
      for (const surface of spec.surfaces) {
        expect(SURFACES, `${id} names unknown surface "${surface}"`).toContain(surface);
      }
      expect(SIZES, `${id} names unknown size "${spec.size}"`).toContain(spec.size);
      // Unique WITHIN the tool is what makes `${toolId}:${key}` unique across
      // the product; two tools may both have a `review` card.
      const keys = keysByTool.get(tool) ?? new Set<string>();
      expect(keys.has(spec.key), `${tool} declares the key "${spec.key}" twice`).toBe(false);
      keys.add(spec.key);
      keysByTool.set(tool, keys);
    }
  });

});

describe('the default order', () => {
  it('is weight order, low first: the business row, then the work row, then the panels', () => {
    const weights = TOOL_DASHBOARD_CARD_ENTRIES.map((e) => e.spec.weight);
    expect(weights).toEqual([...weights].sort((a, b) => a - b));
    // And the sizes fall out of it, which is the reason the order is a rule
    // rather than a list: the panels are last, after every figure. (`wide`
    // is not segregated — Traffic is a figure like its neighbours, it simply
    // needs two cells for its sparkline — so only the panels are asserted.)
    const firstPanel = TOOL_DASHBOARD_CARD_ENTRIES.findIndex((e) => e.spec.size === 'panel');
    expect(firstPanel).toBeGreaterThan(0);
    expect(TOOL_DASHBOARD_CARD_ENTRIES.slice(firstPanel).every((e) => e.spec.size === 'panel')).toBe(true);
  });

  it('breaks a tie on weight with the catalog\'s own tool order, not on whatever the flatten produced', () => {
    // Nothing in the catalog shares a weight today, so this asserts the RULE
    // rather than waiting for a collision: a STABLE sort by weight alone over
    // the catalog-ordered cards is the same thing said a different way, and it
    // is the order the entries must already be in.
    const stable = TOOL_IDS
      .flatMap((tool) => (TOOLS[tool].dashboard ?? []).map((spec) => dashboardCardId(tool, spec.key)))
      .map((id) => dashboardCardById(id)!)
      .sort((a, b) => a.spec.weight - b.spec.weight);
    expect(ids(stable)).toEqual(ids(TOOL_DASHBOARD_CARD_ENTRIES));

    // And the guard for the day two cards do land on the same weight: their
    // tools stay in catalog order, so two reads never shuffle them.
    for (let i = 1; i < TOOL_DASHBOARD_CARD_ENTRIES.length; i += 1) {
      const before = TOOL_DASHBOARD_CARD_ENTRIES[i - 1]!;
      const after = TOOL_DASHBOARD_CARD_ENTRIES[i]!;
      if (before.spec.weight !== after.spec.weight) continue;
      expect(
        TOOL_IDS.indexOf(before.tool),
        `${before.id} and ${after.id} share a weight but are not in catalog order`,
      ).toBeLessThanOrEqual(TOOL_IDS.indexOf(after.tool));
    }
  });
});

describe('dashboardCardsFor', () => {
  it('gives a surface only the cards that named it', () => {
    for (const surface of SURFACES) {
      for (const entry of dashboardCardsFor(surface)) {
        expect(entry.spec.surfaces, `${entry.id} was offered to ${surface}`).toContain(surface);
      }
    }
    // Every card belongs on the project Overview.
    expect(ids(dashboardCardsFor('project'))).toEqual(ids(TOOL_DASHBOARD_CARD_ENTRIES));
    // A server dashboard's project card is three columns wide, so a panel
    // would be the whole of it — none is declared there, and the two that are
    // project-only stay project-only.
    expect(ids(dashboardCardsFor('server'))).not.toContain('jobs:needsHelp');
    expect(ids(dashboardCardsFor('server'))).not.toContain('todo:reviewList');
    // Not "every card here is one cell" — Traffic is `wide`, because a
    // sparkline has a minimum readable width and squeezing it into a third
    // of a project card overflowed the column onto its neighbours. The rule
    // is that nothing here fills the card's whole width.
    expect(dashboardCardsFor('server').every((e) => e.spec.size !== 'panel')).toBe(true);
  });

  it('gives the account dashboard nothing, because it cannot read a per-user tool layout', () => {
    // Home's figures come from the BE aggregate, which has no way to reach a
    // layout held on a workspace server. Declaring a `home` card would draw it
    // for everyone regardless of their tools — so no tool declares one.
    expect(dashboardCardsFor('home')).toEqual([]);
  });

  it('narrows to the tools a user has, keeping the default order', () => {
    expect(ids(dashboardCardsFor('project', ['todo', 'jobs']))).toEqual([
      'todo:open', 'todo:review', 'jobs:active', 'jobs:needsHelp', 'todo:reviewList',
    ]);
    // The narrowing is by TOOL, and a tool that declares no card contributes
    // none rather than erroring.
    expect(dashboardCardsFor('project', ['files', 'editor'])).toEqual([]);
  });

  it('treats an empty `enabled` as "this user has nothing", NOT as "no filter"', () => {
    // The distinction is the whole feature: `undefined` is a caller with no
    // notion of enablement (the catalog's own answer), `[]` is a caller who
    // looked and found nothing. Collapsing them would put every tool's figures
    // on the dashboard of someone with an empty strip.
    expect(dashboardCardsFor('project').length).toBeGreaterThan(0);
    expect(dashboardCardsFor('project', [])).toEqual([]);
    expect(dashboardCardsFor('server', [])).toEqual([]);
  });
});

describe('orderDashboardCards', () => {
  it('puts the saved order first, exactly as it was saved', () => {
    expect(orderDashboardCards([REVIEW, AWAITING, OPEN], [OPEN, REVIEW, AWAITING])).toEqual([OPEN, REVIEW, AWAITING]);
  });

  it('SLOTS a card the saved order never heard of at its catalog place, rather than appending it', () => {
    // defaults a,b,c with a,c saved: b goes back before c — the first card
    // declared after it that has already been placed — and lands in the middle
    // of a list it was never part of. Appending (what `reordered` does for the
    // tab lists) would put it last, which is the regression this rule prevents.
    expect(orderDashboardCards([REVIEW, AWAITING, OPEN], [OPEN, REVIEW])).toEqual([AWAITING, OPEN, REVIEW]);
    expect(orderDashboardCards([REVIEW, AWAITING, OPEN], [OPEN, REVIEW])).not.toEqual([OPEN, REVIEW, AWAITING]);
  });

  it('drops a saved id that names no card at all', () => {
    // A renamed or deleted card, and outright junk: a saved arrangement is
    // user data that outlives the catalog it was written against.
    expect(orderDashboardCards([REVIEW, OPEN], ['todo:retired', 'nonsense', '', OPEN])).toEqual([REVIEW, OPEN]);
  });

  it('leaves out a saved card the caller did not offer, without forgetting where it was', () => {
    // Most often a disabled tool's card. It is absent from the OUTPUT, and the
    // saved list itself is untouched — so turning that tool back on restores
    // the place the user had put its cards.
    const saved = [REVIEW, AWAITING, OPEN];
    expect(orderDashboardCards([OPEN, ACTIVE_JOBS], saved)).toEqual([OPEN, ACTIVE_JOBS]);
    expect(saved).toEqual([REVIEW, AWAITING, OPEN]);
  });

  it('collapses a duplicate to its first mention', () => {
    // A drag that raced a save can name a card twice; the first place wins.
    expect(orderDashboardCards([REVIEW, AWAITING], [AWAITING, REVIEW, AWAITING])).toEqual([AWAITING, REVIEW]);
  });

  it('gives back the defaults, in order, for a user who has never arranged anything', () => {
    const defaults = [REVIEW, AWAITING, OPEN];
    const out = orderDashboardCards(defaults, []);
    expect(out).toEqual(defaults);
    expect(out).not.toBe(defaults);
  });

  it('mutates neither input', () => {
    const defaults = [REVIEW, AWAITING, OPEN];
    const saved = [OPEN, 'todo:retired'];
    orderDashboardCards(defaults, saved);
    expect(defaults).toEqual([REVIEW, AWAITING, OPEN]);
    expect(saved).toEqual([OPEN, 'todo:retired']);
  });
});

describe('enabledTools — what the user actually has on screen', () => {
  it('credits a user who has never arranged this project with the defaults, not with nothing', () => {
    expect(enabledTools(undefined)).toEqual([...DEFAULT_STRIP_TOOLS]);
    // A copy, so a caller that sorts or splices its answer cannot corrupt the
    // catalog's own list for everybody else.
    expect(enabledTools(undefined)).not.toBe(DEFAULT_STRIP_TOOLS);
  });

  it('falls back rather than reporting an empty strip when nothing in the layout is usable', () => {
    expect(enabledTools([])).toEqual([...DEFAULT_STRIP_TOOLS]);
    expect(enabledTools(['nonsense', 'also-nonsense'])).toEqual([...DEFAULT_STRIP_TOOLS]);
  });

  it('migrates the retired ids to the tool they were folded into', () => {
    // `pulls` is the old Pull Requests tab, now a sub-tab of Git (`commits`);
    // `members` and `crm` were merged into the one Users tool.
    // Users is parked, so its retired ids migrate and then drop with it.
    expect(enabledTools(['pulls'])).toEqual(['commits']);
    expect(enabledTools(['members', 'jobs'])).toEqual(isOfferedTool('users') ? ['users', 'jobs'] : ['jobs']);
    expect(enabledTools(['crm', 'jobs'])).toEqual(isOfferedTool('users') ? ['users', 'jobs'] : ['jobs']);
  });

  it('drops junk and collapses duplicates, keeping the first mention', () => {
    // `pulls` and `commits` both resolve to Git: the migration happens before
    // the dedupe, so a layout naming both keeps one tab, where the first was.
    expect(enabledTools(['todo', 'pulls', 'todo', '', 'nonsense', 'jobs'])).toEqual(['todo', 'commits', 'jobs']);
    expect(enabledTools(['pulls', 'jobs', 'commits'])).toEqual(['commits', 'jobs']);
  });

  it('drops a parked tool: the library does not offer it, so it is not a tab to count', () => {
    if (!parked) return;
    expect(enabledTools(['jobs', parked])).toEqual(['jobs']);
  });

  it('keeps the CALLER\'S order, not the catalog\'s — the strip is what the user arranged', () => {
    // Catalog order runs overview, jobs, … , reports; this user dragged theirs
    // the other way round, and a dashboard reading their strip must see that.
    expect(enabledTools(['reports', 'jobs', 'overview'])).toEqual(['reports', 'jobs', 'overview']);
    expect(TOOL_IDS.indexOf('reports')).toBeGreaterThan(TOOL_IDS.indexOf('overview'));
  });
});

describe('storedLayoutTools — the strip a stored layout puts on screen', () => {
  it('reads a strip only when it is marked as the user\'s arrangement', () => {
    expect(storedLayoutTools({ stripTabs: ['jobs', 'deploy'], stripArranged: true })).toEqual(['jobs', 'deploy']);
    // Unmarked: a snapshot of some day's defaults that an older client wrote.
    expect(storedLayoutTools({ stripTabs: ['jobs', 'deploy'] })).toEqual([...DEFAULT_STRIP_TOOLS]);
    expect(storedLayoutTools(null)).toEqual([...DEFAULT_STRIP_TOOLS]);
  });

  it('counts a legacy sidebar pin as a tab, as the client does — but not the old Workbench row', () => {
    expect(storedLayoutTools({ pinnedTabs: ['overview', 'reports', 'pulls'] }))
      .toEqual([...DEFAULT_STRIP_TOOLS, 'reports', 'commits']);
    expect(storedLayoutTools({ stripTabs: ['jobs'], stripArranged: true, pinnedTabs: ['overview', 'jobs'] })).toEqual(['jobs']);
  });

  it('a cleared pin list (what every save now writes) adds nothing', () => {
    expect(storedLayoutTools({ stripTabs: ['jobs'], stripArranged: true, pinnedTabs: [] })).toEqual(['jobs']);
  });
});

describe('legacyPinnedTools — the tools a retired sidebar pin list keeps on the strip', () => {
  it('is empty for no list or an empty list', () => {
    expect(legacyPinnedTools(undefined)).toEqual([]);
    expect(legacyPinnedTools([])).toEqual([]);
  });

  it('keeps the stored order, skipping overview (the fixed Workbench row, never a pin)', () => {
    expect(legacyPinnedTools(['deploy', 'overview', 'jobs'])).toEqual(['deploy', 'jobs']);
    expect(legacyPinnedTools(['overview'])).toEqual([]);
  });

  it('migrates retired aliases, then dedupes — first mention wins', () => {
    // `pulls` resolves to Git (`commits`), so naming both keeps one.
    expect(legacyPinnedTools(['pulls', 'deploy', 'commits'])).toEqual(['commits', 'deploy']);
    // The retired `chat` tab has no successor and drops.
    expect(legacyPinnedTools(['chat', 'jobs'])).toEqual(['jobs']);
  });

  it('drops junk and non-string entries', () => {
    expect(legacyPinnedTools(['', 'nonsense', 42, null, { id: 'jobs' }, 'deploy'])).toEqual(['deploy']);
  });

  it('drops a parked tool: it is not offered, so it is never a tab', () => {
    if (!parked) return;
    expect(legacyPinnedTools([parked, 'jobs'])).toEqual(['jobs']);
  });
});
