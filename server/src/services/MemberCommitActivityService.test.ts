import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { MemberCommitActivityService, periodKey } from './MemberCommitActivityService.js';
import { WorktreeManager } from './WorktreeManager.js';
import type { CommitAuthorMember } from '../edition/memberDirectory.js';

function git(cwd: string, args: string[], env: Record<string, string> = {}): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...env } }).trim();
}

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 9, 19, 12); // Monday 2026-10-19 12:00Z

describe('periodKey', () => {
  it('buckets like Postgres date_trunc in UTC (week = Monday, month = 1st)', () => {
    const sunday = Date.UTC(2026, 9, 25, 23, 59);
    expect(periodKey(sunday, 'day')).toBe('2026-10-25');
    expect(periodKey(sunday, 'week')).toBe('2026-10-19');
    expect(periodKey(Date.UTC(2026, 9, 19), 'week')).toBe('2026-10-19');
    expect(periodKey(Date.UTC(2026, 0, 2), 'week')).toBe('2025-12-29');
    expect(periodKey(sunday, 'month')).toBe('2026-10-01');
  });
});

describe('MemberCommitActivityService', () => {
  let dir: string;

  function commit(file: string, author: { name: string; email: string }, atMs: number): void {
    fs.writeFileSync(path.join(dir, file), `${file}\n${atMs}`);
    git(dir, ['add', '.']);
    const date = new Date(atMs).toISOString();
    git(dir, ['commit', '-q', '-m', file], {
      GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email, GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: 'Claude', GIT_COMMITTER_EMAIL: 'noreply@anthropic.com', GIT_COMMITTER_DATE: date,
    });
  }

  const members: Record<string, CommitAuthorMember> = {
    'jordan@example.com': { userId: 'u1', displayName: 'jordan' },
    'sam@example.com': { userId: 'u2', displayName: 'sam' },
  };

  function service(projects: Array<{ id: string; name: string; startingFolder: string; baseBranch: string | null }> = [{ id: 'p1', name: 'App', startingFolder: dir, baseBranch: null }]) {
    return new MemberCommitActivityService({
      serverId: 'srv',
      projectService: { list: () => projects },
      worktreeManager: new WorktreeManager(),
      identities: {
        refresh: async () => {},
        memberForEmail: (email) => (email ? members[email.toLowerCase()] ?? null : null),
      },
    });
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-activity-'));
    git(dir, ['init', '-q', '-b', 'main']);
    git(dir, ['config', 'commit.gpgsign', 'false']);
  });

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('counts non-merge base-branch commits per member per period, by author date', async () => {
    const jordan = { name: 'Jordan', email: 'Jordan@Example.com' };
    const sam = { name: 'Sam', email: 'sam@example.com' };
    const outsider = { name: 'Contractor', email: 'c@example.com' };
    commit('old', jordan, T0 - 10 * DAY); // before the window
    commit('a', jordan, T0);
    commit('b', jordan, T0 + 1000);
    commit('c', sam, T0 + DAY);
    // A job branch, merged with a merge commit: its commit counts, the merge doesn't.
    git(dir, ['checkout', '-q', '-b', 'ticket-1']);
    commit('d', outsider, T0 + DAY);
    git(dir, ['checkout', '-q', 'main']);
    git(dir, ['merge', '-q', '--no-ff', '-m', 'merge', 'ticket-1'], {
      GIT_AUTHOR_NAME: 'Sam', GIT_AUTHOR_EMAIL: 'sam@example.com', GIT_COMMITTER_NAME: 'Sam', GIT_COMMITTER_EMAIL: 'sam@example.com',
      GIT_AUTHOR_DATE: new Date(T0 + DAY).toISOString(), GIT_COMMITTER_DATE: new Date(T0 + DAY).toISOString(),
    });
    // Unmerged work doesn't count.
    git(dir, ['checkout', '-q', '-b', 'ticket-2']);
    commit('e', sam, T0 + DAY);
    git(dir, ['checkout', '-q', 'main']);

    const result = await service().activity(T0 - DAY, T0 + 2 * DAY, 'day');

    expect(result.unreadableProjects).toEqual([]);
    expect(result.buckets).toEqual([
      { period: '2026-10-19', members: [{ userId: 'u1', userName: 'jordan', commits: 2 }] },
      {
        period: '2026-10-20',
        members: expect.arrayContaining([
          { userId: 'u2', userName: 'sam', commits: 1 },
          { userId: 'git:c@example.com', userName: 'Contractor', commits: 1 },
        ]),
      },
    ]);
    expect(result.buckets[1].members).toHaveLength(2);
  });

  it('counts a repository shared by two projects once', async () => {
    commit('a', { name: 'Sam', email: 'sam@example.com' }, T0);
    const result = await service([
      { id: 'p1', name: 'App', startingFolder: dir, baseBranch: null },
      { id: 'p2', name: 'App again', startingFolder: dir, baseBranch: 'main' },
    ]).activity(T0 - DAY, T0 + DAY, 'week');
    expect(result.buckets).toEqual([{ period: '2026-10-19', members: [{ userId: 'u2', userName: 'sam', commits: 1 }] }]);
  });

  it('scoped to a project, counts only that project\'s repository', async () => {
    commit('a', { name: 'Sam', email: 'sam@example.com' }, T0);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-activity-other-'));
    try {
      git(other, ['init', '-q', '-b', 'main']);
      git(other, ['config', 'commit.gpgsign', 'false']);
      fs.writeFileSync(path.join(other, 'x'), 'x');
      git(other, ['add', '.']);
      git(other, ['commit', '-q', '-m', 'x'], {
        GIT_AUTHOR_NAME: 'Jordan', GIT_AUTHOR_EMAIL: 'jordan@example.com', GIT_AUTHOR_DATE: new Date(T0).toISOString(),
        GIT_COMMITTER_NAME: 'Jordan', GIT_COMMITTER_EMAIL: 'jordan@example.com', GIT_COMMITTER_DATE: new Date(T0).toISOString(),
      });
      const svc = service([
        { id: 'p1', name: 'App', startingFolder: dir, baseBranch: null },
        { id: 'p2', name: 'Other', startingFolder: other, baseBranch: null },
      ]);
      expect((await svc.activity(T0 - DAY, T0 + DAY, 'day', 'p2')).buckets)
        .toEqual([{ period: '2026-10-19', members: [{ userId: 'u1', userName: 'jordan', commits: 1 }] }]);
      expect((await svc.activity(T0 - DAY, T0 + DAY, 'day')).buckets[0].members).toHaveLength(2);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('skips a project folder that is not a repository', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-activity-plain-'));
    try {
      const result = await service([{ id: 'p3', name: 'Plain', startingFolder: plain, baseBranch: null }]).activity(0, Date.now(), 'month');
      expect(result).toEqual({ buckets: [], unreadableProjects: [] });
    } finally {
      fs.rmSync(plain, { recursive: true, force: true });
    }
  });
});
