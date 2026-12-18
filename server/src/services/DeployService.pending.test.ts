import { describe, it, expect } from 'vitest';
import { DeployService } from './DeployService.js';
import { makeDeployedStatus } from '@runhq/server-protocol';

/**
 * Unit tests for `previewDeployTickets` — the READ-ONLY preview of the tickets a
 * deploy to an environment would promote. It must return exactly the set
 * `applyTaskStatusUpdates` promotes (status-ranked sweep merged..below-target)
 * plus the merged-branch safety net, without mutating anything.
 */
describe('DeployService.previewDeployTickets', () => {
  const STG = { id: 'stg', name: 'staging', branch: 'staging', command: 'echo', onDeploySuccess: 'promote_and_close' };
  const PROD = { id: 'prod', name: 'production', branch: 'main', command: 'echo', onDeploySuccess: 'promote_and_close' };

  function makeService(opts: {
    todos: Array<{ id: string; canonicalTaskId: string | null; status: string; title?: string; archived?: boolean }>;
    mergedBranches?: string[];
    branchToTodo?: Record<string, string>;
    sha?: string | null;
  }) {
    const byId = new Map(opts.todos.map((t) => [t.id, t]));
    const deps: any = {
      serverId: 's1',
      projectService: {
        get: () => ({ id: 'p1', name: 'Proj', startingFolder: '/tmp/x', deployConfig: { environments: [STG, PROD] } }),
        getDeployHistory: () => [],
      },
      eventBus: { emit: () => {} },
      jobService: {
        getByGitBranch: (_s: string, b: string) => (opts.branchToTodo?.[b] ? { todoId: opts.branchToTodo[b] } : null),
        // No job branches: the deployed-commit check has nothing to hold back (covered in DeployService.mergedMidRun.test.ts).
        listByTodoId: () => [],
      },
      taskReadService: {
        list: async () => opts.todos.filter((t) => !t.archived),
        get: async (id: string) => byId.get(id) ?? null,
      },
      canonicalTaskApi: { updateTask: async () => {}, addActivity: async (taskId: string, body: Record<string, unknown>) => ({ id: `act_${taskId}`, taskId, type: body.type, createdAt: new Date().toISOString() }) },
      // Every merged-in-range branch here has fully landed; the unlanded case is
      // DeployService.safetyNet.test.ts's subject.
      repoService: { getBranchStatuses: async (_p: string, branches: string[]) => ({ statuses: branches.map((branch) => ({ branch, baseBranch: 'main', ahead: 0, mergedIntoBase: true, mergedIntoBaseAt: null, conflictsWithBase: null })), unknown: [] }) },
    };
    const service = new DeployService(deps);
    // Stub the two git-touching privates so tests are deterministic without a repo.
    (service as any).resolveBranchSha = () => (opts.sha === undefined ? 'deadbeef' : opts.sha);
    (service as any).collectMergedBranches = async () => new Set(opts.mergedBranches ?? []);
    return service;
  }

  it('includes merged + lower-env deployed, excludes below-merged/target/archived', async () => {
    const service = makeService({
      todos: [
        { id: 't1', canonicalTaskId: 'c1', title: 'merged one', status: 'merged' },
        { id: 't2', canonicalTaskId: 'c2', title: 'on staging', status: makeDeployedStatus('stg') },
        { id: 't3', canonicalTaskId: 'c3', title: 'still doing', status: 'done' },
        { id: 't4', canonicalTaskId: 'c4', title: 'already prod', status: makeDeployedStatus('prod') },
        { id: 't5', canonicalTaskId: 'c5', title: 'archived', status: 'merged', archived: true },
      ],
    });

    const out = await service.previewDeployTickets('p1', 'prod');

    expect(out.environmentId).toBe('prod');
    expect(out.environmentName).toBe('production');
    expect(out.branch).toBe('main');
    expect(out.commitSha).toBe('deadbeef');
    expect(out.tickets.map((t) => t.canonicalTaskId).sort()).toEqual(['c1', 'c2']);
    expect(out.tickets).toContainEqual({ canonicalTaskId: 'c1', todoId: 't1', title: 'merged one' });
  });

  it('includes a merged-branch-net task below merged, deduped against the status set', async () => {
    const service = makeService({
      todos: [
        { id: 't1', canonicalTaskId: 'c1', title: 'merged one', status: 'merged' },
        { id: 't6', canonicalTaskId: 'c6', title: 'branch merged not marked', status: 'in_progress' },
      ],
      mergedBranches: ['ticket-c6', 'ticket-c1'],
      branchToTodo: { 'ticket-c6': 't6', 'ticket-c1': 't1' },
    });

    const out = await service.previewDeployTickets('p1', 'prod');

    expect(out.tickets.map((t) => t.canonicalTaskId).sort()).toEqual(['c1', 'c6']);
    expect(out.tickets.filter((t) => t.canonicalTaskId === 'c1')).toHaveLength(1);
  });

  it('returns empty tickets (not throw) when the env has nothing staged', async () => {
    const service = makeService({
      todos: [{ id: 't3', canonicalTaskId: 'c3', title: 'doing', status: 'in_progress' }],
    });
    const out = await service.previewDeployTickets('p1', 'prod');
    expect(out.tickets).toEqual([]);
  });

  it('throws a 404 DeployError for an unknown environment', async () => {
    const service = makeService({ todos: [] });
    await expect(service.previewDeployTickets('p1', 'nope')).rejects.toMatchObject({ status: 404 });
  });
});
