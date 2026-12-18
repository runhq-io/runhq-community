/**
 * The two job lookups the privacy checks make per item — per channel of every
 * permission check and WebSocket send (`jobIdOfChannel`), per pull request of
 * every list (`jobIdsOnGitBranch`). Same answers as the full-row list queries,
 * and each served by an index: a table scan per item froze the server for up to
 * a second on a 1,200-PR, 850-job workspace (ticket e0100024).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { initDb, closeDb, getDb } from '../db/index.js';
import { jobs } from '../db/schema.js';
import { JobService } from './JobService.js';

const SERVER = 'ws_test_privacy_lookups';

describe('JobService privacy lookups', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  function seed(name: string, set: Partial<typeof jobs.$inferInsert>, serverId = SERVER): string {
    const id = svc.create({ agentId: 'ae', projectId: 'p', name }, serverId).id;
    getDb().update(jobs).set(set).where(eq(jobs.id, id)).run();
    return id;
  }

  const plan = (query: string): string =>
    (getDb().all(sql.raw(`EXPLAIN QUERY PLAN ${query}`)) as { detail: string }[]).map((r) => r.detail).join(' | ');

  describe('jobIdOfChannel', () => {
    it('answers what listByChannel (archived included) answers first', () => {
      const first = seed('first', { channelId: 'ch_1', sortOrder: 0, createdAt: 1_000 });
      seed('second', { channelId: 'ch_1', sortOrder: 1, createdAt: 2_000 });
      seed('other', { channelId: 'ch_2' });

      expect(svc.jobIdOfChannel('ch_1')).toBe(first);
      expect(svc.jobIdOfChannel('ch_1')).toBe(svc.listByChannel('ch_1', { includeArchived: true })[0]?.id);
    });

    it('finds an archived job', () => {
      const archived = seed('archived', { channelId: 'ch_a', archivedAt: 5_000 });
      expect(svc.jobIdOfChannel('ch_a')).toBe(archived);
    });

    it('is null for a channel no job is behind', () => {
      seed('job', { channelId: 'ch_1' });
      expect(svc.jobIdOfChannel('ch_none')).toBeNull();
    });
  });

  describe('jobIdsOnGitBranch', () => {
    it('answers every job on the branch on this server, newest first', () => {
      const older = seed('older', { gitBranch: 'feat/x', createdAt: 1_000 });
      const newer = seed('newer', { gitBranch: 'feat/x', createdAt: 2_000 });
      seed('elsewhere', { gitBranch: 'feat/y' });
      seed('other server', { gitBranch: 'feat/x' }, 'ws_other');

      expect(svc.jobIdsOnGitBranch(SERVER, 'feat/x')).toEqual([newer, older]);
      expect(svc.jobIdsOnGitBranch(SERVER, 'feat/x')).toEqual(svc.listByGitBranch(SERVER, 'feat/x').map((j) => j.id));
      expect(svc.jobIdsOnGitBranch(SERVER, 'feat/none')).toEqual([]);
    });
  });

  describe('indexes', () => {
    it('finds the jobs of a channel by index, not a table scan', () => {
      expect(plan(`SELECT id FROM jobs WHERE channel_id = 'c' ORDER BY sort_order, created_at DESC LIMIT 1`)).toContain('idx_jobs_channel_id');
    });

    it('finds the jobs on a branch by index', () => {
      expect(plan(`SELECT id FROM jobs WHERE server_id = 's' AND git_branch = 'b' ORDER BY created_at DESC`)).toContain('idx_jobs_git_branch');
    });
  });
});
