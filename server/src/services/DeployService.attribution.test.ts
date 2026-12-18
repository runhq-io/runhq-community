/**
 * DeployService.attribution.test.ts — a deploy's ticket promotions are the
 * DEPLOYER's doing, and the tickets say so.
 *
 * The deploy record has always named who pressed Deploy, but the status
 * changes that deploy made to the tickets it shipped were anonymous: the BE
 * PATCH carried no `actingUserId` (so the cloud attributed the promotion to an
 * agent), and no activity row was written at all — a shipped ticket's log went
 * `pr_linked` → silence → `deployed:<env>`. These tests pin the attribution:
 *
 *   - every status change the pass makes (safety-net → merged, promotion →
 *     deployed:<env>) is sent as the initiator's action;
 *   - every one of them is recorded on the ticket as a `status_change`
 *     authored by the initiator, carrying which deploy/environment did it;
 *   - a deploy with no known initiator (token without a user) stays a system
 *     action rather than being pinned on nobody;
 *   - the log is best-effort — a failed activity write never undoes the promotion.
 *
 * The pass is driven directly (currentSha=null skips the git safety-net scan
 * except where the scan is the subject, in which case it is stubbed).
 */
import { describe, it, expect, vi } from 'vitest';
import { DeployService } from './DeployService.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeployRecord } from '@runhq/server-protocol';

/** The project's folder: a fresh directory that is no git repository, so no branch resolves and promotion goes by
 * status. (The test's own checkout would decide that otherwise: a clone with a local `main` resolves a commit.) */
const PROJECT_FOLDER = mkdtempSync(path.join(tmpdir(), 'runhq-deploy-test-'));

const PROD = { id: 'prod', name: 'production', branch: 'main', command: 'echo hi', onDeploySuccess: 'promote' as const };

/** The slice of a finalized deploy record the promotion pass attributes to. */
const DEPLOY: Pick<DeployRecord, 'id' | 'triggeredByUserId' | 'triggeredByUserName'> = {
  id: 'drun_1',
  triggeredByUserId: 'u-ada',
  triggeredByUserName: 'Ada',
};

function makeService(over: { tasks?: Array<Record<string, unknown>>; addActivity?: ReturnType<typeof vi.fn> } = {}) {
  const tasks = over.tasks ?? [{ id: 't1', canonicalTaskId: 'c1', status: 'merged', title: 'Shipped ticket' }];
  const byId = new Map(tasks.map((t) => [t.id as string, t]));
  // The BE is the source of truth for status: a PATCH lands on the task the
  // next read returns, exactly as the real read service would observe it.
  const updateTask = vi.fn().mockImplementation(async (canonicalTaskId: string, body: { status?: string }) => {
    const task = tasks.find((t) => t.canonicalTaskId === canonicalTaskId);
    if (task && body.status) task.status = body.status;
  });
  const addActivity = over.addActivity ?? vi.fn().mockImplementation(async (taskId: string, body: Record<string, unknown>) => ({
    id: `act_${taskId}`,
    taskId,
    type: body.type,
    content: body.content ?? null,
    metadata: body.metadata ?? null,
    attachments: [],
    createdById: body.createdById ?? null,
    createdByName: body.createdByName ?? null,
    createdAt: '2026-09-18T06:15:05.000Z',
  }));
  const emit = vi.fn();
  const deps: any = {
    serverId: 's1',
    projectService: {
      get: () => ({ id: 'p1', name: 'Proj', deployConfig: { environments: [PROD] } }),
      getDeployHistory: () => [],
    },
    eventBus: { emit },
    jobService: { getByGitBranch: () => null, listByTodoId: () => [], archive: vi.fn(), get: () => null },
    taskReadService: { list: async () => tasks, get: async (id: string) => byId.get(id) ?? null },
    executionStateService: { markDeployed: vi.fn(), clearDeployed: vi.fn() },
    canonicalTaskApi: { updateTask, addActivity },
    repoService: { getBranchSummary: async () => ({ mergedIntoBase: true }), getBranchStatuses: async (_p: string, branches: string[]) => ({ statuses: branches.map((branch) => ({ branch, baseBranch: 'main', ahead: 0, mergedIntoBase: true, mergedIntoBaseAt: null, conflictsWithBase: null })), unknown: [] }) },
  };
  return { service: new DeployService(deps), updateTask, addActivity, emit };
}

describe('promotion attributes the status change to the deploy initiator', () => {
  it('sends the BE PATCH as the initiator (actingUserId + last interactor)', async () => {
    const { service, updateTask } = makeService();
    await (service as any).applyTaskStatusUpdates('p1', PROD, null, '/x', DEPLOY);
    expect(updateTask).toHaveBeenCalledWith('c1', expect.objectContaining({
      status: 'deployed:prod',
      actingUserId: 'u-ada',
      last_interactor_user_id: 'u-ada',
    }));
  });

  it('records a status_change on the ticket authored by the initiator, naming the deploy', async () => {
    const { service, addActivity } = makeService();
    await (service as any).applyTaskStatusUpdates('p1', PROD, null, '/x', DEPLOY);
    expect(addActivity).toHaveBeenCalledTimes(1);
    expect(addActivity).toHaveBeenCalledWith('c1', {
      type: 'status_change',
      metadata: {
        from: 'merged',
        to: 'deployed:prod',
        deployId: 'drun_1',
        environmentId: 'prod',
        environmentName: 'production',
      },
      createdByType: 'member',
      createdById: 'u-ada',
      createdByName: 'Ada',
    });
  });

  it('pushes the new activity live so an open ticket log updates without a refetch', async () => {
    const { service, emit } = makeService();
    await (service as any).applyTaskStatusUpdates('p1', PROD, null, '/x', DEPLOY);
    expect(emit).toHaveBeenCalledWith('activity:created', expect.objectContaining({
      id: 'act_c1',
      todoId: 'c1',
      type: 'status_change',
      createdBy: 'u-ada',
      createdByName: 'Ada',
      metadata: expect.objectContaining({ to: 'deployed:prod', deployId: 'drun_1' }),
      createdAt: Date.parse('2026-09-18T06:15:05.000Z'),
    }));
  });

  it('logs one entry per promoted ticket', async () => {
    const { service, addActivity } = makeService({
      tasks: [
        { id: 't1', canonicalTaskId: 'c1', status: 'merged', title: 'One' },
        { id: 't2', canonicalTaskId: 'c2', status: 'merged', title: 'Two' },
        // Already there — not promoted, so not logged either.
        { id: 't3', canonicalTaskId: 'c3', status: 'deployed:prod', title: 'Three' },
      ],
    });
    await (service as any).applyTaskStatusUpdates('p1', PROD, null, '/x', DEPLOY);
    expect(addActivity.mock.calls.map((c) => c[0]).sort()).toEqual(['c1', 'c2']);
  });
});

describe('the safety-net merge is attributed too', () => {
  it('marks a branch merged outside RunHQ as the initiator, and logs it', async () => {
    const task = { id: 't9', canonicalTaskId: 'c9', status: 'done', title: 'Merged by hand' };
    const { service, updateTask, addActivity } = makeService({ tasks: [task] });
    // The scan itself is git; stub it to report one merged branch bound to t9.
    vi.spyOn(service as any, 'collectMergedBranches').mockResolvedValue(['ticket-9']);
    (service as any).deps.jobService.getByGitBranch = (_s: string, branch: string) =>
      branch === 'ticket-9' ? { todoId: 't9' } : null;

    await (service as any).applyTaskStatusUpdates('p1', PROD, 'abc123', '/x', DEPLOY);

    // done → merged (safety net), then merged → deployed:prod (promotion).
    expect(updateTask.mock.calls.map((c) => c[1].status)).toEqual(['merged', 'deployed:prod']);
    for (const call of updateTask.mock.calls) {
      expect(call[1]).toMatchObject({ actingUserId: 'u-ada', last_interactor_user_id: 'u-ada' });
    }
    expect(addActivity.mock.calls.map((c) => c[1].metadata)).toEqual([
      expect.objectContaining({ from: 'done', to: 'merged', deployId: 'drun_1' }),
      expect.objectContaining({ from: 'merged', to: 'deployed:prod', deployId: 'drun_1' }),
    ]);
  });
});

describe('a deploy without a known initiator', () => {
  it('stays a system action — no actor is invented', async () => {
    const { service, updateTask, addActivity } = makeService();
    await (service as any).applyTaskStatusUpdates('p1', PROD, null, '/x', {
      ...DEPLOY, triggeredByUserId: null, triggeredByUserName: null,
    });
    const patch = updateTask.mock.calls[0][1];
    expect(patch).not.toHaveProperty('actingUserId');
    expect(patch).not.toHaveProperty('last_interactor_user_id');
    expect(addActivity).toHaveBeenCalledWith('c1', expect.objectContaining({
      createdByType: 'system',
      createdById: null,
      createdByName: null,
      metadata: expect.objectContaining({ deployId: 'drun_1' }),
    }));
  });
});

describe('the log is best-effort', () => {
  it('a failed activity write does not undo or skip the promotion', async () => {
    const addActivity = vi.fn().mockRejectedValue(new Error('BE down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { service, updateTask } = makeService({ addActivity });
    const updated = await (service as any).applyTaskStatusUpdates('p1', PROD, null, '/x', DEPLOY);
    expect(updateTask).toHaveBeenCalledWith('c1', expect.objectContaining({ status: 'deployed:prod' }));
    expect(updated).toEqual([{ canonicalTaskId: 'c1', todoId: 't1', title: 'Shipped ticket' }]);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

/**
 * End to end through trigger() + exit: the user on the deploy request is the
 * one the promotion is attributed to, and the cloud mirror records that user's
 * IDENTITY (id) alongside the display-name snapshot — the workspace's own
 * history is capped, so once a run ages out the mirror row is the only record
 * of who deployed.
 */
describe('from the Deploy button to the ticket and the cloud mirror', () => {
  function makeTerminalManager() {
    const exitHandlers = new Set<(sessionId: string, code: number) => void>();
    return {
      createSession: vi.fn().mockReturnValue('term1'),
      write: vi.fn(),
      getCleanLog: vi.fn().mockReturnValue('shipped\n'),
      getCleanLineCount: vi.fn(() => 0),
      wasInterrupted: vi.fn(() => false),
      getSession: vi.fn(() => ({ id: 'term1' })),
      close: vi.fn(),
      on: vi.fn((event: string, h: (sessionId: string, code: number) => void) => { if (event === 'exit') exitHandlers.add(h); }),
      off: vi.fn((event: string, h: (sessionId: string, code: number) => void) => { if (event === 'exit') exitHandlers.delete(h); }),
      emitExit: (code: number) => { for (const h of [...exitHandlers]) h('term1', code); },
    };
  }

  it('attributes the promotion to the pressing user and mirrors their id', async () => {
    const tm = makeTerminalManager();
    const history: DeployRecord[] = [];
    const syncDeploy = vi.fn().mockResolvedValue(undefined);
    const { service, updateTask, addActivity } = makeService();
    Object.assign((service as any).deps, {
      terminalManager: tm,
      projectService: {
        get: () => ({ id: 'p1', name: 'Proj', startingFolder: PROJECT_FOLDER, deployConfig: { environments: [PROD] } }),
        getDeployHistory: () => history,
        addDeployRecord: (_p: string, rec: DeployRecord) => { history.unshift(rec); },
        updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
          const rec = history.find((r) => r.id === id);
          if (!rec) return null;
          Object.assign(rec, patch);
          return rec;
        },
      },
    });
    (service as any).deps.canonicalTaskApi.syncDeploy = syncDeploy;

    const record = await service.trigger({ projectId: 'p1', environmentId: 'prod', userId: 'u-ada', userName: 'Ada' });
    tm.emitExit(0);
    for (let i = 0; i < 20; i++) await Promise.resolve();

    expect(updateTask).toHaveBeenCalledWith('c1', expect.objectContaining({
      status: 'deployed:prod', actingUserId: 'u-ada', last_interactor_user_id: 'u-ada',
    }));
    expect(addActivity).toHaveBeenCalledWith('c1', expect.objectContaining({
      createdByType: 'member', createdById: 'u-ada', createdByName: 'Ada',
      metadata: expect.objectContaining({ deployId: record.id, to: 'deployed:prod' }),
    }));
    // Both the start-of-run and the terminal mirror carry the identity.
    expect(syncDeploy).toHaveBeenCalledTimes(2);
    for (const [payload] of syncDeploy.mock.calls) {
      expect(payload).toMatchObject({ id: record.id, triggeredByUserId: 'u-ada', triggeredByName: 'Ada' });
    }
    // …and the project's human name. The cloud has no project-name table for
    // workspace projects, so a deploy notification would otherwise announce a
    // raw `p1` instead of "Proj".
    for (const [payload] of syncDeploy.mock.calls) {
      expect(payload).toMatchObject({ workspaceProjectId: 'p1', workspaceProjectName: 'Proj' });
    }
  });
});
