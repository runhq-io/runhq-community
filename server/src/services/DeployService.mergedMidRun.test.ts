import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DeployService } from './DeployService.js';
import { ProjectRepoService } from './repo/ProjectRepoService.js';
import { makeDeployedStatus } from '@runhq/server-protocol';
import type { DeployRecord } from '@runhq/server-protocol';

/**
 * Regression: a PR merged on GitHub WHILE a deploy ran was recorded as shipped
 * by that deploy.
 *
 * A deploy started at one PR's merge commit; three more PRs merged during
 * its 14-minute test phase, their tickets went to `merged`, and the finished
 * run promoted all four to "Deployed → production" and listed them under
 * Shipped — though the checkout (held by the deploy's checkout guard) shipped
 * only the first. Promotion went by ticket STATUS alone.
 *
 * Driven through the real `trigger() → exit` path, against a real clone of a
 * bare "GitHub" repo and the real ProjectRepoService: merges land on origin
 * mid-run, and the checkout only fetches them (what a deferred base sync's
 * first step does) — its `main` stays at the commit the run ships.
 */
function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

describe('DeployService — a PR merged while the deploy runs is not shipped by it', () => {
  const ENV = { id: 'prod', name: 'production', branch: 'main', command: 'echo deploy', onDeploySuccess: 'promote' };
  let root: string;
  let origin: string; // the bare "GitHub" repo
  let github: string; // where PRs are merged and pushed from
  let dir: string; // the project checkout the deploy runs in

  const config = (cwd: string) => {
    git(cwd, ['config', 'user.email', 'test@example.com']);
    git(cwd, ['config', 'user.name', 'Test']);
    git(cwd, ['config', 'commit.gpgsign', 'false']);
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-midrun-'));
    origin = path.join(root, 'origin.git');
    github = path.join(root, 'github');
    dir = path.join(root, 'project');
    git(root, ['init', '-q', '--bare', '-b', 'main', origin]);
    git(root, ['clone', '-q', origin, github]);
    config(github);
    git(github, ['checkout', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(github, 'base.txt'), 'base');
    git(github, ['add', '.']);
    git(github, ['commit', '-q', '-m', 'base commit']);
    git(github, ['push', '-q', 'origin', 'main']);
    git(root, ['clone', '-q', origin, dir]);
    config(dir);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  /** Commit work on `branch` (cut from origin's main) and push it — a job's branch, local in the checkout as a job's worktree branch is. */
  function pushBranch(branch: string, file = `${branch}.txt`): void {
    git(github, ['fetch', '-q', 'origin']);
    git(github, ['checkout', '-q', '-B', branch, 'origin/main']);
    fs.writeFileSync(path.join(github, file), `work on ${branch} ${Math.random()}`);
    git(github, ['add', '.']);
    git(github, ['commit', '-q', '-m', `work for ${branch}`]);
    git(github, ['push', '-q', '-f', 'origin', branch]);
    git(dir, ['fetch', '-q', 'origin', `+${branch}:${branch}`]);
  }

  /** Merge a pushed branch on "GitHub" with a PR merge commit. */
  let prNumber = 100;
  function mergePr(branch: string): void {
    git(github, ['fetch', '-q', 'origin']);
    git(github, ['checkout', '-q', '-B', 'main', 'origin/main']);
    git(github, ['merge', '-q', '--no-ff', `origin/${branch}`, '-m', `Merge pull request #${prNumber++} from acme/${branch}`]);
    git(github, ['push', '-q', 'origin', 'main']);
  }

  /** The checkout's base sync, all the way: fetch + fast-forward main. */
  function syncCheckout(): void {
    git(dir, ['fetch', '-q', 'origin']);
    git(dir, ['merge', '-q', '--ff-only', 'origin/main']);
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

  /** `branches` maps each ticket id to its jobs' branches. */
  function makeService(tm: ReturnType<typeof makeTerminalManager>, branches: Record<string, string[]>) {
    const history: DeployRecord[] = [];
    const tasks = new Map(Object.keys(branches).map((id) => [id, { id, canonicalTaskId: `c-${id}`, status: 'done', title: `Ticket ${id}` }]));
    const updateTask = vi.fn(async (cid: string, patch: { status: string }) => {
      const t = [...tasks.values()].find((t) => t.canonicalTaskId === cid);
      if (t) t.status = patch.status;
    });
    const project = { id: 'p1', name: 'Proj', startingFolder: dir, deployConfig: { environments: [ENV] } };
    const projectService = {
      get: () => project,
      list: () => [project],
      getDeployHistory: () => history,
      addDeployRecord: (_p: string, rec: DeployRecord) => { history.unshift(rec); },
      updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
        const rec = history.find((r) => r.id === id);
        if (!rec) return null;
        Object.assign(rec, patch);
        return rec;
      },
    };
    // The deploy's cloud mirror: sent once more, with the terminal outcome and the shipped tickets, as the very
    // last step of resolving them (DeployService's exit handler) — the signal that promotion is done.
    const syncDeploy = vi.fn().mockResolvedValue(undefined);
    const deps: any = {
      serverId: 's1', projectService, terminalManager: tm, eventBus: { emit: vi.fn() },
      jobService: {
        getByGitBranch: (_s: string, branch: string) => {
          const todoId = Object.keys(branches).find((id) => branches[id].includes(branch));
          return todoId ? { todoId } : null;
        },
        listByTodoId: (todoId: string) => (branches[todoId] ?? []).map((gitBranch, i) => ({ id: `job-${todoId}-${i}`, todoId, gitBranch })),
        archive: vi.fn(), get: (id: string) => ({ id }),
      },
      taskReadService: { list: async () => [...tasks.values()], get: async (id: string) => tasks.get(id) ?? null },
      executionStateService: { markDeployed: vi.fn(), clearDeployed: vi.fn() },
      canonicalTaskApi: { updateTask, syncDeploy, addActivity: async (taskId: string, body: Record<string, unknown>) => ({ id: `act_${taskId}`, taskId, type: body.type, createdAt: new Date().toISOString() }) },
      repoService: new ProjectRepoService({ get: () => project } as any),
    };
    const setStatus = (id: string, status: string) => { tasks.get(id)!.status = status; };
    return { service: new DeployService(deps), history, updateTask, setStatus, syncDeploy };
  }

  /**
   * The run exits, and promotion — a fire-and-forget chain over real git processes — finishes: its last step is
   * the terminal cloud mirror. Waiting on that, not on the record standing still for a while: under load the
   * chain had not written anything yet when a "nothing changed for 150ms" check passed (the production deploy's
   * test run, where both "ships" tests read `updatedTasks` as undefined).
   */
  async function finish(tm: ReturnType<typeof makeTerminalManager>, syncDeploy: ReturnType<typeof vi.fn>): Promise<void> {
    tm.emitExit(0);
    await vi.waitFor(
      () => expect(syncDeploy).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' })),
      { timeout: 20_000, interval: 25 },
    );
  }

  it('ships only the tickets in the deployed commit; mid-run merges wait for the next deploy', { timeout: 30_000 }, async () => {
    const tm = makeTerminalManager();
    const { service, history, updateTask, setStatus, syncDeploy } = makeService(tm, { a: ['ticket-a'], b: ['ticket-b'] });

    pushBranch('ticket-a');
    mergePr('ticket-a');
    syncCheckout();
    setStatus('a', 'merged');
    pushBranch('ticket-b');

    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    const shippedSha = git(dir, ['rev-parse', 'main']);

    // Mid-run: ticket-b's PR merges on GitHub, the cloud marks its ticket
    // merged, and the checkout fetches (its main stays put: the run holds it).
    mergePr('ticket-b');
    setStatus('b', 'merged');
    git(dir, ['fetch', '-q', 'origin']);

    // The running deploy's Tickets tab previews what it ships: a, not b.
    const preview = await service.previewDeployTickets('p1', 'prod');
    expect(preview.tickets.map((t) => t.todoId)).toEqual(['a']);

    await finish(tm, syncDeploy);

    expect(history[0].commitSha).toBe(shippedSha);
    expect(history[0].updatedTasks?.map((t) => t.todoId)).toEqual(['a']);
    expect(updateTask).toHaveBeenCalledWith('c-a', expect.objectContaining({ status: makeDeployedStatus('prod') }));
    expect(updateTask).not.toHaveBeenCalledWith('c-b', expect.objectContaining({ status: makeDeployedStatus('prod') }));

    // Once the checkout catches up, b is what the next deploy ships.
    syncCheckout();
    const next = await service.previewDeployTickets('p1', 'prod');
    expect(next.tickets.map((t) => t.todoId)).toEqual(['b']);
  });

  it('holds a ticket whose second round merged mid-run, even though its first round is in the deploy', { timeout: 30_000 }, async () => {
    const tm = makeTerminalManager();
    const { service, history, setStatus, syncDeploy } = makeService(tm, { r: ['ticket-r', 'ticket-r2'] });

    pushBranch('ticket-r');
    mergePr('ticket-r');
    syncCheckout();
    pushBranch('ticket-r2', 'round2.txt');

    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    mergePr('ticket-r2');
    setStatus('r', 'merged');
    git(dir, ['fetch', '-q', 'origin']);

    await finish(tm, syncDeploy);
    expect(history[0].updatedTasks ?? []).toEqual([]);
  });

  it('still ships a ticket whose only other branch is an abandoned round that never merged', { timeout: 30_000 }, async () => {
    const tm = makeTerminalManager();
    const { service, history, setStatus, syncDeploy } = makeService(tm, { d: ['ticket-d', 'ticket-d-abandoned'] });

    pushBranch('ticket-d-abandoned', 'abandoned.txt');
    pushBranch('ticket-d');
    mergePr('ticket-d');
    syncCheckout();
    git(dir, ['fetch', '-q', 'origin']);
    setStatus('d', 'merged');

    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    await finish(tm, syncDeploy);
    expect(history[0].updatedTasks?.map((t) => t.todoId)).toEqual(['d']);
  });

  it('still ships a merged ticket with no branch the repo knows (merged by hand, branch deleted)', { timeout: 30_000 }, async () => {
    const tm = makeTerminalManager();
    const { service, history, setStatus, syncDeploy } = makeService(tm, { h: ['ticket-gone'] });
    setStatus('h', 'merged');

    await service.trigger({ projectId: 'p1', environmentId: 'prod' });
    await finish(tm, syncDeploy);
    expect(history[0].updatedTasks?.map((t) => t.todoId)).toEqual(['h']);
  });
});
