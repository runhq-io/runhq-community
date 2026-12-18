import { describe, it, expect, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from './index.js';
import { harnessRuns } from './schema.js';

describe('harness_runs migration', () => {
  afterEach(() => {
    closeDb();
  });

  it('creates a queryable harness_runs table with the expected columns', () => {
    initDb({ path: ':memory:' });
    const db = getDb();

    // Table exists and is queryable through the Drizzle schema.
    expect(() => db.select().from(harnessRuns).all()).not.toThrow();

    // Round-trips an insert (proves every column the store writes exists).
    const now = Date.now();
    db.insert(harnessRuns).values({
      id: 'r1',
      serverId: 'srv1',
      caseId: 'blog',
      verdict: 'pass',
      reasoning: 'ok',
      structuralOk: 1,
      expectedNodeTypes: '["trigger","chat"]',
      actualNodeTypes: '["trigger","chat"]',
      questionsAsked: '[]',
      credentialsFilled: 0,
      jobId: 'j1',
      channelId: 'c1',
      finalGraph: '{"nodes":[]}',
      transcript: '[]',
      startedAt: now,
      finishedAt: now + 1,
    }).run();

    const rows = db.select().from(harnessRuns).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'r1',
      serverId: 'srv1',
      caseId: 'blog',
      verdict: 'pass',
      structuralOk: 1,
    });
  });
});
