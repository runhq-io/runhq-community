import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  StorageService, StorageActionError, parseDockerSize, parseDockerDf, parseDockerReclaimed, countDirtyFiles,
  type StorageExec, type StorageServiceDeps,
} from './StorageService.js';

describe('parseDockerSize', () => {
  it('reads Docker’s decimal human sizes', () => {
    expect(parseDockerSize('4.572GB')).toBe(4_572_000_000);
    expect(parseDockerSize('63B')).toBe(63);
    expect(parseDockerSize('334.9MB')).toBe(334_900_000);
    expect(parseDockerSize('1.13GB (94%)')).toBe(1_130_000_000);
    expect(parseDockerSize('0B')).toBe(0);
    expect(parseDockerSize('12kB')).toBe(12_000);
    expect(parseDockerSize('nope')).toBeNull();
  });
});

const DOCKER_DF = [
  '{"Active":"2","Reclaimable":"2.213GB (48%)","Size":"4.572GB","TotalCount":"7","Type":"Images"}',
  '{"Active":"1","Reclaimable":"63B (0%)","Size":"334.9MB","TotalCount":"2","Type":"Containers"}',
  '{"Active":"1","Reclaimable":"1.13GB (94%)","Size":"1.201GB","TotalCount":"8","Type":"Local Volumes"}',
  '{"Active":"0","Reclaimable":"0B","Size":"0B","TotalCount":"0","Type":"Build Cache"}',
].join('\n');

describe('parseDockerDf', () => {
  it('parses the four lines of `docker system df --format json`', () => {
    expect(parseDockerDf(DOCKER_DF)).toEqual({
      images: { total: 7, active: 2, sizeBytes: 4_572_000_000, reclaimableBytes: 2_213_000_000 },
      containers: { total: 2, active: 1, sizeBytes: 334_900_000, reclaimableBytes: 63 },
      volumes: { total: 8, active: 1, sizeBytes: 1_201_000_000, reclaimableBytes: 1_130_000_000 },
      buildCache: { total: 0, active: 0, sizeBytes: 0, reclaimableBytes: 0 },
    });
  });
  it('is null when a line is missing — half an accounting is not one', () => {
    expect(parseDockerDf(DOCKER_DF.split('\n').slice(0, 2).join('\n'))).toBeNull();
  });
});

describe('parseDockerReclaimed', () => {
  it('reads the prune summary line', () => {
    expect(parseDockerReclaimed('Deleted Images:\nuntagged: x\n\nTotal reclaimed space: 2.213GB\n')).toBe(2_213_000_000);
    expect(parseDockerReclaimed('nothing')).toBeNull();
  });
});

describe('countDirtyFiles', () => {
  it('counts modified and untracked files, renames once, and never coder-runtime locks', () => {
    const porcelain = [
      ' M src/a.ts',
      '?? notes.txt',
      'R  old.ts -> new.ts',
      '?? .claude/scheduled_tasks.lock',
      '',
    ].join('\n');
    expect(countDirtyFiles(porcelain)).toBe(3);
    expect(countDirtyFiles('')).toBe(0);
  });
});

/**
 * A fake for the child processes the survey runs. `docker` and `pnpm` answer
 * from the script; `nice … du -sk` and `du -sk` measure the temp folders for
 * real-enough (a fixed 1 KB per file).
 */
function fakeExec(script: {
  docker?: (args: string[]) => string | Error;
  pnpmStore?: string;
  onExec?: (cmd: string, args: string[]) => void;
}): StorageExec {
  const sizeOf = (dir: string): number => {
    let files = 0;
    const walk = (d: string) => {
      for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
        if (entry.isDirectory()) walk(path.join(d, entry.name));
        else files += 1;
      }
    };
    walk(dir);
    return files;
  };
  return async (cmd, args) => {
    script.onExec?.(cmd, args);
    const real = cmd === 'nice' ? args.slice(2) : [cmd, ...args];
    if (real[0] === 'du') {
      const dir = real[real.length - 1];
      return { stdout: `${sizeOf(dir)}\t${dir}\n`, stderr: '' };
    }
    if (real[0] === 'docker') {
      const answer = script.docker?.(real.slice(1));
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw Object.assign(new Error('spawn docker ENOENT'), { code: 'ENOENT' });
      return { stdout: answer, stderr: '' };
    }
    if (real[0] === 'pnpm' && real[1] === 'store' && real[2] === 'path') {
      if (!script.pnpmStore) throw Object.assign(new Error('spawn pnpm ENOENT'), { code: 'ENOENT' });
      return { stdout: `${script.pnpmStore}\n`, stderr: '' };
    }
    if (real[0] === 'pnpm' && real[1] === 'store' && real[2] === 'prune') {
      return { stdout: 'Removed all cached metadata files\n', stderr: '' };
    }
    throw new Error(`unexpected exec: ${cmd} ${args.join(' ')}`);
  };
}

describe('StorageService', () => {
  let root: string;
  let home: string;
  let worktreeRoot: string;
  let emitted: Array<[string, unknown]>;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-svc-'));
    home = path.join(root, 'home');
    worktreeRoot = path.join(home, 'worktrees');
    fs.mkdirSync(worktreeRoot, { recursive: true });
    emitted = [];
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  function mkfiles(dir: string, n: number) {
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < n; i += 1) fs.writeFileSync(path.join(dir, `f${i}`), 'x');
  }

  /** Two projects; the first lists one worktree in the root, the second shares p1's checkout. */
  function makeService(overrides: Partial<StorageServiceDeps> & {
    listed?: Array<{ branch: string; worktreePath: string; headCommit: string }> | Error;
    docker?: (args: string[]) => string | Error;
    status?: Record<string, string | Error>;
  } = {}): StorageService {
    const listed = overrides.listed ?? [
      { branch: 'ticket-aaaa1111', worktreePath: path.join(worktreeRoot, 'ticket-aaaa1111'), headCommit: 'a' },
    ];
    const deps: StorageServiceDeps = {
      serverId: 'ws_test',
      dataDir: root,
      worktreeRoot,
      homeDir: home,
      tmpDir: path.join(root, 'tmp'),
      projectService: {
        list: () => [
          { id: 'p1', name: 'Alpha', startingFolder: path.join(root, 'repo'), baseBranch: 'master' },
          { id: 'p2', name: 'Alpha again', startingFolder: path.join(root, 'repo') },
          { id: 'p3', name: 'Unlinked', startingFolder: null },
        ],
      },
      worktreeManager: {
        list: async () => { if (listed instanceof Error) throw listed; return listed; },
        resolveBaseBranch: async () => 'master',
        baseMeasureRef: async (_r, b) => `origin/${b}`,
        resolveCommit: async () => 'base-sha',
        commitTimesMs: async (_r, shas) => new Map(shas.map((s) => [s, 1_000])),
        createdAtMs: async () => 500,
        diskUsageBytes: async (p) => fs.readdirSync(p).length * 1024,
      },
      worktreeMetricsService: {
        read: () => ({ sizeBytes: 2048, sizePending: false, mergedIntoBase: true, aheadOfBase: 1, divergencePending: false }),
      },
      jobService: { listByProject: () => [] },
      exec: fakeExec({ docker: overrides.docker, pnpmStore: path.join(home, 'pnpm-store') }),
      runGit: async (cwd) => {
        const answer = overrides.status?.[cwd] ?? '';
        if (answer instanceof Error) throw answer;
        return answer;
      },
      eventBus: { emit: (...args: unknown[]) => { emitted.push(args as [string, unknown]); } } as never,
      now: () => 1_700_000_000_000,
      ...overrides,
    };
    return new StorageService(deps);
  }

  it('starts with no survey and nothing running', () => {
    expect(makeService().state()).toEqual({ survey: null, surveying: false });
  });

  it('surveys worktrees once per shared checkout, with verdicts, and announces itself', async () => {
    mkfiles(path.join(worktreeRoot, 'ticket-aaaa1111'), 2);
    const svc = makeService({ status: { [path.join(worktreeRoot, 'ticket-aaaa1111')]: ' M a.ts\n' } });
    const survey = await svc.survey();
    expect(svc.state().surveying).toBe(false);
    expect(survey.surveyedAt).toBe(1_700_000_000_000);
    expect(survey.volume?.path).toBe(root);
    // p2 shares p1's folder: its worktrees are p1's, listed once.
    expect(survey.worktrees).toHaveLength(1);
    expect(survey.worktrees[0]).toMatchObject({
      projectId: 'p1', projectName: 'Alpha', branch: 'ticket-aaaa1111', sizeBytes: 2048,
      mergedIntoBase: true, dirtyFiles: 1, inUseByJobId: null, verdict: 'uncommitted', createdAt: 500, updatedAt: 1_000,
    });
    expect(emitted).toContainEqual(['storage:changed', { surveyedAt: 1_700_000_000_000 }]);
  });

  it('surveys a detached-HEAD tree with no branch and no task, rather than a blank branch', async () => {
    const wt = path.join(worktreeRoot, 'scratch');
    mkfiles(wt, 1);
    const svc = makeService({ listed: [{ branch: '', worktreePath: wt, headCommit: 'd' }] });
    const survey = await svc.survey();
    expect(survey.worktrees[0]).toMatchObject({ branch: null, task: null, worktreePath: wt });
  });

  it('names the live job that holds a tree — by realpath, archived jobs included', async () => {
    const wt = path.join(worktreeRoot, 'ticket-aaaa1111');
    mkfiles(wt, 1);
    const link = path.join(root, 'link-home');
    fs.symlinkSync(home, link);
    const listByProject = vi.fn(() => [
      { id: 'job-done', status: 'completed', gitWorktreePath: wt },
      { id: 'job-idle', status: 'idle', gitWorktreePath: path.join(link, 'worktrees', 'ticket-aaaa1111') },
    ]);
    const svc = makeService({ jobService: { listByProject } as never });
    const survey = await svc.survey();
    expect(listByProject).toHaveBeenCalledWith('p1', { includeArchived: true });
    expect(survey.worktrees[0]).toMatchObject({ inUseByJobId: 'job-idle', verdict: 'in_use' });
  });

  it('an unreadable tree is unknown, never safe', async () => {
    const wt = path.join(worktreeRoot, 'ticket-aaaa1111');
    mkfiles(wt, 1);
    const svc = makeService({ status: { [wt]: new Error('not a git dir') } });
    const survey = await svc.survey();
    expect(survey.worktrees[0]).toMatchObject({ dirtyFiles: null, verdict: 'unknown' });
  });

  it('finds leftover folders — those under the root that no project lists — and sizes them', async () => {
    mkfiles(path.join(worktreeRoot, 'ticket-aaaa1111'), 1);
    mkfiles(path.join(worktreeRoot, 'ticket-orphan99'), 3);
    fs.writeFileSync(path.join(worktreeRoot, 'stray-file'), 'not a folder');
    mkfiles(path.join(worktreeRoot, '.hidden'), 1);
    const survey = await makeService().survey();
    expect(survey.orphans).toEqual([
      { path: path.join(worktreeRoot, 'ticket-orphan99'), name: 'ticket-orphan99', sizeBytes: 3 * 1024 },
    ]);
  });

  it('skips leftover detection, with a warning, when a project’s listing failed', async () => {
    mkfiles(path.join(worktreeRoot, 'ticket-orphan99'), 3);
    const survey = await makeService({ listed: new Error('git exploded') }).survey();
    expect(survey.orphans).toEqual([]);
    expect(survey.worktrees).toEqual([]);
    expect(survey.warnings.join('\n')).toMatch(/Alpha: the worktree list could not be read/);
    expect(survey.warnings.join('\n')).toMatch(/Leftover folders were not checked/);
  });

  it('measures the declared caches, present or not, in catalog order', async () => {
    mkfiles(path.join(home, '.npm', '_cacache', 'content'), 4);
    mkfiles(path.join(home, '.cache', 'ms-playwright', 'chromium'), 2);
    mkfiles(path.join(home, 'pnpm-store', 'v3'), 5);
    const survey = await makeService().survey();
    expect(survey.caches.map((c) => c.id)).toEqual(['npm', 'pnpm', 'playwright', 'pip', 'cargo', 'tmp']);
    expect(survey.caches.find((c) => c.id === 'npm')).toMatchObject({ present: true, sizeBytes: 4 * 1024, cleanable: true, reclaimableBytes: 4 * 1024 });
    // A prune keeps what projects still link: the store's size is not a promise.
    expect(survey.caches.find((c) => c.id === 'pnpm')).toMatchObject({ present: true, sizeBytes: 5 * 1024, path: path.join(home, 'pnpm-store'), reclaimableBytes: null });
    expect(survey.caches.find((c) => c.id === 'pip')).toMatchObject({ present: false, sizeBytes: 0, reclaimableBytes: 0 });
    expect(survey.caches.find((c) => c.id === 'tmp')).toMatchObject({ cleanable: false, path: path.join(root, 'tmp'), reclaimableBytes: 0 });
  });

  it('reads Docker’s accounting, and reports null when docker is absent', async () => {
    const withDocker = await makeService({ docker: () => DOCKER_DF }).survey();
    expect(withDocker.docker?.images.reclaimableBytes).toBe(2_213_000_000);
    const without = await makeService().survey();
    expect(without.docker).toBeNull();
    expect(without.warnings).toEqual([]);
  });

  it('a docker that is there but does not answer is a warning, not "no Docker here"', async () => {
    const down = await makeService({ docker: () => Object.assign(new Error('failed'), { stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock\nmore' }) }).survey();
    expect(down.docker).toBeNull();
    expect(down.warnings).toEqual(['Docker’s accounting could not be read (Cannot connect to the Docker daemon at unix:///var/run/docker.sock).']);
  });

  it('runs one survey at a time — a second call joins the first', async () => {
    const svc = makeService();
    const a = svc.survey();
    expect(svc.state().surveying).toBe(true);
    const b = svc.survey();
    expect(b).toBe(a);
    await a;
    expect(emitted.filter(([e]) => e === 'storage:changed')).toHaveLength(1);
  });

  describe('cleanCache', () => {
    it('deletes a deletable cache and reports what came back', async () => {
      mkfiles(path.join(home, '.npm', '_cacache', 'content'), 4);
      const svc = makeService();
      await svc.survey();
      const result = await svc.cleanCache('npm');
      expect(result.freedBytes).toBe(4 * 1024);
      expect(result.volume?.path).toBe(root);
      expect(fs.existsSync(path.join(home, '.npm', '_cacache'))).toBe(false);
      // The held survey now shows it empty — no re-survey needed.
      expect(svc.state().survey?.caches.find((c) => c.id === 'npm')).toMatchObject({ present: false, sizeBytes: 0, reclaimableBytes: 0 });
    });

    it('prunes the pnpm store through pnpm, never by deleting it', async () => {
      mkfiles(path.join(home, 'pnpm-store', 'v3'), 5);
      const execs: string[] = [];
      const svc = makeService({ exec: fakeExec({ pnpmStore: path.join(home, 'pnpm-store'), onExec: (c, a) => execs.push([c, ...a].join(' ')) }) });
      const result = await svc.cleanCache('pnpm');
      expect(execs).toContain('pnpm store prune');
      expect(fs.existsSync(path.join(home, 'pnpm-store', 'v3'))).toBe(true);
      expect(result.freedBytes).toBe(0);
    });

    it('refuses the temp dir', async () => {
      await expect(makeService().cleanCache('tmp')).rejects.toBeInstanceOf(StorageActionError);
    });
  });

  describe('pruneDocker', () => {
    it('prunes without volumes or -a, reports the reclaimed size, and re-reads the accounting', async () => {
      const calls: string[][] = [];
      const svc = makeService({
        docker: (args) => {
          calls.push(args);
          return args[1] === 'prune' ? 'Deleted Images:\n\nTotal reclaimed space: 2.213GB\n' : DOCKER_DF;
        },
      });
      await svc.survey();
      const result = await svc.pruneDocker();
      expect(calls).toContainEqual(['system', 'prune', '-f']);
      expect(calls.some((a) => a.includes('--volumes') || a.includes('-a'))).toBe(false);
      expect(result.freedBytes).toBe(2_213_000_000);
      expect(svc.state().survey?.docker).not.toBeNull();
    });

    it('is a 404 when docker is not on the machine', async () => {
      await expect(makeService().pruneDocker()).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('removeOrphans', () => {
    it('deletes only direct children of the root that no project lists, re-listed now', async () => {
      const orphan = path.join(worktreeRoot, 'ticket-orphan99');
      const listedWt = path.join(worktreeRoot, 'ticket-aaaa1111');
      mkfiles(orphan, 2);
      mkfiles(listedWt, 1);
      const svc = makeService();
      await svc.survey();
      const result = await svc.removeOrphans([
        orphan,
        listedWt,
        path.join(worktreeRoot, '..', 'worktrees', 'ticket-orphan99'), // same folder, spelled with traversal
        path.join(root, 'elsewhere'),
        path.join(worktreeRoot, 'never-existed'),
        path.join(worktreeRoot, 'nested', 'deep'),
      ]);
      expect(result.deleted).toEqual([orphan]);
      expect(result.failed).toEqual([
        { path: listedWt, error: 'This folder is a project’s worktree' },
        { path: path.join(root, 'elsewhere'), error: 'Not a folder under the worktree root' },
        { path: path.join(worktreeRoot, 'never-existed'), error: 'No such folder' },
        { path: path.join(worktreeRoot, 'nested', 'deep'), error: 'Not a folder under the worktree root' },
      ]);
      expect(fs.existsSync(orphan)).toBe(false);
      expect(fs.existsSync(listedWt)).toBe(true);
      expect(svc.state().survey?.orphans).toEqual([]);
    });

    it('recognises the root and its folders under another spelling (a symlinked home)', async () => {
      const orphan = path.join(worktreeRoot, 'ticket-orphan99');
      const listedWt = path.join(worktreeRoot, 'ticket-aaaa1111');
      mkfiles(orphan, 1);
      mkfiles(listedWt, 1);
      const link = path.join(root, 'link-home');
      fs.symlinkSync(home, link);
      const svc = makeService();
      const result = await svc.removeOrphans([
        path.join(link, 'worktrees', 'ticket-orphan99'),
        path.join(link, 'worktrees', 'ticket-aaaa1111'),
      ]);
      expect(result.deleted).toEqual([path.join(link, 'worktrees', 'ticket-orphan99')]);
      expect(result.failed).toEqual([{ path: path.join(link, 'worktrees', 'ticket-aaaa1111'), error: 'This folder is a project’s worktree' }]);
      expect(fs.existsSync(orphan)).toBe(false);
      expect(fs.existsSync(listedWt)).toBe(true);
    });

    it('leaves every folder alone when a listing cannot be read', async () => {
      const orphan = path.join(worktreeRoot, 'ticket-orphan99');
      mkfiles(orphan, 1);
      const result = await makeService({ listed: new Error('down') }).removeOrphans([orphan]);
      expect(result.deleted).toEqual([]);
      expect(result.failed[0].error).toMatch(/could not be read/);
      expect(fs.existsSync(orphan)).toBe(true);
    });
  });

  it('forgets removed worktrees from the held survey', async () => {
    mkfiles(path.join(worktreeRoot, 'ticket-aaaa1111'), 1);
    const svc = makeService();
    await svc.survey();
    svc.forgetWorktrees([{ projectId: 'p1', worktreePath: path.join(worktreeRoot, 'ticket-aaaa1111') }]);
    expect(svc.state().survey?.worktrees).toEqual([]);
  });

  it('every mutation refreshes the held survey’s volume, so a re-read never shows a stale bar', async () => {
    mkfiles(path.join(home, '.npm', '_cacache'), 1);
    const svc = makeService();
    await svc.survey();
    // Age the held reading, then act: the held copy must carry a fresh one.
    const stale = { path: 'stale', totalBytes: 1, usedBytes: 1, freeBytes: 0 };
    (svc as unknown as { current: { volume: unknown } }).current.volume = stale;
    svc.forgetWorktrees([{ projectId: 'p1', worktreePath: path.join(worktreeRoot, 'ticket-aaaa1111') }]);
    expect(svc.state().survey?.volume).not.toEqual(stale);
    (svc as unknown as { current: { volume: unknown } }).current.volume = stale;
    await svc.cleanCache('npm');
    expect(svc.state().survey?.volume).not.toEqual(stale);
  });
});
