/**
 * The deploy module: readiness from the project's real deploy config and
 * history, the environment and history reads, and the AI setup analysis —
 * each gated the way the HTTP routes gate them, and each honest about a
 * dependency this server was not wired with.
 */
import type { DeployEnvironmentActor } from '../../services/deployEnvironments/DeployEnvironmentChangeLog.js';
import { describe, it, expect, vi } from 'vitest';
import { ACTION_TOOL, READ_TOOL, type DeployEnvironment, type DeployRecord, type DeploySetupSuggestion } from '@runhq/server-protocol';
import type { AssistantWorkspaceReads } from '../AssistantToolRegistry.js';
import type { ModuleContext, ServerTool, ToolContext } from './types.js';
import { buildDeployModule } from './deploy.js';

const staging: DeployEnvironment = { id: 'env-1', name: 'staging', branch: 'develop', command: 'pnpm deploy:staging', testCommand: 'pnpm test', onDeploySuccess: 'promote', color: '#22d3ee', url: 'https://staging.example.com' };
const production: DeployEnvironment = { id: 'env-2', name: 'production', branch: 'main', command: 'pnpm deploy:prod', onDeploySuccess: 'promote_and_close' };
// A blank branch ships the project's base branch.
const preview: DeployEnvironment = { id: 'env-4', name: 'preview', branch: '', command: 'fly deploy', onDeploySuccess: 'none' };
// A row written before `onDeploySuccess` existed: only the legacy flag is set.
const legacy = { id: 'env-3', name: 'legacy', branch: 'release', command: 'make ship', autoUpdateStatus: true } as unknown as DeployEnvironment;

function record(overrides: Partial<DeployRecord>): DeployRecord {
  return {
    id: 'd1',
    projectId: 'p1',
    environmentId: 'env-2',
    environmentName: 'production',
    branch: 'main',
    command: 'pnpm deploy:prod',
    startedAt: 1_000,
    finishedAt: 2_000,
    outcome: 'success',
    commitSha: 'abc123',
    testOutcome: 'passed',
    logTail: 'should never be returned',
    ...overrides,
  };
}

const history: DeployRecord[] = [
  record({ id: 'd3', startedAt: 5_000, finishedAt: 6_000, outcome: 'failure', testOutcome: 'failed', commitSha: null }),
  record({ id: 'd2', startedAt: 3_000, finishedAt: null, outcome: 'running', environmentId: 'env-1', environmentName: 'staging', branch: 'develop', testOutcome: undefined }),
  record({ id: 'd1' }),
];

function makeReads(overrides: Partial<AssistantWorkspaceReads> = {}): AssistantWorkspaceReads {
  return {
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
    ...overrides,
  };
}

const caller = { userId: 'u1', userName: 'Ada', isOwner: false };

function makeCtx(reads: AssistantWorkspaceReads = makeReads()): ToolContext {
  return { caller, authToken: 'tok', channelId: null, unattended: false, reads, serverId: 's1' };
}

function moduleCtx(reads?: AssistantWorkspaceReads): ModuleContext {
  return { ...makeCtx(reads), projectId: 'p1' };
}

interface Fakes {
  environments?: DeployEnvironment[];
  history?: DeployRecord[];
  analyze?: (projectId: string) => Promise<DeploySetupSuggestion>;
}

function build({ environments = [], history: rows = [], analyze }: Fakes = {}) {
  // The stored list, written back by `saveDeployEnvironments` as the project row would be.
  let stored = environments;
  const projectService = { get: vi.fn((id: string) => (id === 'p1' ? ({ id: 'p1', name: 'Widget', baseBranch: 'trunk', deployConfig: { environments: stored } } as any) : null)) };
  const deployService = { listHistory: vi.fn((id: string) => (id === 'p1' ? rows : [])) };
  const saveDeployEnvironments = vi.fn((id: string, next: DeployEnvironment[], _actor: DeployEnvironmentActor) => {
    if (id !== 'p1') return null;
    stored = next;
    return { environments: stored, changes: [] };
  });
  const mod = buildDeployModule({ deployService, projectService, analyzeDeploySetup: analyze, saveDeployEnvironments });
  const tool = (name: string): ServerTool => {
    const t = mod.tools.find((x) => x.definition.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t;
  };
  return { mod, tool, projectService, deployService, saveDeployEnvironments, stored: () => stored };
}

describe('buildDeployModule', () => {
  it('is the deploy module: three reads and two attended one-environment actions, with honest annotations and labels', () => {
    const { mod } = build();
    expect(mod.id).toBe('deploy');
    expect(mod.describe).toBe(
      'Deploy: named environments (branch + command, tests first). Reads: list_deploy_environments, list_deploys, analyze_deploy_setup. ' +
        'Actions: add_deploy_environment and update_deploy_environment change one environment; save_deploy_environments replaces the whole list ' +
        '(e.g. with what analyze_deploy_setup detected); deploy_project. ' +
        'Projects: create_project makes a blank project; open_new_project opens the dialog for a GitHub-backed one.',
    );
    const byName = Object.fromEntries(mod.tools.map((t) => [t.definition.name, t]));
    expect(Object.keys(byName).sort()).toEqual([
      'add_deploy_environment', 'analyze_deploy_setup', 'list_deploy_environments', 'list_deploys', 'update_deploy_environment',
    ]);
    expect(byName.list_deploy_environments.definition.label).toBe('Reading deploy environments');
    expect(byName.list_deploys.definition.label).toBe('Reading deploy history');
    expect(byName.analyze_deploy_setup.definition.label).toBe('Analyzing how the project deploys');
    expect(byName.add_deploy_environment.definition.label).toBe('Adding a deploy environment');
    expect(byName.update_deploy_environment.definition.label).toBe('Updating a deploy environment');
    for (const name of ['list_deploy_environments', 'list_deploys', 'analyze_deploy_setup']) {
      expect(byName[name].definition.annotations).toEqual(READ_TOOL);
      expect(byName[name].attendedOnly).toBeUndefined();
    }
    for (const name of ['add_deploy_environment', 'update_deploy_environment']) {
      expect(byName[name].definition.annotations).toEqual(ACTION_TOOL);
      // A deploy command is confirmed with the person first; nobody is there in an unattended turn.
      expect(byName[name].attendedOnly).toBe(true);
    }
    for (const t of mod.tools) expect(t.definition.input_schema.required).toContain('projectId');
  });
});

describe('readiness', () => {
  it('is not_configured with the one step (where, how, tool, requires) when no environment exists', async () => {
    const { mod } = build();
    const r = await mod.readiness(moduleCtx());
    expect(r.state).toBe('not_configured');
    expect(r.facts).toEqual({ environments: 0, lastOutcome: null, lastAt: null });
    expect(r.missing).toEqual([
      {
        what: 'Add a deploy environment',
        where: { kind: 'project_settings', projectId: 'p1', section: 'deploy', focus: 'deploy-environments' },
        how: 'Run analyze_deploy_setup to detect how the project deploys, then save_deploy_environments (or add_deploy_environment for one the user describes) — or add one by hand in Project settings › Deploy',
        tool: 'analyze_deploy_setup',
        requires: 'manage_project',
      },
    ]);
    expect(r.summary).toMatch(/no deploy environment/i);
  });

  it('is ready with the environment count and the newest deploy as facts', async () => {
    const { mod } = build({ environments: [staging, production], history });
    const r = await mod.readiness(moduleCtx());
    expect(r.state).toBe('ready');
    expect(r.missing).toEqual([]);
    expect(r.facts).toEqual({ environments: 2, lastOutcome: 'failure', lastAt: 5_000 });
    expect(r.summary).toContain('staging');
    expect(r.summary).toContain('production');
    expect(r.summary).toContain('failure');
  });

  it('is ready with null history facts when nothing has been deployed yet', async () => {
    const { mod } = build({ environments: [production] });
    const r = await mod.readiness(moduleCtx());
    expect(r.state).toBe('ready');
    expect(r.facts).toEqual({ environments: 1, lastOutcome: null, lastAt: null });
    expect(r.summary).toMatch(/no deploys yet/i);
  });

  it('never reads history the caller may not see: facts stay null and the summary says what is needed', async () => {
    const { mod, deployService } = build({ environments: [production], history });
    const reads = makeReads({ hasServerPermission: (_c, perm) => perm !== 'manage_project' });
    const r = await mod.readiness(moduleCtx(reads));
    expect(r.state).toBe('ready');
    expect(r.facts).toEqual({ environments: 1, lastOutcome: null, lastAt: null });
    expect(r.summary).toContain('manage_project');
    expect(deployService.listHistory).not.toHaveBeenCalled();
  });

  it('says so when this server has no deploy history service, instead of throwing', async () => {
    const projectService = { get: () => ({ id: 'p1', deployConfig: { environments: [production] } }) as any };
    const mod = buildDeployModule({ projectService });
    const r = await mod.readiness(moduleCtx());
    expect(r.state).toBe('ready');
    expect(r.facts).toEqual({ environments: 1, lastOutcome: null, lastAt: null });
    expect(r.summary).toMatch(/history is not available/i);
  });

  it('is unavailable when the project row cannot be read on this server', async () => {
    const mod = buildDeployModule({});
    const r = await mod.readiness(moduleCtx());
    expect(r).toEqual({ state: 'unavailable', summary: 'Deploy configuration is not available on this server', missing: [] });
  });
});

describe('list_deploy_environments', () => {
  it('lists each environment\'s whole configuration — commands, url, the branch it ships, the normalized onDeploySuccess', async () => {
    const { tool } = build({ environments: [staging, production, legacy, preview] });
    const r = await tool('list_deploy_environments').run({ projectId: 'p1' }, makeCtx());
    expect(r).toEqual({
      ok: true,
      result: {
        environments: [
          {
            id: 'env-1', name: 'staging', branch: 'develop', deploysBranch: 'develop', command: 'pnpm deploy:staging', testCommand: 'pnpm test',
            url: 'https://staging.example.com', onDeploySuccess: 'promote',
          },
          {
            id: 'env-2', name: 'production', branch: 'main', deploysBranch: 'main', command: 'pnpm deploy:prod', testCommand: null,
            url: null, onDeploySuccess: 'promote_and_close',
          },
          {
            id: 'env-3', name: 'legacy', branch: 'release', deploysBranch: 'release', command: 'make ship', testCommand: null,
            url: null, onDeploySuccess: 'promote_and_close',
          },
          { id: 'env-4', name: 'preview', branch: '', deploysBranch: 'trunk', command: 'fly deploy', testCommand: null, url: null, onDeploySuccess: 'none' },
        ],
      },
      summary: 'Listed 4 environments',
    });
  });

  it('is open to a member without manage_project, as GET /tanks is', async () => {
    const { tool } = build({ environments: [production] });
    const reads = makeReads({ hasServerPermission: () => false });
    const r = await tool('list_deploy_environments').run({ projectId: 'p1' }, makeCtx(reads));
    expect(r.ok).toBe(true);
    expect((r.result as any).environments[0].command).toBe('pnpm deploy:prod');
  });

  it('rejects a missing or unknown project', async () => {
    const { tool } = build({ environments: [staging] });
    expect(await tool('list_deploy_environments').run({}, makeCtx())).toEqual({ ok: false, result: { error: 'projectId is required' }, summary: 'Missing project id' });
    expect(await tool('list_deploy_environments').run({ projectId: 'nope' }, makeCtx())).toEqual({ ok: false, result: { error: 'No such project' }, summary: 'Unknown project' });
  });

  it('singularises the summary for one environment', async () => {
    const { tool } = build({ environments: [staging] });
    expect((await tool('list_deploy_environments').run({ projectId: 'p1' }, makeCtx())).summary).toBe('Listed 1 environment');
  });
});

describe('list_deploys', () => {
  it('refuses without manage_project — the same gate as the deploy history route', async () => {
    const { tool, deployService } = build({ history });
    const reads = makeReads({ hasServerPermission: (_c, perm) => perm !== 'manage_project' });
    const r = await tool('list_deploys').run({ projectId: 'p1' }, makeCtx(reads));
    expect(r.ok).toBe(false);
    expect(r).toEqual({ ok: false, result: { error: 'You cannot view deploy history (needs manage_project)' }, summary: 'Deploy history not visible' });
    expect(deployService.listHistory).not.toHaveBeenCalled();
  });

  it('maps each record to the planned shape — no log tails, no commands', async () => {
    const { tool } = build({ history });
    const r = await tool('list_deploys').run({ projectId: 'p1' }, makeCtx());
    expect(r.ok).toBe(true);
    expect(r.summary).toBe('Listed 3 deploys');
    expect(r.result).toEqual({
      deploys: [
        { id: 'd3', environmentId: 'env-2', environmentName: 'production', branch: 'main', outcome: 'failure', startedAt: 5_000, finishedAt: 6_000, commitSha: null, testOutcome: 'failed' },
        { id: 'd2', environmentId: 'env-1', environmentName: 'staging', branch: 'develop', outcome: 'running', startedAt: 3_000, finishedAt: null, commitSha: 'abc123', testOutcome: null },
        { id: 'd1', environmentId: 'env-2', environmentName: 'production', branch: 'main', outcome: 'success', startedAt: 1_000, finishedAt: 2_000, commitSha: 'abc123', testOutcome: 'passed' },
      ],
    });
  });

  it('honours limit, caps it at 50, and hands back a cursor that continues where the page ended', async () => {
    const { tool } = build({ history });
    const first = await tool('list_deploys').run({ projectId: 'p1', limit: 2 }, makeCtx());
    const page = first.result as { deploys: Array<{ id: string }>; cursor?: string };
    expect(page.deploys.map((d) => d.id)).toEqual(['d3', 'd2']);
    expect(page.cursor).toBe('d2');
    expect(first.summary).toBe('Listed 2 of 3 deploys');

    const second = await tool('list_deploys').run({ projectId: 'p1', limit: 2, cursor: page.cursor }, makeCtx());
    const rest = second.result as { deploys: Array<{ id: string }>; cursor?: string };
    expect(rest.deploys.map((d) => d.id)).toEqual(['d1']);
    expect(rest.cursor).toBeUndefined();

    const many = build({ history: Array.from({ length: 120 }, (_, i) => record({ id: `d${i}`, startedAt: 120 - i })) });
    const capped = await many.tool('list_deploys').run({ projectId: 'p1', limit: 500 }, makeCtx());
    expect((capped.result as { deploys: unknown[] }).deploys).toHaveLength(50);
    expect((capped.result as { cursor?: string }).cursor).toBe('d49');
  });

  it('rejects a missing or unknown project and reports an absent history service', async () => {
    const { tool } = build({ history });
    expect(await tool('list_deploys').run({}, makeCtx())).toEqual({ ok: false, result: { error: 'projectId is required' }, summary: 'Missing project id' });
    expect(await tool('list_deploys').run({ projectId: 'nope' }, makeCtx())).toEqual({ ok: false, result: { error: 'No such project' }, summary: 'Unknown project' });

    const without = buildDeployModule({ projectService: { get: () => null } });
    const t = without.tools.find((x) => x.definition.name === 'list_deploys')!;
    expect(await t.run({ projectId: 'p1' }, makeCtx())).toEqual({
      ok: false,
      result: { error: 'Deploy history is not available on this server' },
      summary: 'Deploy history unavailable',
    });
  });
});

describe('analyze_deploy_setup', () => {
  const suggestion: DeploySetupSuggestion = {
    environments: [{ name: 'production', branch: 'main', command: 'fly deploy' }],
    confidence: 'high',
    rationale: 'fly.toml at the repo root and a deploy script in package.json.',
  };

  it('passes the suggestion through untouched, gated on manage_project like the route', async () => {
    const analyze = vi.fn(async () => suggestion);
    const { tool } = build({ analyze });
    const r = await tool('analyze_deploy_setup').run({ projectId: 'p1' }, makeCtx());
    expect(r).toEqual({ ok: true, result: suggestion, summary: 'Detected 1 deploy environment (high confidence)' });
    expect(analyze).toHaveBeenCalledWith('p1');
  });

  it('refuses without manage_project before running the (slow) analysis', async () => {
    const analyze = vi.fn(async () => suggestion);
    const { tool } = build({ analyze });
    const reads = makeReads({ hasServerPermission: (_c, perm) => perm !== 'manage_project' });
    const r = await tool('analyze_deploy_setup').run({ projectId: 'p1' }, makeCtx(reads));
    expect(r).toEqual({ ok: false, result: { error: 'You cannot analyze deploy setup (needs manage_project)' }, summary: 'Deploy analysis not permitted' });
    expect(analyze).not.toHaveBeenCalled();
  });

  it('says so when the analysis was not wired on this server', async () => {
    const { tool } = build();
    const r = await tool('analyze_deploy_setup').run({ projectId: 'p1' }, makeCtx());
    expect(r).toEqual({ ok: false, result: { error: 'Deploy analysis is not available on this server' }, summary: 'Deploy analysis unavailable' });
  });

  it('summarises an undetermined result honestly', async () => {
    const { tool } = build({ analyze: async () => ({ environments: [], confidence: 'low', rationale: 'No deploy signal found.' }) });
    const r = await tool('analyze_deploy_setup').run({ projectId: 'p1' }, makeCtx());
    expect(r.ok).toBe(true);
    expect(r.summary).toBe('Could not determine how the project deploys (low confidence)');
  });

  it('rejects a missing or unknown project', async () => {
    const { tool } = build({ analyze: async () => suggestion });
    expect(await tool('analyze_deploy_setup').run({}, makeCtx())).toEqual({ ok: false, result: { error: 'projectId is required' }, summary: 'Missing project id' });
    expect(await tool('analyze_deploy_setup').run({ projectId: 'nope' }, makeCtx())).toEqual({ ok: false, result: { error: 'No such project' }, summary: 'Unknown project' });
  });
});

describe('add_deploy_environment', () => {
  it('adds one environment beside the others, untouched, and hands back its configuration with the new id', async () => {
    const { tool, saveDeployEnvironments, stored } = build({ environments: [staging, production] });
    const r = await tool('add_deploy_environment').run(
      { projectId: 'p1', name: ' qa ', branch: 'qa', command: 'pnpm deploy:qa', testCommand: 'pnpm test:qa', url: 'qa.example.com/', onDeploySuccess: 'promote' },
      makeCtx(),
    );
    expect(r.ok).toBe(true);
    expect(saveDeployEnvironments).toHaveBeenCalledTimes(1);
    // Recorded in the environments' change log as the assistant, for the person it answers.
    expect(saveDeployEnvironments.mock.calls[0][2]).toEqual({ source: 'assistant', userId: makeCtx().caller.userId });
    const after = stored();
    expect(after.slice(0, 2)).toEqual([staging, production]);
    expect(after).toHaveLength(3);
    const added = after[2];
    expect(added.id).toMatch(/^denv_/);
    expect(added).toEqual({
      id: added.id, name: 'qa', branch: 'qa', command: 'pnpm deploy:qa', testCommand: 'pnpm test:qa', onDeploySuccess: 'promote',
      // The settings editor's default: the next preset after the two existing environments.
      color: '#a3e635',
      url: 'https://qa.example.com',
    });
    expect(r).toEqual({
      ok: true,
      result: {
        environment: {
          id: added.id, name: 'qa', branch: 'qa', deploysBranch: 'qa', command: 'pnpm deploy:qa', testCommand: 'pnpm test:qa',
          url: 'https://qa.example.com', onDeploySuccess: 'promote',
        },
      },
      summary: 'Added deploy environment qa',
    });
  });

  it('defaults a new environment to the base branch, no test phase and onDeploySuccess none', async () => {
    const { tool, stored } = build();
    const r = await tool('add_deploy_environment').run({ projectId: 'p1', name: 'production', command: 'make deploy' }, makeCtx());
    expect(r.ok).toBe(true);
    expect(stored()).toEqual([{ id: stored()[0].id, name: 'production', branch: '', command: 'make deploy', onDeploySuccess: 'none', color: '#22d3ee' }]);
    expect((r.result as any).environment.deploysBranch).toBe('trunk');
  });

  it('refuses without manage_project — the gate PATCH /tanks/:id applies — and writes nothing', async () => {
    const { tool, saveDeployEnvironments } = build();
    const reads = makeReads({ hasServerPermission: (_c, perm) => perm !== 'manage_project' });
    const r = await tool('add_deploy_environment').run({ projectId: 'p1', name: 'qa', command: 'x' }, makeCtx(reads));
    expect(r).toEqual({ ok: false, result: { error: 'You cannot change deploy environments (needs manage_project)' }, summary: 'Deploy settings not permitted' });
    expect(saveDeployEnvironments).not.toHaveBeenCalled();
  });

  it.each([
    [{ command: 'x' }, 'name is required'],
    [{ name: 'qa' }, 'command is required'],
    [{ name: '  ', command: 'x' }, 'name cannot be empty'],
    [{ name: 'qa', command: ' ' }, 'command cannot be empty'],
    [{ name: 'qa', command: 'x', url: 'ftp://qa.example.com' }, 'url must be an http(s) site address, not "ftp://qa.example.com"'],
    [{ name: 'qa', command: 'x', onDeploySuccess: 'close' }, 'onDeploySuccess must be one of none | promote | promote_and_close'],
    [{ name: 'qa', command: 42 }, 'command must be a string'],
  ])('refuses %j: %s', async (fields, error) => {
    const { tool, saveDeployEnvironments } = build();
    const r = await tool('add_deploy_environment').run({ projectId: 'p1', ...fields }, makeCtx());
    expect(r).toEqual({ ok: false, result: { error }, summary: 'Deploy environment not saved' });
    expect(saveDeployEnvironments).not.toHaveBeenCalled();
  });

  it('refuses a name another environment already has, so one name never means two environments', async () => {
    const { tool, saveDeployEnvironments } = build({ environments: [staging, production] });
    expect(await tool('add_deploy_environment').run({ projectId: 'p1', name: ' Production ', command: 'x' }, makeCtx())).toEqual({
      ok: false,
      result: { error: 'An environment named "production" already exists (id env-2): change it instead of adding another' },
      summary: 'Deploy environment not saved',
    });
    expect(saveDeployEnvironments).not.toHaveBeenCalled();
  });

  it('rejects a missing or unknown project', async () => {
    const { tool } = build();
    expect(await tool('add_deploy_environment').run({ name: 'qa', command: 'x' }, makeCtx())).toEqual({ ok: false, result: { error: 'projectId is required' }, summary: 'Missing project id' });
    expect(await tool('add_deploy_environment').run({ projectId: 'nope', name: 'qa', command: 'x' }, makeCtx())).toEqual({ ok: false, result: { error: 'No such project' }, summary: 'Unknown project' });
  });

  it('says so on a server that cannot save deploy settings, instead of pretending', async () => {
    const projectService = { get: () => ({ id: 'p1', deployConfig: { environments: [] } }) as any };
    const mod = buildDeployModule({ projectService });
    const add = mod.tools.find((t) => t.definition.name === 'add_deploy_environment')!;
    expect(await add.run({ projectId: 'p1', name: 'qa', command: 'x' }, makeCtx())).toEqual({
      ok: false, result: { error: 'Saving deploy environments is not available on this server' }, summary: 'Deploy settings unavailable',
    });
  });
});

describe('update_deploy_environment', () => {
  it('changes only the fields passed: the rest of the environment and every other environment are kept', async () => {
    const { tool, stored } = build({ environments: [staging, production] });
    const r = await tool('update_deploy_environment').run({ projectId: 'p1', environmentId: 'env-1', command: 'pnpm deploy:staging --fast' }, makeCtx());
    expect(r.ok).toBe(true);
    expect(stored()).toEqual([{ ...staging, command: 'pnpm deploy:staging --fast' }, production]);
    expect(r.summary).toBe('Updated deploy environment staging');
    expect((r.result as any).environment).toMatchObject({ id: 'env-1', command: 'pnpm deploy:staging --fast', testCommand: 'pnpm test', url: 'https://staging.example.com' });
  });

  it('clears testCommand, url and branch with an empty string', async () => {
    const { tool, stored } = build({ environments: [staging] });
    const r = await tool('update_deploy_environment').run({ projectId: 'p1', environmentId: 'env-1', testCommand: '', url: '', branch: '' }, makeCtx());
    expect(r.ok).toBe(true);
    const { testCommand: _t, url: _u, ...rest } = staging;
    expect(stored()).toEqual([{ ...rest, branch: '' }]);
    expect((r.result as any).environment).toMatchObject({ branch: '', deploysBranch: 'trunk', testCommand: null, url: null });
  });

  it('refuses an unknown id, an empty change and a malformed field, and writes nothing', async () => {
    const { tool, saveDeployEnvironments } = build({ environments: [staging] });
    const run = (fields: Record<string, unknown>) => tool('update_deploy_environment').run({ projectId: 'p1', ...fields }, makeCtx());
    expect((await run({})).result).toEqual({ error: 'environmentId is required' });
    expect((await run({ environmentId: 'env-9', name: 'x' })).result).toEqual({ error: 'No deploy environment with id env-9 — copy it from list_deploy_environments' });
    expect((await run({ environmentId: 'env-1' })).result).toEqual({ error: 'Nothing to change — pass at least one field' });
    expect((await run({ environmentId: 'env-1', command: '' })).result).toEqual({ error: 'command cannot be empty' });
    expect(saveDeployEnvironments).not.toHaveBeenCalled();
  });

  it('refuses without manage_project', async () => {
    const { tool, saveDeployEnvironments } = build({ environments: [staging] });
    const reads = makeReads({ hasServerPermission: (_c, perm) => perm !== 'manage_project' });
    const r = await tool('update_deploy_environment').run({ projectId: 'p1', environmentId: 'env-1', name: 'x' }, makeCtx(reads));
    expect(r.ok).toBe(false);
    expect(saveDeployEnvironments).not.toHaveBeenCalled();
  });
});
