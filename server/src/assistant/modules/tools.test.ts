/**
 * The tools module: readiness is the ASKING USER's own shelf of the catalog
 * (what they have on their strip for this project, what is still in the
 * library), and `list_tools` is the model's only authority on what the
 * product can do at all.
 *
 * The assertions are written against the CATALOG rather than against a
 * transcribed list of tool names, on purpose: this module exists so that a
 * tool added, renamed or parked in `packages/protocol/src/tools/definitions/`
 * reaches the model without anybody remembering to update anything, and a
 * test that spelled the tools out would be exactly the drift it is meant to
 * prevent. The one thing spelled out is the catalog's INVARIANTS — parked
 * tools are never offered, a retired id resolves, an empty layout means the
 * defaults — because those are what the module actually decides.
 */
import { describe, it, expect } from 'vitest';
import {
  DEFAULT_STRIP_TOOLS,
  OFFERED_TOOL_IDS,
  READ_TOOL,
  TOOLS,
  TOOL_IDS,
  enabledTools as catalogEnabledTools,
  isOfferedTool,
  type ToolId,
} from '@runhq/server-protocol';
import type { AssistantWorkspaceReads } from '../AssistantToolRegistry.js';
import type { TabLayout } from '../../services/TabLayoutService.js';
import { buildModules } from './index.js';
import type { ModuleContext, ToolContext } from './types.js';
import { buildToolsModule, enabledTools, toolsReadiness } from './tools.js';

const reads: AssistantWorkspaceReads = {
  serverName: () => 'Acme',
  listProjects: () => [],
  getProject: (id) => (id === 'p1' ? ({ id: 'p1', name: 'Widget' } as any) : null),
  listTasks: async () => [],
  listJobs: () => [],
  getChannel: () => null,
  roomMessages: () => [],
  memberName: () => undefined,
  hasServerPermission: () => true,
  hasChannelPermission: () => true,
};

const caller = { userId: 'u1', userName: 'Ada', isOwner: false };

type Seen = { serverId: string; projectId: string; userId: string };

/**
 * The persisted layout, faked at the one method the module is given
 * (`Pick<TabLayoutService, 'get'>`), recording every lookup so a test can
 * assert WHOSE strip was read.
 */
function layoutStore(layout: TabLayout | null, seen: Seen[] = []) {
  return {
    get: (serverId: string, projectId: string, userId: string) => {
      seen.push({ serverId, projectId, userId });
      return layout;
    },
  };
}

/** A stored layout; a strip given here is one the user arranged (marked, as a current client writes it). */
const stored = (stripTabs?: string[]): TabLayout => ({
  openTabs: ['overview'],
  activeTab: 'overview',
  ...(stripTabs ? { stripTabs, stripArranged: true } : {}),
});

function ctxFor(over: Partial<ToolContext> = {}): ToolContext {
  return { caller, authToken: 'tok', channelId: null, unattended: false, reads, serverId: 's1', ...over };
}

function moduleCtx(over: Partial<ModuleContext> = {}): ModuleContext {
  return { ...ctxFor(), projectId: 'p1', ...over };
}

/** A tool the catalog does not offer, when there is one — the parked cases below skip without it. */
const parked: ToolId | undefined = TOOL_IDS.find((id) => !isOfferedTool(id));

describe('enabledTools — the catalog`s rule, not a second copy of it', () => {
  it('is the catalog`s own function, re-exported, so the two can never drift', () => {
    // It was written here first and then moved: the dashboards ask the same
    // question of the same list, and two copies of "enabled means it is on
    // your strip" would eventually answer differently. The rule's own cases —
    // retired ids, junk, duplicates, parked tools — are asserted where it now
    // lives, in packages/protocol/src/tools/catalog.dashboard.test.ts.
    expect(enabledTools).toBe(catalogEnabledTools);
  });

  it('still answers the case this module was built around: nothing arranged means the defaults', () => {
    expect(enabledTools(undefined)).toEqual([...DEFAULT_STRIP_TOOLS]);
    // A stored layout from a client too old to write `stripTabs` is the same
    // case: their browser shows them the defaults, so the model must not be
    // told they are missing every tool in the product.
    expect(enabledTools(stored().stripTabs)).toEqual([...DEFAULT_STRIP_TOOLS]);
  });

  it('reads an UNMARKED stored strip as the defaults — a snapshot an older client wrote, not a choice', async () => {
    const unmarked: TabLayout = { openTabs: ['overview'], activeTab: 'overview', stripTabs: ['jobs', 'deploy', 'users'] };
    const r = await buildToolsModule({ tabLayoutService: layoutStore(unmarked) }).tools[0].run({ projectId: 'p1' }, ctxFor());
    const result = r.result as { tools: { id: ToolId; enabled: boolean }[] };
    expect(result.tools.filter((t) => t.enabled).map((t) => t.id)).toEqual([...DEFAULT_STRIP_TOOLS]);
  });
});

describe('tools module readiness — reach, not setup', () => {
  it('is ready when every offered tool is already on this user`s strip', async () => {
    const r = toolsReadiness('p1', OFFERED_TOOL_IDS);
    expect(r.state).toBe('ready');
    expect(r.missing).toEqual([]);
    expect(r.facts).toMatchObject({ enabled: OFFERED_TOOL_IDS.length, available: OFFERED_TOOL_IDS.length, notEnabled: '' });
  });

  it('is partial when something is still in the library, and offers it as a step that says where and how', () => {
    const missingOne = OFFERED_TOOL_IDS.filter((id) => id !== 'commits');
    const r = toolsReadiness('p1', missingOne);
    expect(r.state).toBe('partial');
    expect(r.facts).toMatchObject({ enabled: missingOne.length, available: OFFERED_TOOL_IDS.length, notEnabled: 'commits' });
    expect(r.missing).toEqual([
      {
        what: `Enable the ${TOOLS.commits.label} tool`,
        where: { kind: 'tool_library', projectId: 'p1', tool: 'commits' },
        how: TOOLS.commits.summary,
        tool: 'enable_tool',
      },
    ]);
    // The wording must not read as a change to the project or the team.
    expect(r.summary).toContain("this user's strip");
  });

  it('caps the steps and counts the rest in the summary, so a growing catalog cannot flood the prompt', () => {
    const r = toolsReadiness('p1', ['jobs']);
    const notEnabled = OFFERED_TOOL_IDS.filter((id) => id !== 'jobs');
    expect(r.missing.length).toBe(Math.min(6, notEnabled.length));
    expect(r.facts?.notEnabled).toBe(notEnabled.join(', '));
    if (notEnabled.length > 6) expect(r.summary).toContain(`${notEnabled.length - 6} more`);
    // Every step is a real, offered tool pointing at its own card.
    for (const step of r.missing) {
      expect(step.where).toMatchObject({ kind: 'tool_library', projectId: 'p1' });
      const tool = (step.where as { tool?: string }).tool as ToolId;
      expect(OFFERED_TOOL_IDS).toContain(tool);
      expect(step.tool).toBe('enable_tool');
    }
  });

  it('reads the CALLER`s own strip for the project asked about — never a server-wide or another user`s layout', async () => {
    const seen: Seen[] = [];
    const module = buildToolsModule({ tabLayoutService: layoutStore(stored(['jobs', 'commits']), seen) });
    const r = await module.readiness(moduleCtx());
    expect(seen).toEqual([{ serverId: 's1', projectId: 'p1', userId: 'u1' }]);
    expect(r.facts).toMatchObject({ enabled: 2 });
  });

  it('a project this user has never opened reports the defaults, not an empty workspace', async () => {
    const module = buildToolsModule({ tabLayoutService: layoutStore(null) });
    const r = await module.readiness(moduleCtx());
    expect(r.facts).toMatchObject({ enabled: DEFAULT_STRIP_TOOLS.length });
  });
});

describe('list_tools', () => {
  const module = (layout: TabLayout | null) => buildToolsModule({ tabLayoutService: layoutStore(layout) });
  const listTools = (layout: TabLayout | null) => module(layout).tools[0];

  it('is the module`s only tool, and it is a read — nothing here changes a strip', () => {
    const m = module(null);
    expect(m.tools.map((t) => t.definition.name)).toEqual(['list_tools']);
    expect(m.tools.every((t) => t.definition.annotations === READ_TOOL)).toBe(true);
  });

  it('returns the whole offered catalog in the product`s own order, flagged with what this caller has', async () => {
    const tool = listTools(stored(['jobs', 'commits']));
    const r = await tool.run({ projectId: 'p1' }, ctxFor());
    expect(r.ok).toBe(true);
    const result = r.result as { tools: { id: ToolId; enabled: boolean }[]; enabledCount: number; availableCount: number };
    expect(result.tools.map((t) => t.id)).toEqual([...OFFERED_TOOL_IDS]);
    expect(result.tools.filter((t) => t.enabled).map((t) => t.id)).toEqual(['jobs', 'commits']);
    expect(result).toMatchObject({ enabledCount: 2, availableCount: OFFERED_TOOL_IDS.length });
  });

  it('carries the card`s own words so the model can quote them instead of inventing them', async () => {
    const r = await listTools(null).run({ projectId: 'p1' }, ctxFor());
    const row = (r.result as { tools: Record<string, unknown>[] }).tools.find((t) => t.id === 'commits')!;
    expect(row).toMatchObject({
      label: TOOLS.commits.label,
      description: TOOLS.commits.description,
      summary: TOOLS.commits.summary,
      category: TOOLS.commits.category,
      // A static fact about the tool ("Git needs a GitHub repo"), which is
      // what lets the model say what a tool will need before adding it.
      requires: TOOLS.commits.requires,
    });
  });

  it('never offers a parked tool — the library does not, so neither does the chat', async () => {
    if (!parked) return;
    const r = await listTools(stored([parked])).run({ projectId: 'p1' }, ctxFor());
    const ids = (r.result as { tools: { id: ToolId }[] }).tools.map((t) => t.id);
    expect(ids).not.toContain(parked);
  });

  it('ranks the catalog against a query, and says so in the summary', async () => {
    const r = await listTools(null).run({ projectId: 'p1', query: 'sentry' }, ctxFor());
    const ids = (r.result as { tools: { id: ToolId }[] }).tools.map((t) => t.id);
    expect(ids).toContain('reports');
    expect(ids.length).toBeLessThan(OFFERED_TOOL_IDS.length);
    expect(r.summary).toContain('"sentry"');
  });

  it('refuses a project this caller cannot see, and a call with no project, before reading any layout', async () => {
    const seen: Seen[] = [];
    const tool = buildToolsModule({ tabLayoutService: layoutStore(null, seen) }).tools[0];
    expect(await tool.run({}, ctxFor())).toMatchObject({ ok: false, summary: 'Missing project id' });
    expect(await tool.run({ projectId: 'other' }, ctxFor())).toMatchObject({ ok: false, summary: 'Unknown project' });
    expect(seen).toEqual([]);
  });
});

describe('wiring', () => {
  it('is not built at all without the layout dep — a module that cannot read is never advertised', () => {
    expect(() => buildToolsModule({})).toThrow(/tabLayoutService/);
    expect(buildModules({}).map((m) => m.id)).not.toContain('tools');
    expect(buildModules({ tabLayoutService: layoutStore(null) }).map((m) => m.id)).toContain('tools');
  });

  it('describes itself as the library, and points at both the read and the action', () => {
    const { describe: text } = buildToolsModule({ tabLayoutService: layoutStore(null) });
    expect(text).toContain('list_tools');
    expect(text).toContain('enable_tool');
    expect(text).toContain('tool_library');
  });
});
