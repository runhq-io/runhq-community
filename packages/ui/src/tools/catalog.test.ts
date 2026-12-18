/**
 * The tool catalog's invariants.
 *
 * The catalog is data — a definition file per tool — and every surface in the
 * product reads it: the strip, the pane's rows, the library page, the URL
 * router, the chat agent's navigate schema. So the things that cannot be
 * expressed in its types are asserted here, once.
 *
 * One of them exists because a boundary blocks the type system: a tool's
 * REQUIREMENT names a project-settings section as a plain string, because
 * `@runhq/server-protocol` cannot import the client's registry. This is what
 * pins the two together, the same way `ASSISTANT_PR_MERGE_METHODS` is pinned
 * to the UI's `MergeMethod`.
 *
 * The other boundary is this package's own: everything the views import comes
 * through `./index`, so the dashboard API is asserted to arrive here as the
 * catalog's own bindings rather than as a second implementation that drifts.
 * What those functions DO is asserted where they live,
 * `packages/protocol/src/tools/catalog.dashboard.test.ts`.
 *
 * The icon map is asserted where it lives, in `client/src/tools/icons.test.ts`.
 */
import { describe, it, expect } from 'vitest';
import * as protocol from '@runhq/server-protocol';
import { isAssistantAnchor } from '@runhq/server-protocol';
import { parseProjectSettingsTarget } from '../stores/appStore';
import {
  DEFAULT_STRIP_TOOLS,
  DEFAULT_TOOL,
  OFFERED_TOOL_IDS,
  TOOLS,
  TOOL_CATEGORIES,
  TOOL_CATEGORY_IDS,
  TOOL_DASHBOARD_CARD_ENTRIES,
  TOOL_DEFINITIONS,
  TOOL_IDS,
  dashboardCardById,
  dashboardCardId,
  dashboardCardsFor,
  enabledTools,
  isOfferedTool,
  isToolId,
  orderDashboardCards,
  resolveToolId,
  retiredToolSection,
  retiredToolSettings,
  searchTools,
  toolActivityCount,
  toolWaitingTitle,
  toolById,
  type ToolId,
} from './index';

describe('the catalog itself', () => {
  it('has a definition, a label, a segment and a summary for every tool', () => {
    for (const id of TOOL_IDS) {
      expect(TOOLS[id], `missing definition for ${id}`).toBeTruthy();
      expect(TOOLS[id].label, `missing label for ${id}`).toBeTruthy();
      expect(TOOLS[id].segment, `missing segment for ${id}`).toBeTruthy();
      expect(TOOLS[id].summary, `missing summary for ${id}`).toBeTruthy();
    }
  });

  it('gives every tool a unique id and a unique URL segment', () => {
    expect(new Set(TOOL_IDS).size).toBe(TOOL_IDS.length);
    const segments = TOOL_DEFINITIONS.map((t) => t.segment);
    expect(new Set(segments).size).toBe(segments.length);
  });

  it('puts every tool on a declared shelf', () => {
    const shelves = new Set<string>(TOOL_CATEGORY_IDS);
    for (const id of TOOL_IDS) expect(shelves.has(TOOLS[id].category), `${id} has no shelf`).toBe(true);
    // And every shelf is described, so the library can head it.
    expect(TOOL_CATEGORIES.map((c) => c.id)).toEqual([...TOOL_CATEGORY_IDS]);
    for (const category of TOOL_CATEGORIES) expect(category.label && category.description).toBeTruthy();
  });

  it('names a real settings section (and tab), and a real anchor, in every requirement', () => {
    for (const id of TOOL_IDS) {
      for (const requirement of TOOLS[id].requires ?? []) {
        // Round-trips through the parse boundary unchanged: a real section,
        // a tab only where the section has one, and never a retired alias.
        const { section, tab } = requirement;
        expect(parseProjectSettingsTarget(section, tab), `${id} requires unknown settings place "${section}${tab ? `/${tab}` : ''}"`)
          .toEqual(tab ? { section, tab } : { section });
        expect(requirement.what, `${id} requirement has no wording`).toBeTruthy();
        if (requirement.focus !== undefined) {
          expect(isAssistantAnchor(requirement.focus), `${id} requires unknown anchor "${requirement.focus}"`).toBe(true);
        }
      }
    }
  });

});

describe('what the defaults derive to', () => {
  it('offers every tool that is not parked, in catalog order', () => {
    expect(OFFERED_TOOL_IDS).toEqual(TOOL_IDS.filter((id) => TOOLS[id].status !== 'parked'));
    expect(OFFERED_TOOL_IDS.every(isOfferedTool)).toBe(true);
    // The Editor is parked today (ee/toolCatalog.test.ts: the cloud's parked tools).
    expect(isOfferedTool('editor')).toBe(false);
  });

  it('serves Tickets at /tickets and still opens it from the old /todo segment', () => {
    expect(TOOLS.todo.segment).toBe('tickets');
    expect(resolveToolId('tickets')).toBe('todo');
    expect(resolveToolId('todo')).toBe('todo');
  });

  // A new project starts on the tools the work flows through — files in,
  // deploys out — plus Settings; everything else waits in the library until
  // someone adds it.
  it('starts the strip on the tools the work flows through', () => {
    expect(DEFAULT_STRIP_TOOLS).toEqual(['overview', 'jobs', 'preview', 'todo', 'files', 'deploy', 'settings']);
  });

  it('opens a project on Overview', () => {
    expect(DEFAULT_TOOL).toBe('overview');
  });
});

describe('resolving an id', () => {
  it('accepts a live id and refuses anything else', () => {
    expect(isToolId('jobs')).toBe(true);
    expect(isToolId('nope')).toBe(false);
    expect(isToolId(undefined)).toBe(false);
  });

  it('migrates the retired ids to where they live now', () => {
    expect(resolveToolId('pulls')).toBe('commits');
    expect(retiredToolSection('pulls')).toBeUndefined();
    expect(retiredToolSettings('pulls')).toBeUndefined();
    // `agents` and `chat` retired with no successor — they are not tools.
    expect(resolveToolId('agents')).toBeUndefined();
    expect(resolveToolId('chat')).toBeUndefined();
  });

  it('looks a definition up through the same migration', () => {
    expect(toolById('pulls')?.label).toBe('Git');
    expect(toolById('nope')).toBeUndefined();
  });
});

describe('the activity count\'s wording', () => {
  it('words the one tool that declares a count, singular and plural', () => {
    expect(toolActivityCount('jobs', 1)).toEqual({ text: '(1 working)', title: '1 job actively working' });
    expect(toolActivityCount('jobs', 3)).toEqual({ text: '(3 working)', title: '3 jobs actively working' });
  });

  it('words nothing for a tool that carries no count, or for no count', () => {
    expect(toolActivityCount('files', 3)).toBeNull();
    expect(toolActivityCount('jobs', 0)).toBeNull();
  });

  it('is the ONLY tool with a count, and no tool carries a waiting pill', () => {
    expect(TOOL_IDS.filter((id) => TOOLS[id].activity !== undefined)).toEqual(['jobs']);
    // Jobs' "waiting to be merged" pill went too: it is a filter in the list.
    expect(TOOL_IDS.filter((id) => TOOLS[id].waiting !== undefined)).toEqual([]);
    for (const id of TOOL_IDS) {
      if (id === 'jobs') continue;
      expect(toolActivityCount(id, 7), `${id} must carry no count`).toBeNull();
      expect(toolWaitingTitle(id, 7), `${id} must carry no pill`).toBeNull();
    }
  });

});

describe('search', () => {
  it('keeps the catalog order when nothing is typed', () => {
    expect(searchTools('')).toEqual([...OFFERED_TOOL_IDS]);
    expect(searchTools('   ')).toEqual([...OFFERED_TOOL_IDS]);
  });

  it('ranks the name above a keyword, and a keyword above the prose', () => {
    // "Git" is a label AND one of its own keywords; nothing else is named it.
    expect(searchTools('git')[0]).toBe('commits');
    // Nothing is LABELLED ship — Deploy declares it as a keyword, and the
    // Overview only says it in its prose ("what shipped").
    expect(searchTools('ship')).toEqual(['deploy', 'overview']);
    // Revenue declares "stripe" too, but it is parked: only Settings' prose is left.
    expect(searchTools('stripe')).toEqual(['settings']);
  });

  it('finds a tool by a word that is not in its name', () => {
    expect(searchTools('pull request')).toContain('commits');
    // Errors folded into Reports, which carries its words.
    expect(searchTools('sentry')).toContain('reports');
  });

  it('never offers a parked tool, and answers nothing for a miss', () => {
    expect(searchTools('editor')).not.toContain('editor');
    // Analytics and Evolve are parked: their words find nothing.
    expect(searchTools('funnel')).toEqual([]);
    expect(searchTools('ab test')).toEqual([]);
    expect(searchTools('zzzznope')).toEqual([]);
  });

  it('searches only the list it is given, when it is given one', () => {
    expect(searchTools('git', ['jobs', 'todo'])).toEqual([]);
    expect(searchTools('job', ['jobs', 'todo'])).toEqual(['jobs']);
  });
});

describe('the dashboard cards, as the views reach them', () => {
  it('re-exports the catalog\'s own dashboard bindings, not a copy of them', () => {
    // Every one of these is named in `packages/ui/src/index.ts` as part of
    // what the client may import; a rename in the protocol package that this
    // barrel did not follow is an undefined at runtime, which a `toBe` against
    // the source catches at the boundary instead of in a view.
    expect(dashboardCardId).toBe(protocol.dashboardCardId);
    expect(dashboardCardById).toBe(protocol.dashboardCardById);
    expect(dashboardCardsFor).toBe(protocol.dashboardCardsFor);
    expect(orderDashboardCards).toBe(protocol.orderDashboardCards);
    expect(enabledTools).toBe(protocol.enabledTools);
    expect(TOOL_DASHBOARD_CARD_ENTRIES).toBe(protocol.TOOL_DASHBOARD_CARD_ENTRIES);
    expect(TOOL_DASHBOARD_CARD_ENTRIES.length).toBeGreaterThan(0);
  });

  it('shows a new project the cards of its default tools, and hides a parked tool\'s', () => {
    for (const { id } of TOOL_DASHBOARD_CARD_ENTRIES) {
      expect(dashboardCardById(id)?.spec.title, `${id} has no heading`).toBeTruthy();
    }
    // A brand-new project's dashboards are those of the tools it starts with
    // — never empty — and a tool's cards come and go with its tab.
    const strip = new Set<ToolId>(DEFAULT_STRIP_TOOLS);
    for (const surface of ['project', 'server'] as const) {
      const shown = dashboardCardsFor(surface, enabledTools(undefined));
      expect(shown.length, `a new project's ${surface} dashboard is empty`).toBeGreaterThan(0);
      expect(shown.every((e) => strip.has(e.tool))).toBe(true);
    }
    const withoutDeploy = DEFAULT_STRIP_TOOLS.filter((t) => t !== 'deploy');
    expect(dashboardCardsFor('project', enabledTools(withoutDeploy)).some((e) => e.tool === 'deploy')).toBe(false);
    expect(dashboardCardsFor('project', enabledTools([...withoutDeploy, 'deploy'])).some((e) => e.tool === 'deploy')).toBe(true);
    // A parked tool keeps its card declarations — unparking it brings them
    // back — but `enabledTools` drops it, so no layout, saved or default, can
    // put one of its cards on a dashboard.
    for (const { id, tool } of TOOL_DASHBOARD_CARD_ENTRIES) {
      if (isOfferedTool(tool)) continue;
      for (const enabled of [enabledTools(undefined), enabledTools([tool]), enabledTools([...TOOL_IDS])]) {
        expect(dashboardCardsFor('project', enabled).some((e) => e.id === id), `${id} shown while ${tool} is parked`).toBe(false);
        expect(dashboardCardsFor('server', enabled).some((e) => e.id === id), `${id} shown while ${tool} is parked`).toBe(false);
      }
    }
  });

  it('answers a surface, narrowed to the tools a user has, through this barrel', () => {
    // A smoke test over live wiring rather than over the rule: the rule's own
    // cases live in the protocol package.
    expect(dashboardCardsFor('project').length).toBeGreaterThan(0);
    expect(dashboardCardsFor('project', ['todo']).every((e) => e.tool === 'todo')).toBe(true);
    expect(dashboardCardsFor('project', [])).toEqual([]);
    const cards = dashboardCardsFor('project').map((e) => e.id);
    expect(orderDashboardCards(cards, [])).toEqual(cards);
  });

  it('slots an unarranged card back at its CATALOG place, not at the end', () => {
    const [first, second, third] = dashboardCardsFor('project').map((e) => e.id);
    expect(orderDashboardCards([first!, second!, third!], [third!, first!])).toEqual([second!, third!, first!]);
  });
});
