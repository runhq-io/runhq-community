import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import type { Job } from '@runhq/server-protocol';
import { REDACTED_JOB_NAME, JobPrivacy } from './JobPrivacy.js';

function db() {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE job_privacy (job_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL, team_visible_at INTEGER, channel_id TEXT, launch_json TEXT); CREATE TABLE private_job_branches (branch TEXT NOT NULL, job_id TEXT NOT NULL, recorded_at INTEGER NOT NULL, PRIMARY KEY (branch, job_id))');
  return sqlite;
}

const job = { id: 'job1', serverId: 's', projectId: 'p', agentId: 'agent_x', channelId: 'ch1', name: 'Export users', status: 'working', untrusted: false, coderLaunchMode: 'terminal', objective: 'secret objective', statusSummary: 'on the admin page', gitBranch: 'b', previewUrl: 'https://x', sortOrder: 0, createdAt: 1, updatedAt: 2 } as unknown as Job;

describe('JobPrivacy', () => {
  let sqlite: Database.Database;
  let p: JobPrivacy;
  beforeEach(() => {
    sqlite = db();
    p = new JobPrivacy(sqlite);
    p.attach({ channelOf: (id) => (id === 'job1' ? 'ch1' : null), jobOfTerminal: (sid) => (sid === 'term1' ? 'job1' : null), jobOfChannel: (ch) => (ch === 'ch1' ? 'job1' : null) });
  });

  it('knows a private job by its id, channel and terminal sessions, and survives a restart', () => {
    expect(p.holderOf('ch1')).toBeNull();
    p.makePrivate('job1', 'u1', 'browser');
    expect([p.holderOf('job1'), p.holderOf('ch1'), p.holderOf('term1'), p.holderOf('other')]).toEqual(['u1', 'u1', 'u1', null]);
    const again = new JobPrivacy(sqlite);
    again.attach({ channelOf: () => 'ch1', jobOfTerminal: () => null, jobOfChannel: () => null });
    expect(again.holderOf('ch1')).toBe('u1');
  });

  it('redacts with a whitelist for a caller who is no member (RunHQ itself, an unauthenticated door): content goes, place and status stay', () => {
    p.makePrivate('job1', 'u1', 'browser');
    const r = p.redact(job) as unknown as Record<string, unknown>;
    expect(r).toMatchObject({ id: 'job1', status: 'working', browserOf: 'u1' });
    for (const k of ['objective', 'statusSummary', 'gitBranch', 'previewUrl']) expect(r[k]).toBeUndefined();
    // Its name is derived from what it was asked to do, and its agent / channel ids reach its content: none of it.
    expect(r.name).toBe(REDACTED_JOB_NAME);
    expect(JSON.stringify(r)).not.toContain('Export users');
    expect(r.channelId ?? null).toBeNull();
    expect(r.agentId ?? null).toBeNull();
    expect(p.forViewer(job, null)).toMatchObject({ name: REDACTED_JOB_NAME });
    expect(p.forViewer(job, 'u1')).toMatchObject({ objective: 'secret objective', browserOf: 'u1' });
  });

  it('is the team\'s to read from its start: every member reads it whole, only its member acts on it', () => {
    p.makePrivate('job1', 'u1', 'browser');
    expect([p.canSee('u2', 'job1'), p.canSee(null, 'job1'), p.canAct('u2', 'job1'), p.canAct(null, 'job1'), p.canAct('u1', 'job1')]).toEqual([true, false, false, false, true]);
    expect([p.accessOf('ch1', 'u2'), p.accessOf('term1', 'u2'), p.accessOf('ch1', 'u1'), p.accessOf('ch1', null), p.accessOf('ch9', 'u2')]).toEqual(['read', 'read', 'all', 'none', 'all']);
    expect(p.forViewer(job, 'u2')).toMatchObject({ objective: 'secret objective', name: 'Export users', browserOf: 'u1' });
    const out = { type: 'terminal:output', agentId: 'ch1', instanceId: 'term1', data: 'build ok' };
    expect(p.filterMessage(out, 'u2')).toBe(out);
    expect(p.filterMessage(out, 'u1')).toBe(out);
    // No member: refused, as before.
    expect(p.filterMessage(out, null)).toBeNull();
    const updated = p.filterMessage({ type: 'job:updated', job }, 'u2') as unknown as { job: Record<string, unknown> };
    expect(updated.job).toMatchObject({ objective: 'secret objective', browserOf: 'u1' });
    // Kept across a restart.
    expect(new JobPrivacy(sqlite).canSee('u2', 'job1')).toBe(true);
  });

  it('may be stopped by any member (the safe direction), never by no one', () => {
    p.makePrivate('job1', 'u1', 'browser');
    expect([p.canStop('u2', 'job1'), p.canStop('u1', 'job1'), p.canStop(null, 'job1'), p.canStop(null, 'job2')]).toEqual([true, true, false, true]);
  });

  it('reports every refused attempt to act, once per actor and kind for a while, and never a mere check', () => {
    let now = 1_000;
    const q = new JobPrivacy(sqlite, { now: () => now });
    const refused: unknown[] = [];
    q.onRefused((r) => refused.push(r));
    q.makePrivate('job1', 'u1', 'browser');
    expect(q.canAct('u2', 'job1')).toBe(false);
    expect(refused).toEqual([]);
    expect(q.canAct('u2', 'job1', 'message')).toBe(false);
    expect(q.canAct('u2', 'job1', 'message')).toBe(false);
    expect(q.canAct(null, 'job1', 'message')).toBe(false);
    expect(q.canAct('u2', 'job1', 'delete')).toBe(false);
    expect(q.canAct('u1', 'job1', 'message')).toBe(true);
    expect(q.canAct('u2', 'job2', 'message')).toBe(true);
    expect(refused).toEqual([
      { jobId: 'job1', memberId: 'u1', actorId: 'u2', attempt: 'message' },
      { jobId: 'job1', memberId: 'u1', actorId: null, attempt: 'message' },
      { jobId: 'job1', memberId: 'u1', actorId: 'u2', attempt: 'delete' },
    ]);
    now += 11 * 60_000;
    q.canAct('u2', 'job1', 'message');
    expect(refused).toHaveLength(4);
  });

  it('filters every message that names the job, for a caller who is no member', () => {
    p.makePrivate('job1', 'u1', 'browser');
    const out = { type: 'terminal:output', agentId: 'ch1', instanceId: 'term1', data: 'password: hunter2' };
    expect(p.filterMessage(out, null)).toBeNull();
    expect(p.filterMessage(out, 'u1')).toBe(out);
    expect(p.filterMessage({ type: 'terminal:output', agentId: 'x', instanceId: 'term1' }, null)).toBeNull();
    expect(p.filterMessage({ type: 'workflow:event', event: { jobId: 'job1' } }, null)).toBeNull();
    expect(p.filterMessage({ type: 'chat:message', channelId: 'ch1' }, null)).toBeNull();
    const updated = p.filterMessage({ type: 'job:updated', job }, null) as unknown as { job: Record<string, unknown> };
    expect(updated.job.objective).toBeUndefined();
    expect(p.filterMessage({ type: 'job:deleted', jobId: 'job1' }, null)).toEqual({ type: 'job:deleted', jobId: 'job1' });
    const other = { type: 'agent:message', agentId: 'ch9' };
    expect(p.filterMessage(other, null)).toBe(other);
  });

  it('a job made before browser jobs became the team\'s is its member\'s to read until migration 24 opens it', () => {
    sqlite.prepare('INSERT INTO job_privacy (job_id, user_id, reason, created_at, team_visible_at) VALUES (?, ?, ?, ?, NULL)').run('job1', 'u1', 'browser', 1);
    expect(new JobPrivacy(sqlite).canSee('u2', 'job1')).toBe(false);
  });

  it('never changes hands', () => {
    p.makePrivate('job1', 'u1', 'browser');
    p.makePrivate('job1', 'u1', 'browser');
    expect(() => p.makePrivate('job1', 'u2', 'browser')).toThrow();
    expect(p.canAct('u2', 'job1')).toBe(false);
    expect(p.canAct('u2', 'job2')).toBe(true);
  });
});
