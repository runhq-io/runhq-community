import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, getDb, closeDb } from '../db/index.js';
import { recoverOrphanedRuns } from './recoverOrphanedRuns.js';
import { workflowRuns } from '../db/schema.js';
import { eq } from 'drizzle-orm';

describe('recoverOrphanedRuns', () => {
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });

  it('marks running rows failed with a server_restart reason', () => {
    const db = getDb();
    const now = Date.now();
    db.insert(workflowRuns).values({
      id: 'wrun_orphan',
      jobId: 'job_a',
      definitionSnapshot: '{}',
      status: 'running',
      triggerNodeId: 'trigger',
      startedAt: now,
    } as any).run();
    db.insert(workflowRuns).values({
      id: 'wrun_done',
      jobId: 'job_b',
      definitionSnapshot: '{}',
      status: 'completed',
      triggerNodeId: 'trigger',
      startedAt: now,
      endedAt: now,
    } as any).run();

    const n = recoverOrphanedRuns(db);
    expect(n).toBe(1);

    const orphan = db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wrun_orphan')).get() as any;
    expect(orphan.status).toBe('failed');
    expect(orphan.endedAt).toBeGreaterThan(0);
    expect(JSON.parse(orphan.error || '{}').message).toMatch(/server.?restart|restart/i);

    const done = db.select().from(workflowRuns).where(eq(workflowRuns.id, 'wrun_done')).get() as any;
    expect(done.status).toBe('completed'); // untouched
  });

  it('returns 0 and is a no-op when there are no running rows', () => {
    expect(recoverOrphanedRuns(getDb())).toBe(0);
  });
});
