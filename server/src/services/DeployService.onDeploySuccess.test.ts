/**
 * DeployService.onDeploySuccess.test.ts — the three-way deploy action.
 *
 * `onDeploySuccess` replaced a single boolean that bundled two behaviours, so
 * these tests pin them apart:
 *
 *   none              → touch nothing
 *   promote           → move merged tasks to `deployed:<env>`, leave jobs open
 *   promote_and_close → promote, and archive each promoted task's merged jobs
 *
 * A legacy `autoUpdateStatus: true` config must still behave exactly like
 * `promote_and_close` — reads normalize, so an un-migrated project never
 * silently stops shipping tickets.
 *
 * The `none` gate lives in the deploy's `onExit` handler (a promotion pass is
 * never even started), so it is driven through a real `trigger()` + exit; the
 * promote/close split lives inside `applyTaskStatusUpdates`, which the sibling
 * suite drives directly (currentSha=null skips the git safety-net scan).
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

const ENV = (over: Record<string, unknown>) => ({
  id: 'prod', name: 'production', branch: 'main', command: 'echo hi', ...over,
});

/**
 * A project with one `merged` task whose single job's branch is fully merged —
 * i.e. a job that `promote_and_close` archives and `promote` must not.
 */
function makeService(env: Record<string, unknown>, coderMidTurn?: (jobId: string) => string | null) {
  const updateTask = vi.fn().mockResolvedValue(undefined);
  const archive = vi.fn().mockReturnValue(true);
  const merged = { id: 't1', canonicalTaskId: 'c1', status: 'merged', title: 'Shipped ticket' };
  const deps: any = {
    serverId: 's1',
    projectService: {
      get: () => ({ id: 'p1', name: 'Proj', deployConfig: { environments: [env] } }),
      getDeployHistory: () => [],
    },
    eventBus: { emit: vi.fn() },
    jobService: {
      getByGitBranch: () => null,
      listByTodoId: () => [{ id: 'j1', gitBranch: 'feature/x' }],
      archive,
      get: (id: string) => ({ id }),
    },
    taskReadService: { list: async () => [merged], get: async () => merged },
    executionStateService: { markDeployed: vi.fn(), clearDeployed: vi.fn() },
    canonicalTaskApi: { updateTask, addActivity: async (taskId: string, body: Record<string, unknown>) => ({ id: `act_${taskId}`, taskId, type: body.type, createdAt: new Date().toISOString() }) },
    // The job's branch IS fully merged, so only the action decides whether it closes.
    repoService: { getBranchSummary: async () => ({ mergedIntoBase: true }) },
    ...(coderMidTurn ? { coderMidTurn } : {}),
  };
  return { service: new DeployService(deps), updateTask, archive };
}

/** Run the promotion pass for `env` as a successful deploy would. */
async function promote(env: Record<string, unknown>, coderMidTurn?: (jobId: string) => string | null) {
  const h = makeService(env, coderMidTurn);
  await (h.service as any).applyTaskStatusUpdates('p1', env, null, '/x');
  return h;
}

describe('onDeploySuccess: promote', () => {
  it('promotes the merged task to deployed:<env>', async () => {
    const { updateTask } = await promote(ENV({ onDeploySuccess: 'promote' }));
    expect(updateTask).toHaveBeenCalledWith('c1', expect.objectContaining({ status: 'deployed:prod' }));
  });

  it("leaves the task's fully-merged jobs open", async () => {
    // The whole point of the option: a status change without the job-closing
    // side effect the old bundled boolean forced on you.
    const { archive } = await promote(ENV({ onDeploySuccess: 'promote' }));
    expect(archive).not.toHaveBeenCalled();
  });
});

describe('onDeploySuccess: promote_and_close', () => {
  it('promotes the merged task to deployed:<env>', async () => {
    const { updateTask } = await promote(ENV({ onDeploySuccess: 'promote_and_close' }));
    expect(updateTask).toHaveBeenCalledWith('c1', expect.objectContaining({ status: 'deployed:prod' }));
  });

  it("closes the promoted task's fully-merged job", async () => {
    const { archive } = await promote(ENV({ onDeploySuccess: 'promote_and_close' }));
    expect(archive).toHaveBeenCalledWith('j1', expect.objectContaining({ kind: 'deploy_promotion', environmentId: 'prod' }));
  });

  it('leaves a job open while its coder is mid-turn, whatever its status says', async () => {
    // Regression: ready-for-review marked the job `completed`
    // mid-turn, the coder kept working, and the deploy archived it.
    const coderMidTurn = vi.fn((jobId: string) => (jobId === 'j1' ? 'the Claude Code in its terminal is mid-turn' : null));
    const { updateTask, archive } = await promote(ENV({ onDeploySuccess: 'promote_and_close' }), coderMidTurn);
    expect(coderMidTurn).toHaveBeenCalledWith('j1');
    expect(archive).not.toHaveBeenCalled();
    // The task still ships — only the job is left alone.
    expect(updateTask).toHaveBeenCalledWith('c1', expect.objectContaining({ status: 'deployed:prod' }));
  });
});

describe('legacy autoUpdateStatus config still promotes and closes', () => {
  it('`true` behaves exactly like promote_and_close', async () => {
    const { updateTask, archive } = await promote(ENV({ autoUpdateStatus: true }));
    expect(updateTask).toHaveBeenCalledWith('c1', expect.objectContaining({ status: 'deployed:prod' }));
    expect(archive).toHaveBeenCalledWith('j1', expect.objectContaining({ kind: 'deploy_promotion' }));
  });
});

/**
 * The `none` gate: a successful deploy to a non-promoting environment must not
 * start a promotion pass at all. Driven end-to-end through trigger() + exit,
 * because the gate is in `onExit`, not in `applyTaskStatusUpdates`.
 */
describe('the onExit gate skips promotion entirely for a non-promoting env', () => {
  function makeTerminalManager() {
    const exitHandlers = new Set<(sessionId: string, code: number) => void>();
    return {
      createSession: vi.fn().mockReturnValue('term1'),
      write: vi.fn(),
      getCleanLog: vi.fn().mockReturnValue('build output\n'),
      getCleanLineCount: vi.fn(() => 0),
      wasInterrupted: vi.fn(() => false),
      getSession: vi.fn(() => ({ id: 'term1' })),
      close: vi.fn(),
      on: vi.fn((event: string, h: (sessionId: string, code: number) => void) => {
        if (event === 'exit') exitHandlers.add(h);
      }),
      off: vi.fn((event: string, h: (sessionId: string, code: number) => void) => {
        if (event === 'exit') exitHandlers.delete(h);
      }),
      emitExit: (code: number) => { for (const h of [...exitHandlers]) h('term1', code); },
    };
  }

  async function deploy(env: Record<string, unknown>) {
    const terminalManager = makeTerminalManager();
    const history: DeployRecord[] = [];
    const updateTask = vi.fn().mockResolvedValue(undefined);
    const archive = vi.fn().mockReturnValue(true);
    const syncDeploy = vi.fn().mockResolvedValue(undefined);
    const merged = { id: 't1', canonicalTaskId: 'c1', status: 'merged', title: 'Shipped ticket' };
    const deps: any = {
      serverId: 's1',
      projectService: {
        get: () => ({ id: 'p1', name: 'Proj', startingFolder: PROJECT_FOLDER, deployConfig: { environments: [env] } }),
        getDeployHistory: () => history,
        addDeployRecord: (_p: string, rec: DeployRecord) => { history.unshift(rec); },
        updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
          const rec = history.find((r) => r.id === id);
          if (!rec) return null;
          Object.assign(rec, patch);
          return rec;
        },
      },
      terminalManager,
      eventBus: { emit: vi.fn() },
      jobService: { getByGitBranch: () => null, listByTodoId: () => [{ id: 'j1', gitBranch: 'feature/x' }], archive, get: (id: string) => ({ id }) },
      taskReadService: { list: async () => [merged], get: async () => merged },
      executionStateService: { markDeployed: vi.fn(), clearDeployed: vi.fn() },
      canonicalTaskApi: { updateTask, syncDeploy, addActivity: async (taskId: string, body: Record<string, unknown>) => ({ id: `act_${taskId}`, taskId, type: body.type, createdAt: new Date().toISOString() }) },
      repoService: { getBranchSummary: async () => ({ mergedIntoBase: true }) },
    };
    const service = new DeployService(deps);
    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    terminalManager.emitExit(0); // success
    for (let i = 0; i < 20; i++) await Promise.resolve();
    return { updateTask, archive, syncDeploy };
  }

  it('promotes nothing and closes nothing for `none`', async () => {
    const { updateTask, archive } = await deploy(ENV({ onDeploySuccess: 'none' }));
    expect(updateTask).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
  });

  it('promotes nothing for a legacy `autoUpdateStatus: false`', async () => {
    const { updateTask, archive } = await deploy(ENV({ autoUpdateStatus: false }));
    expect(updateTask).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
  });

  it('promotes nothing for a config missing the field entirely', async () => {
    const { updateTask, archive } = await deploy(ENV({}));
    expect(updateTask).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
  });

  it('still mirrors the deploy to the cloud, with an empty ticket list', async () => {
    // A non-promoting env's deploy carries no tickets — which is exactly why the
    // widget's Deploys feed (inner-joined on deploy_tickets) never surfaces it.
    const { syncDeploy } = await deploy(ENV({ onDeploySuccess: 'none' }));
    // Start-of-run `running` mirror + exactly one terminal mirror.
    expect(syncDeploy).toHaveBeenCalledTimes(2);
    expect(syncDeploy.mock.calls[0][0]).toMatchObject({ outcome: 'running' });
    expect(syncDeploy.mock.calls[1][0]).toMatchObject({ outcome: 'success', tickets: [] });
  });

  it('a promoting env does promote through the same path', async () => {
    // Guards the gate itself: the harness would happily report "nothing
    // promoted" if trigger()/exit silently failed, so prove it can promote.
    const { updateTask } = await deploy(ENV({ onDeploySuccess: 'promote' }));
    expect(updateTask).toHaveBeenCalledWith('c1', expect.objectContaining({ status: 'deployed:prod' }));
  });
});
