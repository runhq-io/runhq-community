import { describe, expect, it } from 'vitest';
import { CALL_SOURCES, callSourceEnv, coderUsageAttributionEnv, jobAttributionHeaders, mergeCustomHeaders } from './coderUsageAttribution.js';

const job = { id: 'job_1', todoId: '9b2f3c1e-0000-4000-8000-000000000001', projectId: 'proj_1', name: 'Fix 로그인 bug', startedByUserId: 'user_a', ownerUserId: 'user_b' };

describe('jobAttributionHeaders', () => {
  it('says it is a job\'s, and names the ticket, job, project and the person who started it; the label URL-encoded', () => {
    expect(jobAttributionHeaders(job)).toEqual([
      ['X-Call-Source', 'job'],
      ['X-Task-Id', job.todoId],
      ['X-Task-Label', encodeURIComponent('Fix 로그인 bug')],
      ['X-Job-Id', 'job_1'],
      ['X-Project-Id', 'proj_1'],
      ['X-User-Id', 'user_a'],
    ]);
  });

  it('a job with no ticket is its own task; with no starter it is its owner\'s; ids that are not ids are left out', () => {
    expect(jobAttributionHeaders({ id: 'job_2', todoId: null, projectId: 'bad id', name: '  ', startedByUserId: null, ownerUserId: 'user_b' })).toEqual([
      ['X-Call-Source', 'job'],
      ['X-Task-Id', 'job_2'],
      ['X-Job-Id', 'job_2'],
      ['X-User-Id', 'user_b'],
    ]);
  });
});

describe('coderUsageAttributionEnv', () => {
  it('keeps the workspace\'s own custom headers and replaces any attribution header of the same name', () => {
    const env = coderUsageAttributionEnv(job, 'X-Team: blue\nx-job-id: stale\nX-Call-Source: terminal\n');
    expect(env.ANTHROPIC_CUSTOM_HEADERS.split('\n')).toEqual([
      'X-Team: blue',
      'X-Call-Source: job',
      `X-Task-Id: ${job.todoId}`,
      `X-Task-Label: ${encodeURIComponent('Fix 로그인 bug')}`,
      'X-Job-Id: job_1',
      'X-Project-Id: proj_1',
      'X-User-Id: user_a',
    ]);
  });

  it('drops an inherited attribution header the job does not set, so no other work rides along', () => {
    const env = coderUsageAttributionEnv({ id: 'job_2' }, 'X-Project-Id: proj_other\nX-Task-Label: other');
    expect(env.ANTHROPIC_CUSTOM_HEADERS.split('\n')).toEqual(['X-Call-Source: job', 'X-Task-Id: job_2', 'X-Job-Id: job_2']);
  });
});

describe('callSourceEnv', () => {
  it('sets X-Call-Source over the headers the process would otherwise send, keeping a job\'s own', () => {
    expect(callSourceEnv('side_question', 'X-Call-Source: job\nX-Job-Id: job_1').ANTHROPIC_CUSTOM_HEADERS).toBe('X-Job-Id: job_1\nX-Call-Source: side_question');
  });

  it('is the one header when nothing is inherited', () => {
    expect(callSourceEnv('pr_audit', undefined)).toEqual({ ANTHROPIC_CUSTOM_HEADERS: 'X-Call-Source: pr_audit' });
    expect(callSourceEnv('assistant', '  \n')).toEqual({ ANTHROPIC_CUSTOM_HEADERS: 'X-Call-Source: assistant' });
  });

  it('every source is an id the BE keeps (its rule: usageAttribution.ts)', () => {
    for (const source of CALL_SOURCES) expect(source).toMatch(/^[a-zA-Z0-9_-]{1,128}$/);
    expect(new Set(CALL_SOURCES).size).toBe(CALL_SOURCES.length);
  });
});

describe('mergeCustomHeaders', () => {
  it('replaces case-insensitively only the names given, trims lines and drops blanks', () => {
    expect(mergeCustomHeaders(' X-A: 1 \n\nx-b: 2\nX-C: 3', [['X-B', 'new']], ['X-B', 'X-C'])).toBe('X-A: 1\nX-B: new');
    expect(mergeCustomHeaders('X-A: 1\nX-B: 2', [['x-a', 'new']])).toBe('X-B: 2\nx-a: new');
  });
});
