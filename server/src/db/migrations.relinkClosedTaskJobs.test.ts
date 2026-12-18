import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { migrateRelinkClosedTaskJobs } from './index.js';

/**
 * Closing a job used to erase its task's link to it (JobService.unassignTodo on
 * close/finishClose), even though the job row — and its `todo_id` back-link —
 * survived. This repairs those rows from the back-link.
 */
function setupDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE canonical_task_execution_states (
      todo_id TEXT PRIMARY KEY,
      assigned_agent_id TEXT,
      job_id TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      agent_id TEXT,
      todo_id TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  return db;
}

const state = (db: Database.Database, todoId: string, agentId: string | null, jobId: string | null) =>
  db.prepare(`INSERT INTO canonical_task_execution_states (todo_id, assigned_agent_id, job_id) VALUES (?, ?, ?)`)
    .run(todoId, agentId, jobId);
const job = (db: Database.Database, id: string, todoId: string | null, createdAt: number, agentId = 'ae_coder') =>
  db.prepare(`INSERT INTO jobs (id, agent_id, todo_id, created_at) VALUES (?, ?, ?, ?)`).run(id, agentId, todoId, createdAt);
const read = (db: Database.Database, todoId: string) =>
  db.prepare(`SELECT assigned_agent_id AS agentId, job_id AS jobId FROM canonical_task_execution_states WHERE todo_id = ?`)
    .get(todoId);

describe('migrateRelinkClosedTaskJobs', () => {
  it('relinks a task whose job was closed to that job and its agent', () => {
    const db = setupDb();
    state(db, 't1', null, null);
    job(db, 'job_1', 't1', 100, 'ae_x');
    migrateRelinkClosedTaskJobs(db);
    expect(read(db, 't1')).toEqual({ agentId: 'ae_x', jobId: 'job_1' });
  });

  it('picks the newest of several jobs that worked the task', () => {
    const db = setupDb();
    state(db, 't1', null, null);
    job(db, 'job_old', 't1', 100);
    job(db, 'job_new', 't1', 200);
    migrateRelinkClosedTaskJobs(db);
    expect(read(db, 't1')).toEqual({ agentId: 'ae_coder', jobId: 'job_new' });
  });

  it('leaves a task with no surviving job unassigned', () => {
    const db = setupDb();
    state(db, 't1', null, null);
    job(db, 'job_other', 't2', 100);
    migrateRelinkClosedTaskJobs(db);
    expect(read(db, 't1')).toEqual({ agentId: null, jobId: null });
  });

  it('never touches a task that carries an assignment of its own', () => {
    const db = setupDb();
    state(db, 'assigned_no_job', 'ae_triager', null); // agent assigned, job not started yet
    state(db, 'linked', 'ae_coder', 'job_current');
    job(db, 'job_prior', 'assigned_no_job', 100);
    job(db, 'job_current', 'linked', 100);
    job(db, 'job_newer', 'linked', 200);
    migrateRelinkClosedTaskJobs(db);
    expect(read(db, 'assigned_no_job')).toEqual({ agentId: 'ae_triager', jobId: null });
    expect(read(db, 'linked')).toEqual({ agentId: 'ae_coder', jobId: 'job_current' });
  });

  it('is idempotent and a no-op on a database without the tables', () => {
    const db = setupDb();
    state(db, 't1', null, null);
    job(db, 'job_1', 't1', 100);
    migrateRelinkClosedTaskJobs(db);
    migrateRelinkClosedTaskJobs(db);
    expect(read(db, 't1')).toEqual({ agentId: 'ae_coder', jobId: 'job_1' });
    expect(() => migrateRelinkClosedTaskJobs(new Database(':memory:'))).not.toThrow();
  });
});
