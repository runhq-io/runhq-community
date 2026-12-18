import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DeployService } from './DeployService.js';
import { makeDeployedStatus } from '@runhq/server-protocol';
import type { DeployRecord } from '@runhq/server-protocol';

/**
 * Regression (ticket e0100005): an environment saved with a blank Branch — the
 * settings form allows it, its placeholder names the base — deploys the
 * project's checkout, i.e. its base branch. The service read the raw blank as
 * "no branch": every run recorded `commitSha: null`, so the merged-branch net
 * (which needs a range) never ran, and a ticket whose work reached `main`
 * without a pull request ("Merge branch 'tools-download-names'") stayed at
 * `done` through every deploy.
 *
 * Driven through the real trigger() → exit path against a real git repo.
 */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('DeployService — environment with a blank Branch deploys the project base', () => {
  const ENV = { id: 'prod', name: 'production', branch: '', command: 'echo deploy', onDeploySuccess: 'promote_and_close' };
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-blank-branch-'));
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'user.email', 'test@example.com']);
    git(dir, ['config', 'user.name', 'Test']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(dir, 'base.txt'), 'base');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'base commit']);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Merge a ticket branch into main with a merge commit — what the deploy's own `git pull` does. */
  function mergeTicketBranch(branch: string): void {
    git(dir, ['checkout', '-q', '-b', branch]);
    fs.writeFileSync(path.join(dir, `${branch}.txt`), 'work');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', `work for ${branch}`]);
    git(dir, ['checkout', '-q', 'main']);
    git(dir, ['merge', '-q', '--no-ff', branch, '-m', `Merge branch '${branch}'`]);
  }

  function makeTerminalManager() {
    const exitHandlers = new Set<(sessionId: string, code: number) => void>();
    let alive = false;
    return {
      createSession: vi.fn(() => { alive = true; return 'term1'; }),
      write: vi.fn(),
      getCleanLog: vi.fn().mockReturnValue('deploy output\n'),
      getCleanLineCount: vi.fn(() => 0),
      wasInterrupted: vi.fn(() => false),
      getSession: vi.fn(() => (alive ? { id: 'term1', agentId: 'deploy-p1' } : undefined)),
      close: vi.fn(),
      on: vi.fn((event: string, h: (s: string, c: number) => void) => { if (event === 'exit') exitHandlers.add(h); }),
      off: vi.fn((event: string, h: (s: string, c: number) => void) => { if (event === 'exit') exitHandlers.delete(h); }),
      emitExit: (code: number) => { alive = false; for (const h of [...exitHandlers]) h('term1', code); },
    };
  }

  function makeService(tm: ReturnType<typeof makeTerminalManager>) {
    const history: DeployRecord[] = [];
    // The job's work, on `tools-download-names`, merged straight into main with
    // no pull request: its ticket is still at `done`.
    const tasks = new Map<string, { id: string; canonicalTaskId: string; status: string; title: string }>([
      ['t1', { id: 't1', canonicalTaskId: 'c1', status: 'done', title: 'Shipped ticket' }],
    ]);
    const updateTask = vi.fn(async (cid: string, patch: { status: string }) => {
      const t = [...tasks.values()].find((t) => t.canonicalTaskId === cid);
      if (t) t.status = patch.status;
    });
    const syncDeploy = vi.fn().mockResolvedValue(undefined);

    const projectService = {
      get: () => ({ id: 'p1', name: 'Proj', startingFolder: dir, baseBranch: 'main', deployConfig: { environments: [ENV] } }),
      list: () => [{ id: 'p1' }],
      getDeployHistory: () => history,
      addDeployRecord: (_p: string, rec: DeployRecord) => { history.unshift(rec); },
      updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
        const rec = history.find((r) => r.id === id);
        if (!rec) return null;
        Object.assign(rec, patch);
        return rec;
      },
    };
    const deps: any = {
      serverId: 's1', projectService, terminalManager: tm, eventBus: { emit: vi.fn() },
      jobService: {
        getByGitBranch: (_s: string, branch: string) => (branch === 'tools-download-names' ? { todoId: 't1' } : null),
        listByTodoId: () => [], archive: vi.fn(), get: (id: string) => ({ id }),
      },
      taskReadService: { list: async () => [...tasks.values()], get: async (id: string) => tasks.get(id) ?? null },
      executionStateService: { markDeployed: vi.fn(), clearDeployed: vi.fn() },
      canonicalTaskApi: { updateTask, syncDeploy, addActivity: async (taskId: string, body: Record<string, unknown>) => ({ id: `act_${taskId}`, taskId, type: body.type, createdAt: new Date().toISOString() }) },
      // The branch's work HAS landed (the safety net's premise); the summary's `false`
      // only keeps the post-deploy auto-close from archiving the job under test.
      repoService: { getBranchSummary: async () => ({ mergedIntoBase: false }), getBranchStatuses: async (_p: string, branches: string[]) => ({ statuses: branches.map((branch) => ({ branch, baseBranch: 'main', ahead: 0, mergedIntoBase: true, mergedIntoBaseAt: null, conflictsWithBase: null })), unknown: [] }) },
    };
    return { service: new DeployService(deps), history, updateTask, syncDeploy, tasks };
  }

  it('records the shipped commit and promotes the ticket merged without a PR', async () => {
    const tm = makeTerminalManager();
    const { service, history, updateTask } = makeService(tm);

    // A first deploy anchors the range at the base commit.
    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    expect(history[0].branch).toBe('main');
    expect(history[0].commitSha).toBe(git(dir, ['rev-parse', 'main']));
    tm.emitExit(0);
    await vi.waitFor(() => expect(history[0].outcome).toBe('success'), { timeout: 5000, interval: 25 });

    mergeTicketBranch('tools-download-names');

    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    tm.emitExit(0);
    await vi.waitFor(() => expect(history[0].updatedTasks?.length).toBe(1), { timeout: 5000, interval: 25 });

    expect(updateTask).toHaveBeenCalledWith('c1', expect.objectContaining({ status: 'merged' }));
    expect(updateTask).toHaveBeenCalledWith('c1', expect.objectContaining({ status: makeDeployedStatus('prod') }));
    expect(history[0].commitSha).toBe(git(dir, ['rev-parse', 'main']));
  });
});
