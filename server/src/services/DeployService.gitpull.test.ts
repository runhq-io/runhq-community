import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DeployService } from './DeployService.js';
import { makeDeployedStatus } from '@runhq/server-protocol';
import type { DeployRecord } from '@runhq/server-protocol';

/**
 * Regression: a deploy command that advances HEAD itself (the common
 * `git pull … && deploy` pattern) shipped commits the promotion sweep never saw.
 *
 * `commitSha` — the anchor for the merged-ticket scan range — was captured at
 * `trigger()` time, BEFORE the command ran. So the branches the deploy's own
 * `git pull` brought in (and actually shipped) fell outside
 * `prevDeploySha..commitSha` and their tickets were never promoted or recorded —
 * the Deploy tab's Tickets pane came up empty even though real work went out.
 *
 * The fix re-resolves the deployed commit AFTER the command completes and uses
 * that for both the record and the promotion range. This test drives the real
 * `trigger() → onExit` path against a real git repo, simulating the deploy
 * command's `git pull` by merging a ticket branch between trigger and exit.
 */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('DeployService — deployed commit resolved AFTER the deploy command (git pull)', () => {
  const ENV = { id: 'prod', name: 'production', branch: 'main', command: 'echo deploy', onDeploySuccess: 'promote_and_close' };
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-gitpull-'));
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
    // One task whose branch is `ticket-xyz`, still at `done` (its PR merged but the
    // done→merged transition hasn't landed) — the exact population the safety net
    // is meant to catch and promote.
    const tasks = new Map<string, { id: string; canonicalTaskId: string; status: string; title: string }>([
      ['t1', { id: 't1', canonicalTaskId: 'c1', status: 'done', title: 'Shipped ticket' }],
    ]);
    const updateTask = vi.fn(async (cid: string, patch: { status: string }) => {
      const t = [...tasks.values()].find((t) => t.canonicalTaskId === cid);
      if (t) t.status = patch.status;
    });
    const syncDeploy = vi.fn().mockResolvedValue(undefined);

    const projectService = {
      get: () => ({ id: 'p1', name: 'Proj', startingFolder: dir, deployConfig: { environments: [ENV] } }),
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
        getByGitBranch: (_s: string, branch: string) => (branch === 'ticket-xyz' ? { todoId: 't1' } : null),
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

  it('promotes + records the ticket the deploy command pulled in and shipped', async () => {
    const tm = makeTerminalManager();
    const { service, history, updateTask, syncDeploy } = makeService(tm);

    // Deploy triggered while HEAD is still at `base` (nothing new yet).
    await service.trigger({ projectId: 'p1', environmentId: 'prod' });

    // The deploy command runs `git pull`, bringing in — and shipping — ticket-xyz.
    mergeTicketBranch('ticket-xyz');

    tm.emitExit(0);
    // The promotion runs a fire-and-forget chain that awaits real `git log` child
    // processes (not just microtasks), so poll until it settles.
    await vi.waitFor(() => expect(history[0].updatedTasks?.length).toBe(1), { timeout: 5000, interval: 25 });

    // The ticket the deploy actually shipped must be promoted to this env…
    expect(updateTask).toHaveBeenCalledWith('c1', expect.objectContaining({ status: makeDeployedStatus('prod') }));
    // …and recorded on the deploy record (Deploy tab Tickets pane) + cloud mirror.
    expect(history[0].updatedTasks?.map((t) => t.canonicalTaskId)).toEqual(['c1']);
    // Start-of-run `running` mirror + exactly one terminal mirror with tickets.
    expect(syncDeploy).toHaveBeenCalledTimes(2);
    expect(syncDeploy.mock.calls[1][0].tickets).toEqual([{ taskId: 'c1', title: 'Shipped ticket' }]);
    // The recorded commit reflects what actually shipped (post-pull HEAD), not the
    // pre-command SHA — so the NEXT deploy's scan range chains without a gap.
    expect(history[0].commitSha).toBe(git(dir, ['rev-parse', 'main']));
  });
});
