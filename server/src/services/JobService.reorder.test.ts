/**
 * `reorder` persists the Jobs list's drag-and-drop order. What it must and
 * must not touch, against a real in-memory SQLite.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { eq } from 'drizzle-orm';
import { initDb, closeDb, getDb } from '../db/index.js';
import { jobs } from '../db/schema.js';
import { JobService } from './JobService.js';

const SERVER = 'ws_test_reorder';

describe('JobService.reorder', () => {
  let svc: JobService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new JobService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  function seed(n: number): string[] {
    const ids = Array.from({ length: n }, (_, i) => svc.create({ agentId: 'ae', projectId: 'p', name: `job ${i}` }, SERVER).id);
    // Fresh rows all carry sortOrder 0; give them a definite order first.
    svc.reorder(ids);
    return ids;
  }

  const rowOf = (id: string) => getDb().select().from(jobs).where(eq(jobs.id, id)).get()!;

  it('renumbers sortOrder by position', () => {
    const [a, b, c, d] = seed(4);
    svc.reorder([c, a, b, d]);
    expect([a, b, c, d].map((id) => rowOf(id).sortOrder)).toEqual([1, 2, 0, 3]);
  });

  it('touches only the rows whose position moved — the rest keep their updatedAt', () => {
    const [a, b, c, d, e] = seed(5);
    const before = Object.fromEntries([a, b, c, d, e].map((id) => [id, rowOf(id).updatedAt]));
    // Ensure a later write is distinguishable from the seed stamp.
    getDb().update(jobs).set({ updatedAt: 1_000 }).run();

    svc.reorder([a, d, b, c, e]); // d moves up; b and c shift; a and e stay

    expect(rowOf(a).updatedAt).toBe(1_000);
    expect(rowOf(e).updatedAt).toBe(1_000);
    for (const moved of [b, c, d]) expect(rowOf(moved).updatedAt).toBeGreaterThan(1_000);
    expect([a, b, c, d, e].map((id) => rowOf(id).sortOrder)).toEqual([0, 2, 3, 1, 4]);
    expect(Object.keys(before)).toHaveLength(5);
  });

  it('is a no-op when the order already holds', () => {
    const ids = seed(3);
    getDb().update(jobs).set({ updatedAt: 1_000 }).run();
    svc.reorder(ids);
    for (const id of ids) expect(rowOf(id).updatedAt).toBe(1_000);
  });

  it('skips ids it does not hold without disturbing the rest', () => {
    const [a, b] = seed(2);
    svc.reorder([b, 'job_ghost', a]);
    expect(rowOf(b).sortOrder).toBe(0);
    expect(rowOf(a).sortOrder).toBe(2);
  });
});
