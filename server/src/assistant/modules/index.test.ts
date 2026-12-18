/**
 * The module registry: `get_project_readiness` fans out to every module and
 * never lets one broken module hide the others; `renderModuleDescriptions`
 * is what the system prompt shows; the tool registry advertises module
 * tools next to its built-ins.
 */
import { describe, it, expect } from 'vitest';
import { READ_TOOL, ACTION_TOOL, ASSISTANT_CLIENT_TOOLS, ASSISTANT_UNATTENDED_TOOLS } from '@runhq/server-protocol';
import { AssistantToolRegistry, type AssistantWorkspaceReads } from '../AssistantToolRegistry.js';
import { unavailable, type AssistantModule, type ModuleContext, type ServerTool, type ToolContext } from './types.js';
import { buildModules, readinessTool, renderModuleDescriptions } from './index.js';

const reads: AssistantWorkspaceReads = {
  serverName: () => 'Acme',
  listProjects: () => [{ id: 'p1', serverId: 's1', name: 'Widget', baseBranch: 'main', github: null } as any],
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
const ctx: ToolContext = { caller, authToken: 'tok', channelId: null, unattended: false, reads, serverId: 's1' };

/** A module whose readiness resolves; its one tool echoes the context it ran with. */
function readyModule(seen: ModuleContext[] = []): AssistantModule {
  const tool: ServerTool = {
    definition: {
      name: 'tasks_probe',
      label: 'Probing tasks',
      annotations: READ_TOOL,
      description: 'A test-only read that reports which server it ran on.',
      input_schema: { type: 'object', properties: {} },
    },
    run: async (_input, c) => ({ ok: true, result: { serverId: c.serverId, token: c.authToken, user: c.caller.userId, channel: c.channelId }, summary: 'Probed' }),
  };
  return {
    id: 'tasks',
    describe: 'Tasks are the project todo list.',
    readiness: async (c) => {
      seen.push(c);
      return { state: 'ready', summary: 'Tasks: 3 open.', missing: [], facts: { open: 3 } };
    },
    tools: [tool],
  };
}

/** A module whose readiness throws — the registry must report it, not die. */
const brokenModule: AssistantModule = {
  id: 'revenue',
  describe: 'Revenue: payments synced from Stripe.',
  readiness: async () => {
    throw new Error('stripe exploded');
  },
  tools: [],
};

describe('readinessTool', () => {
  it('returns every module keyed by id and turns a thrown readiness into `unavailable`', async () => {
    const seen: ModuleContext[] = [];
    const tool = readinessTool([readyModule(seen), brokenModule]);
    expect(tool.definition.name).toBe('get_project_readiness');
    expect(tool.definition.label).toBe('Checking what is set up');
    expect(tool.definition.annotations).toEqual(READ_TOOL);

    const r = await tool.run({ projectId: 'p1' }, ctx);
    expect(r.ok).toBe(true);
    expect(r.summary).toBe('Checked readiness of 2 modules');
    const modules = (r.result as { modules: Record<string, unknown> }).modules;
    expect(modules.tasks).toEqual({ state: 'ready', summary: 'Tasks: 3 open.', missing: [], facts: { open: 3 } });
    expect(modules.revenue).toEqual({ state: 'unavailable', summary: 'stripe exploded', missing: [] });
    // Each module saw the caller's context plus the project it was asked about.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ projectId: 'p1', authToken: 'tok', serverId: 's1', caller });
  });

  it('rejects a missing or unknown project without running any module', async () => {
    const seen: ModuleContext[] = [];
    const tool = readinessTool([readyModule(seen)]);
    expect(await tool.run({}, ctx)).toEqual({ ok: false, result: { error: 'projectId is required' }, summary: 'Missing project id' });
    expect(await tool.run({ projectId: 'nope' }, ctx)).toEqual({ ok: false, result: { error: 'No such project' }, summary: 'Unknown project' });
    expect(seen).toHaveLength(0);
  });

  it('pluralises the summary for one module', async () => {
    const r = await readinessTool([readyModule()]).run({ projectId: 'p1' }, ctx);
    expect(r.summary).toBe('Checked readiness of 1 module');
  });
});

describe('renderModuleDescriptions', () => {
  it('renders every module`s describe block under its id', () => {
    const text = renderModuleDescriptions([readyModule(), brokenModule]);
    expect(text).toContain('Tasks are the project todo list.');
    expect(text).toContain('Revenue: payments synced from Stripe.');
    expect(text.split('\n')[0]).toBe('- tasks: Tasks are the project todo list.');
  });

  it('says so when no module is registered', () => {
    expect(renderModuleDescriptions([])).toContain('none');
  });
});

describe('readiness helpers', () => {
  it('unavailable() carries the reason with no steps', () => {
    expect(unavailable('boom')).toEqual({ state: 'unavailable', summary: 'boom', missing: [] });
  });
});

describe('AssistantToolRegistry with modules', () => {
  const registry = new AssistantToolRegistry(reads, { serverId: 's1', modules: [readyModule(), brokenModule] });

  it('advertises built-ins, module tools, get_project_readiness, then the client tools', () => {
    const names = registry.definitions().map((d) => d.name);
    expect(names).toContain('tasks_probe');
    expect(names).toContain('get_project_readiness');
    expect(names).toContain('get_workspace_overview');
    // Server tools first, client actions last — the order the model reads them in.
    const firstClient = names.indexOf(ASSISTANT_CLIENT_TOOLS[0].name);
    expect(names.indexOf('get_project_readiness')).toBeLessThan(firstClient);
    expect(names.indexOf('tasks_probe')).toBeLessThan(names.indexOf('get_project_readiness'));
    expect(registry.isServerTool('tasks_probe')).toBe(true);
    expect(registry.isServerTool('get_project_readiness')).toBe(true);
    expect(registry.definition('tasks_probe')?.label).toBe('Probing tasks');
  });

  it('runs a module tool with the full ToolContext, including the requester`s token', async () => {
    const r = await registry.runServerTool('tasks_probe', {}, caller, 'tok');
    expect(r).toEqual({ ok: true, result: { serverId: 's1', token: 'tok', user: 'u1', channel: null }, summary: 'Probed' });
  });

  it('fills the context with the chat the turn is running in, so a tool can default to "this chat"', async () => {
    const r = await registry.runServerTool('tasks_probe', {}, caller, 'tok', 'room1');
    expect((r.result as { channel: string | null }).channel).toBe('room1');
    // A turn with no room (the dock) says so rather than leaving it undefined.
    const dock = await registry.runServerTool('tasks_probe', {}, caller, 'tok', null);
    expect((dock.result as { channel: string | null }).channel).toBeNull();
  });

  it('offers an UNATTENDED turn only the actions that run without a browser', () => {
    const attended = registry.definitions().map((d) => d.name);
    const unattended = registry.definitions({ unattended: true }).map((d) => d.name);

    // Every server tool is still there: a read is a read whether or not
    // anyone is watching.
    const serverTools = attended.filter((n) => registry.isServerTool(n));
    expect(unattended.filter((n) => registry.isServerTool(n))).toEqual(serverTools);

    // The client half narrows to exactly the protocol's unattended set.
    expect(unattended.filter((n) => !registry.isServerTool(n))).toEqual(ASSISTANT_UNATTENDED_TOOLS.map((t) => t.name));
    expect(unattended).toContain('create_job');
    expect(unattended).not.toContain('navigate');
    expect(attended).toContain('navigate');
    // `definitions()` and `definitions({})` are the attended list — the
    // narrowing never happens by accident.
    expect(registry.definitions({}).map((d) => d.name)).toEqual(attended);
  });

  it('runs get_project_readiness through the registry', async () => {
    const r = await registry.runServerTool('get_project_readiness', { projectId: 'p1' }, caller, null);
    expect(r.ok).toBe(true);
    expect(Object.keys((r.result as { modules: Record<string, unknown> }).modules).sort()).toEqual(['revenue', 'tasks']);
  });

  it('refuses two tools with the same name — a module that shadows a built-in is a programming error', () => {
    const shadow: AssistantModule = {
      id: 'jobs',
      describe: 'x',
      readiness: async () => unavailable('x'),
      tools: [{ definition: { name: 'get_workspace_overview', label: 'x', annotations: ACTION_TOOL, description: 'shadows the built-in get_workspace_overview', input_schema: { type: 'object', properties: {} } }, run: async () => ({ ok: true, result: {}, summary: '' }) }],
    };
    expect(() => new AssistantToolRegistry(reads, { serverId: 's1', modules: [shadow] })).toThrow(/get_workspace_overview/);
  });
});

describe('buildModules', () => {
  it('builds from an empty deps object (each module task fills its own)', () => {
    expect(Array.isArray(buildModules({}))).toBe(true);
  });
});
