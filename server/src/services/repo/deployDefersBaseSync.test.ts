import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BaseBranchSyncedPayload, DeployRecord } from '@runhq/server-protocol';
import { runGit } from '../git/gitExec.js';
import { ServerEventBus } from '../../events/ServerEventBus.js';
import { DeployService } from '../DeployService.js';
import { ProjectRepoService } from './ProjectRepoService.js';
import { DeployCheckoutGuard } from './DeployCheckoutGuard.js';
import { DeferredBaseSyncs } from './DeferredBaseSyncs.js';

/**
 * ticket-e0000005: a deploy runs its tests and deploy command in the project's
 * own checkout, and the base sync fast-forwarded that checkout after every
 * merge — mid-run. A project's 20-minute suite loaded test files at one commit
 * and app files at the next, and failed on the mix. Real git repos, the real
 * DeployService (PTYs doubled), the real base sync.
 */

const AUTHOR = ['-c', 'user.email=t@example.com', '-c', 'user.name=T'];

async function commit(dir: string, message: string, file: string, content: string) {
  fs.writeFileSync(path.join(dir, file), content);
  await runGit(dir, ['add', '.']);
  await runGit(dir, [...AUTHOR, 'commit', '-m', message]);
}

async function head(dir: string, ref = 'HEAD') {
  return (await runGit(dir, ['rev-parse', ref])).trim();
}

/** PTY double: sessions live until `exit` (or `lose`), exit routed by id. Listeners are kept per event, as the real manager does. */
function makeTerminals() {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const handlers = { [Symbol.iterator]: function* () { yield* (listeners.get('exit') ?? []); } };
  const live = new Map<string, string>(); // id → agentId
  let n = 0;
  return {
    createSession: vi.fn((agentId: string) => { const id = `term${++n}`; live.set(id, agentId); return id; }),
    getCleanLog: () => '',
    getCleanLineCount: () => 0,
    wasInterrupted: () => false,
    getSession: (id: string) => (live.has(id) ? { id, agentId: live.get(id)! } : undefined),
    write: vi.fn(),
    close: vi.fn(),
    on: (e: string, h: any) => { if (!listeners.has(e)) listeners.set(e, new Set()); listeners.get(e)!.add(h); },
    off: (e: string, h: any) => { listeners.get(e)?.delete(h); },
    exit(id: string, code: number) { for (const h of [...handlers]) h(id, code); live.delete(id); },
    /** The PTY vanished without an exit event (the orphan the reap exists for). */
    lose(id: string) { live.delete(id); },
  };
}

describe('a base sync while a deploy runs in the checkout', () => {
  let root: string;
  let seed: string;
  let ws: string;
  let bus: ServerEventBus;
  let synced: BaseBranchSyncedPayload[];
  let history: DeployRecord[];
  let tm: ReturnType<typeof makeTerminals>;
  let guard: DeployCheckoutGuard;
  let repo: ProjectRepoService;
  let deploy: DeployService;
  let deferred: DeferredBaseSyncs;
  const stateFile = () => path.join(root, 'data', 'deferred-base-syncs.json');

  const environments = [
    { id: 'stg', name: 'staging', branch: 'main', command: 'deploy stg', testCommand: 'run tests', onDeploySuccess: 'none' },
    { id: 'prd', name: 'production', branch: 'main', command: 'deploy prd', testCommand: 'run tests', onDeploySuccess: 'none' },
  ];
  const project = () => ({ id: 'p1', startingFolder: ws, baseBranch: 'main', deployConfig: { environments } });

  /** "A PR merged on GitHub": advance origin/main from the seed clone. */
  async function mergeOnGithub(file: string) {
    await commit(seed, `merge ${file}`, file, file);
    await runGit(seed, ['push', 'origin', 'main']);
    return head(seed);
  }

  /** What every caller of the sync does (mergeExecutor, baseBranchReconcile): sync, then broadcast. */
  async function syncAfterMerge(branch: string | null, trigger: BaseBranchSyncedPayload['trigger'] = 'pr_merged') {
    const sync = await repo.syncBaseAfterMerge('p1', 'main');
    bus.emit('base-branch:synced', { projectId: 'p1', trigger, sync, branch });
    return sync;
  }

  /** Wait for the asynchronous apply (git fetch + fast-forward) to report. */
  async function until(check: () => boolean, ms = 10_000) {
    const start = Date.now();
    while (!check()) {
      if (Date.now() - start > ms) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  function wire(filePath: string | null = stateFile()) {
    guard = new DeployCheckoutGuard();
    repo = new ProjectRepoService({ get: () => project() } as any, undefined, undefined, undefined, guard);
    const projectService: any = {
      get: () => project(),
      list: () => [project()],
      getDeployHistory: () => history,
      addDeployRecord: (_p: string, r: DeployRecord) => { history.unshift(r); },
      updateDeployRecord: (_p: string, id: string, patch: Partial<DeployRecord>) => {
        const r = history.find((x) => x.id === id); if (!r) return null; Object.assign(r, patch); return r;
      },
    };
    deploy = new DeployService({
      serverId: 's1', projectService, terminalManager: tm as any, eventBus: bus,
      canonicalTaskApi: { syncDeploy: vi.fn().mockResolvedValue(undefined) } as any,
      checkoutGuard: guard,
    });
    deferred = new DeferredBaseSyncs({ eventBus: bus, guard, repo, projects: { get: () => project() }, filePath });
  }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-basesync-'));
    const bare = path.join(root, 'origin.git');
    seed = path.join(root, 'seed');
    ws = path.join(root, 'ws');
    fs.mkdirSync(bare);
    await runGit(bare, ['init', '--bare', '-b', 'main']);
    fs.mkdirSync(seed);
    await runGit(seed, ['init', '-b', 'main']);
    await runGit(seed, ['remote', 'add', 'origin', bare]);
    await commit(seed, 'base', 'base.txt', 'base');
    await runGit(seed, ['push', '-u', 'origin', 'main']);
    await runGit(root, ['clone', bare, ws]);
    bus = new ServerEventBus();
    synced = [];
    bus.on('base-branch:synced', (p) => { synced.push(p); });
    history = [];
    tm = makeTerminals();
    wire();
  });

  afterEach(() => {
    deferred.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('leaves the checkout where the running tests found it, and says so (deferred_for_deploy)', async () => {
    const tested = await head(ws);
    await deploy.trigger({ projectId: 'p1', environmentId: 'stg' }); // tests now running in ws
    await mergeOnGithub('a.txt');

    const sync = await syncAfterMerge('feature-a');

    expect(sync).toEqual({ baseBranch: 'main', outcome: 'deferred_for_deploy', localTip: tested });
    expect(await head(ws)).toBe(tested);
    expect(fs.existsSync(path.join(ws, 'a.txt'))).toBe(false);
    // Fetched, so `origin/main` already knows the merge — only the checkout waits.
    expect(await head(ws, 'origin/main')).toBe(await head(seed));
    // Never reported as a landing while it waits: that would schedule a deploy of the old tree.
    expect(synced.some((p) => p.sync.outcome === 'fast_forwarded')).toBe(false);
  });

  it('applies the deferred merges as one fast-forward when the run ends, reporting each merge by branch', async () => {
    await deploy.trigger({ projectId: 'p1', environmentId: 'stg' });
    await mergeOnGithub('a.txt');
    await syncAfterMerge('feature-a');
    await syncAfterMerge(null, 'push'); // that merge's own push webhook
    const tip = await mergeOnGithub('b.txt');
    await syncAfterMerge('feature-b');
    expect(deferred.deferredBranches('p1')).toEqual(['feature-a', null, 'feature-b']);
    synced.length = 0;

    tm.exit('term1', 1); // tests fail: the run ends without deploying
    await until(() => synced.length >= 2);

    expect(await head(ws)).toBe(tip);
    expect(synced).toEqual([
      { projectId: 'p1', trigger: 'pr_merged', branch: 'feature-a', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } },
      { projectId: 'p1', trigger: 'pr_merged', branch: 'feature-b', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } },
    ]);
    expect(deferred.deferredBranches('p1')).toEqual([]);
    expect(fs.existsSync(stateFile())).toBe(false);
  });

  it('records the commit the run tested, not a merge that landed while it ran', async () => {
    const tested = await head(ws);
    await deploy.trigger({ projectId: 'p1', environmentId: 'stg' });
    await mergeOnGithub('a.txt');
    await syncAfterMerge('feature-a');

    tm.exit('term1', 0); // tests pass → deploy phase in the same, unmoved checkout
    expect(await head(ws)).toBe(tested);
    tm.exit('term2', 0); // deployed
    expect(history[0].outcome).toBe('success');
    expect(history[0].commitSha).toBe(tested);
    await until(() => synced.some((p) => p.sync.outcome === 'fast_forwarded'));
    expect(await head(ws)).toBe(await head(seed));
  });

  it('does not move the checkout while a second environment still deploys from it', async () => {
    const tested = await head(ws);
    await deploy.trigger({ projectId: 'p1', environmentId: 'stg' }); // term1
    await deploy.trigger({ projectId: 'p1', environmentId: 'prd' }); // term2, same checkout
    await mergeOnGithub('a.txt');
    await syncAfterMerge('feature-a');

    tm.exit('term1', 1); // staging's run ends; production's is still testing
    await new Promise((r) => setTimeout(r, 300));
    expect(await head(ws)).toBe(tested);
    expect(synced.map((p) => p.sync.outcome)).toEqual(['deferred_for_deploy']);
    // A sync arriving now is deferred too.
    expect((await repo.syncBaseAfterMerge('p1', 'main')).outcome).toBe('deferred_for_deploy');

    tm.exit('term2', 1);
    await until(() => synced.some((p) => p.sync.outcome === 'fast_forwarded'));
    expect(await head(ws)).toBe(await head(seed));
  });

  it('applies it when the run is reaped as an orphan (its PTY vanished without an exit)', async () => {
    await deploy.trigger({ projectId: 'p1', environmentId: 'stg' });
    await mergeOnGithub('a.txt');
    await syncAfterMerge('feature-a');

    tm.lose('term1');
    deploy.listHistory('p1'); // opening the Deploy tab reaps it

    await until(() => synced.some((p) => p.sync.outcome === 'fast_forwarded'));
    expect(history[0].interrupted).toBe(true);
    expect(await head(ws)).toBe(await head(seed));
    expect(synced.at(-1)).toMatchObject({ branch: 'feature-a', sync: { outcome: 'fast_forwarded' } });
  });

  it('a deploy the run\'s end starts (a scheduled deploy waiting for it) ships the deferred merge', async () => {
    await deploy.trigger({ projectId: 'p1', environmentId: 'stg' });
    const tip = await mergeOnGithub('a.txt');
    await syncAfterMerge('feature-a');
    let next: Promise<DeployRecord> | null = null;
    bus.on('deploy:update', ({ record }) => {
      if (record.environmentId === 'stg' && record.outcome === 'failure' && !next) {
        next = deploy.trigger({ projectId: 'p1', environmentId: 'stg' });
      }
    });

    tm.exit('term1', 1);
    const rerun = await next!;

    expect(rerun.commitSha).toBe(tip);
    expect(await head(ws)).toBe(tip);
  });

  it('a restart while deferred: the next boot applies it and still names the merge', async () => {
    await deploy.trigger({ projectId: 'p1', environmentId: 'stg' });
    await mergeOnGithub('a.txt');
    await syncAfterMerge('feature-a');
    expect(fs.existsSync(stateFile())).toBe(true);

    // The process dies with the run (no exit, no release); the next one boots.
    tm.lose('term1');
    deferred.stop();
    bus = new ServerEventBus();
    synced = [];
    bus.on('base-branch:synced', (p) => { synced.push(p); });
    wire();
    deploy.reconcileOrphanedRuns();
    expect(history[0].interrupted).toBe(true);

    await deferred.resume();

    expect(await head(ws)).toBe(await head(seed));
    expect(synced).toEqual([
      { projectId: 'p1', trigger: 'pr_merged', branch: 'feature-a', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } },
    ]);
    expect(fs.existsSync(stateFile())).toBe(false);
  });

  it('reports the merge as landed when the run\'s own `git pull` brought it in first', async () => {
    await deploy.trigger({ projectId: 'p1', environmentId: 'stg' });
    await mergeOnGithub('a.txt');
    await syncAfterMerge('feature-a');
    await runGit(ws, ['merge', '--ff-only', 'origin/main']); // the deploy command's pull

    tm.exit('term1', 1);
    await until(() => synced.length >= 2);
    expect(synced.at(-1)).toEqual({ projectId: 'p1', trigger: 'pr_merged', branch: 'feature-a', sync: { baseBranch: 'main', outcome: 'fast_forwarded' } });
  });

  it('a refused fast-forward after the run is reported once, owned by the first merge', async () => {
    await deploy.trigger({ projectId: 'p1', environmentId: 'stg' });
    await mergeOnGithub('a.txt');
    await syncAfterMerge('feature-a');
    await mergeOnGithub('b.txt');
    await syncAfterMerge('feature-b');
    fs.writeFileSync(path.join(ws, 'b.txt'), 'local, untracked'); // the merge would overwrite it

    tm.exit('term1', 1);
    await until(() => synced.length >= 3);
    expect(synced.at(-1)).toEqual({
      projectId: 'p1', trigger: 'pr_merged', branch: 'feature-a', mergedBranches: ['feature-a', 'feature-b'],
      sync: { baseBranch: 'main', outcome: 'dirty', blockedPaths: ['b.txt'] },
    });
  });

  it('with no deploy running, a sync fast-forwards as it always has', async () => {
    await mergeOnGithub('a.txt');
    expect(await syncAfterMerge('feature-a')).toEqual({ baseBranch: 'main', outcome: 'fast_forwarded' });
    expect(await head(ws)).toBe(await head(seed));
  });

  it('a deploy finished before the sync leaves it unaffected', async () => {
    await deploy.trigger({ projectId: 'p1', environmentId: 'stg' });
    tm.exit('term1', 1);
    await mergeOnGithub('a.txt');
    expect((await repo.syncBaseAfterMerge('p1', 'main')).outcome).toBe('fast_forwarded');
  });
});
