import { describe, it, expect, vi } from 'vitest';
import { DeployService } from './DeployService.js';
import type { DeployRecord } from '@runhq/server-protocol';

/**
 * The merged-branch SAFETY NET — the deploy's "a branch merged in this deploy
 * range whose ticket never reached `merged`" scan — and the one question it must
 * ask before writing: has that branch's work actually all LANDED?
 *
 * The scan reads merge-commit subjects, and a subject is a fact about ONE merge.
 * A ticket at `done` beneath such a merge is not always "merged by hand, never
 * marked": it is also exactly what the cloud writes on purpose when a NEW pull
 * request opens on a branch that already shipped (a resumed job pushing a second
 * round — `taskStatusForPrStep` demotes the shipped ticket to `done`). Regression:
 * a ticket's first PR merged and deployed, the job was unarchived, more work was
 * pushed, a second PR opened (ticket → `done`), and the very next deploy of an
 * unrelated branch re-marked it `merged` and swept it to `deployed:production`
 * while the second PR sat open. The job row drew the deploy rocket over the open PR, and
 * the "waiting to be merged" count could no longer see it.
 *
 * So the net keys the write on the branch's own merge signal — the same
 * `mergedIntoBase` the job header and the post-deploy auto-close already trust —
 * and leaves a branch with unlanded work exactly where the cloud put it.
 */
const PROD = { id: 'prod', name: 'production', branch: 'main', command: 'echo hi', onDeploySuccess: 'promote_and_close' as const };

const DEPLOY: Pick<DeployRecord, 'id' | 'triggeredByUserId' | 'triggeredByUserName'> = {
  id: 'drun_1',
  triggeredByUserId: 'u-ada',
  triggeredByUserName: 'Ada',
};

type BranchStatusStub = { mergedIntoBase: boolean | null; ahead: number | null };

function makeService(opts: {
  tasks: Array<Record<string, unknown>>;
  /** Branches the deploy range's merge commits name → the todo they belong to. */
  mergedBranches: Record<string, string>;
  /** What the repo says about each branch; a branch absent here is `unknown`. */
  branchStatuses?: Record<string, BranchStatusStub>;
  /** Omit the repo service entirely (an older wiring). */
  withoutRepoService?: boolean;
}) {
  const tasks = opts.tasks;
  const byId = new Map(tasks.map((t) => [t.id as string, t]));
  const updateTask = vi.fn().mockImplementation(async (canonicalTaskId: string, body: { status?: string }) => {
    const task = tasks.find((t) => t.canonicalTaskId === canonicalTaskId);
    if (task && body.status) task.status = body.status;
  });
  const addActivity = vi.fn().mockImplementation(async (taskId: string, body: Record<string, unknown>) => ({
    id: `act_${taskId}`, taskId, type: body.type, content: null, metadata: body.metadata ?? null,
    attachments: [], createdById: null, createdByName: null, createdAt: '2026-09-22T14:27:16.000Z',
  }));
  const getBranchStatuses = vi.fn().mockImplementation(async (_projectId: string, branches: string[]) => {
    const statuses = [];
    const unknown: string[] = [];
    for (const branch of branches) {
      const s = opts.branchStatuses?.[branch];
      if (!s) { unknown.push(branch); continue; }
      statuses.push({ branch, baseBranch: 'main', ahead: s.ahead, mergedIntoBase: s.mergedIntoBase, mergedIntoBaseAt: null, conflictsWithBase: null });
    }
    return { statuses, unknown };
  });
  const deps: any = {
    serverId: 's1',
    projectService: {
      get: () => ({ id: 'p1', name: 'Proj', startingFolder: '/tmp/x', deployConfig: { environments: [PROD] } }),
      getDeployHistory: () => [],
    },
    eventBus: { emit: vi.fn() },
    jobService: {
      getByGitBranch: (_s: string, branch: string) => (opts.mergedBranches[branch] ? { todoId: opts.mergedBranches[branch] } : null),
      listByTodoId: () => [],
      archive: vi.fn(),
      get: () => null,
    },
    taskReadService: { list: async () => tasks, get: async (id: string) => byId.get(id) ?? null },
    executionStateService: { markDeployed: vi.fn(), clearDeployed: vi.fn() },
    canonicalTaskApi: { updateTask, addActivity },
    ...(opts.withoutRepoService ? {} : { repoService: { getBranchStatuses, getBranchSummary: async () => ({ mergedIntoBase: true }) } }),
  };
  const service = new DeployService(deps);
  (service as any).resolveBranchSha = () => 'deadbeef';
  (service as any).collectMergedBranches = async () => new Set(Object.keys(opts.mergedBranches));
  return { service, updateTask, getBranchStatuses };
}

describe('the safety net asks the branch whether its work landed before marking its ticket merged', () => {
  it('leaves a `done` ticket alone when its branch still holds unlanded work (a second round, PR open)', async () => {
    const task = { id: 't1', canonicalTaskId: 'c1', status: 'done', title: 'switch coder in place' };
    const { service, updateTask, getBranchStatuses } = makeService({
      tasks: [task],
      mergedBranches: { 'ticket-e0000011': 't1' },
      // The first PR's merge is in the range; the branch is one commit past it under a second, open PR.
      branchStatuses: { 'ticket-e0000011': { mergedIntoBase: false, ahead: 1 } },
    });

    await (service as any).applyTaskStatusUpdates('p1', PROD, 'abc123', '/x', DEPLOY);

    expect(updateTask).not.toHaveBeenCalled();
    expect(task.status).toBe('done');
    // Measured against the environment's own branch — what the deploy ships.
    expect(getBranchStatuses).toHaveBeenCalledWith('p1', ['ticket-e0000011'], { baseBranch: 'main' });
  });

  it('still marks a ticket merged (and sweeps it) when the branch has fully landed', async () => {
    const task = { id: 't1', canonicalTaskId: 'c1', status: 'done', title: 'merged by hand' };
    const { service, updateTask } = makeService({
      tasks: [task],
      mergedBranches: { 'ticket-9': 't1' },
      branchStatuses: { 'ticket-9': { mergedIntoBase: true, ahead: 0 } },
    });

    await (service as any).applyTaskStatusUpdates('p1', PROD, 'abc123', '/x', DEPLOY);

    expect(updateTask.mock.calls.map((c) => c[1].status)).toEqual(['merged', 'deployed:prod']);
  });

  it('treats a branch the repo no longer has as landed — the merge commit is the only evidence and nothing live contradicts it', async () => {
    const task = { id: 't1', canonicalTaskId: 'c1', status: 'done', title: 'branch deleted after merge' };
    const { service, updateTask } = makeService({
      tasks: [task],
      mergedBranches: { 'ticket-gone': 't1' },
      branchStatuses: {},
    });

    await (service as any).applyTaskStatusUpdates('p1', PROD, 'abc123', '/x', DEPLOY);

    expect(updateTask.mock.calls.map((c) => c[1].status)).toEqual(['merged', 'deployed:prod']);
  });

  it('does not mark anything when the branch signal is unknown (no base resolved)', async () => {
    const task = { id: 't1', canonicalTaskId: 'c1', status: 'done', title: 'unrelated history' };
    const { service, updateTask } = makeService({
      tasks: [task],
      mergedBranches: { 'ticket-orphan': 't1' },
      branchStatuses: { 'ticket-orphan': { mergedIntoBase: null, ahead: null } },
    });

    await (service as any).applyTaskStatusUpdates('p1', PROD, 'abc123', '/x', DEPLOY);

    expect(updateTask).not.toHaveBeenCalled();
  });

  it('does not mark anything without a repo service to ask — the net cannot judge, so it stays silent', async () => {
    const task = { id: 't1', canonicalTaskId: 'c1', status: 'done', title: 'older wiring' };
    const { service, updateTask } = makeService({
      tasks: [task],
      mergedBranches: { 'ticket-9': 't1' },
      withoutRepoService: true,
    });

    await (service as any).applyTaskStatusUpdates('p1', PROD, 'abc123', '/x', DEPLOY);

    expect(updateTask).not.toHaveBeenCalled();
  });

  it('asks the repo only about branches whose ticket the net could actually move', async () => {
    const { service, getBranchStatuses } = makeService({
      tasks: [
        { id: 't1', canonicalTaskId: 'c1', status: 'merged', title: 'already merged' },
        { id: 't2', canonicalTaskId: 'c2', status: 'done', title: 'candidate' },
      ],
      mergedBranches: { 'ticket-1': 't1', 'ticket-2': 't2', 'ticket-nobody': 'missing' },
      branchStatuses: { 'ticket-2': { mergedIntoBase: true, ahead: 0 } },
    });

    await (service as any).applyTaskStatusUpdates('p1', PROD, 'abc123', '/x', DEPLOY);

    expect(getBranchStatuses).toHaveBeenCalledTimes(1);
    expect(getBranchStatuses.mock.calls[0][1]).toEqual(['ticket-2']);
  });
});

describe('the deploy preview shows the same tickets the net would promote', () => {
  it('excludes a branch with unlanded work and includes a landed one', async () => {
    const { service } = makeService({
      tasks: [
        { id: 't1', canonicalTaskId: 'c1', status: 'done', title: 'second round open' },
        { id: 't2', canonicalTaskId: 'c2', status: 'done', title: 'merged by hand' },
      ],
      mergedBranches: { 'ticket-1': 't1', 'ticket-2': 't2' },
      branchStatuses: {
        'ticket-1': { mergedIntoBase: false, ahead: 1 },
        'ticket-2': { mergedIntoBase: true, ahead: 0 },
      },
    });

    const out = await service.previewDeployTickets('p1', 'prod');

    expect(out.tickets.map((t) => t.canonicalTaskId)).toEqual(['c2']);
  });
});
