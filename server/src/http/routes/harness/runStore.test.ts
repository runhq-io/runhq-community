import { describe, it, expect, afterEach } from 'vitest';
import { initDb, getDb, closeDb } from '../../../db/index.js';
import { persistHarnessRun, listHarnessRuns, getHarnessRun } from './runStore.js';
import type { HarnessRunResult } from './runCase.js';

const baseResult = {
  caseId: 'blog',
  jobId: 'j1',
  channelId: 'c1',
  finalGraph: { nodes: [{ type: 'trigger' }, { type: 'chat' }, { type: 'chat' }], edges: [] },
  topology: '(top)',
  transcript: [{ role: 'user', text: 'hi' }],
  answeredQuestions: ['q1'],
  structuralOk: true,
  verdict: 'pass',
  reasoning: 'looks good',
} as unknown as HarnessRunResult;

describe('harness run store', () => {
  afterEach(() => closeDb());

  it('persists, derives node types, lists newest-first capped at 50, fetches one', () => {
    initDb({ path: ':memory:' });
    const db = getDb();
    const t0 = Date.now();

    for (let i = 0; i < 52; i++) {
      persistHarnessRun(
        db,
        'srv1',
        { ...baseResult, reasoning: `r${i}` },
        t0 + i,
        t0 + i + 1,
        ['trigger', 'chat'],
      );
    }
    // A different server / case must not bleed in.
    persistHarnessRun(db, 'srv2', { ...baseResult, reasoning: 'other' }, t0, t0 + 1, []);

    const list = listHarnessRuns(db, 'srv1', 'blog');
    expect(list).toHaveLength(50);
    expect(list[0].reasoning).toBe('r51'); // newest first
    expect(list[0].actualNodeTypes.sort()).toEqual(['chat', 'trigger']); // distinct, derived
    expect(list[0].expectedNodeTypes.sort()).toEqual(['chat', 'trigger']);
    expect(list[0].questionsAsked).toBe(1);
    expect(list[0].structuralOk).toBe(true);

    const full = getHarnessRun(db, list[0].id);
    expect(full).toBeTruthy();
    expect((full!.finalGraph as { nodes: unknown[] }).nodes).toHaveLength(3);
    expect(full!.transcript).toEqual([{ role: 'user', text: 'hi' }]);

    expect(getHarnessRun(db, 'nope')).toBeNull();
  });
});
