import { describe, it, expect } from 'vitest';
import { filterJobs } from './jobSearchFilter';

const jobs = [
  { id: 'j1', name: 'Fix widget collapse', objective: null },
  { id: 'j2', name: 'Deploy server', objective: 'ship the release' },
  { id: 'j3', name: null, objective: 'investigate margin bug' },
] as any[];

describe('filterJobs', () => {
  it('returns all jobs unchanged for an empty/whitespace query', () => {
    const empty = new Set<string>();
    expect(filterJobs(jobs, '', empty)).toBe(jobs);
    expect(filterJobs(jobs, '   ', empty)).toBe(jobs);
  });

  it('matches by name (case-insensitive substring)', () => {
    expect(filterJobs(jobs, 'WIDGET', new Set()).map((j) => j.id)).toEqual(['j1']);
  });

  it('matches by objective', () => {
    expect(filterJobs(jobs, 'release', new Set()).map((j) => j.id)).toEqual(['j2']);
  });

  it('unions in jobs flagged by chat-content matches', () => {
    // "deploy" matches j2 by name; chatMatchIds adds j3.
    const ids = filterJobs(jobs, 'deploy', new Set(['j3'])).map((j) => j.id);
    expect(ids).toEqual(['j2', 'j3']);
  });

  it('returns [] when nothing matches', () => {
    expect(filterJobs(jobs, 'zzz', new Set())).toEqual([]);
  });
});
