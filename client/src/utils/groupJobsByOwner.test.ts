import { describe, it, expect } from 'vitest';
import type { Job } from '@runhq/server-protocol';
import { countJobOwnerGroups, groupJobsByOwner } from './groupJobsByOwner';

// Minimal Job factory — only fields the grouper reads matter.
function job(id: string, ownerUserId: string | null): Job {
  return {
    id,
    serverId: 'ws',
    projectId: 'p',
    agentId: null,
    status: 'idle',
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
    ownerUserId,
  } as Job;
}

const names: Record<string, string> = { u_me: 'ada', u_bob: 'bob', u_amy: 'amy' };
const resolveName = (id: string) => names[id] ?? null;

describe('groupJobsByOwner', () => {
  it('puts the current user group first, others alphabetical, System last', () => {
    const groups = groupJobsByOwner(
      [job('1', 'u_bob'), job('2', 'u_me'), job('3', null), job('4', 'u_amy')],
      { currentUserId: 'u_me', resolveName },
    );
    expect(groups.map((g) => g.label)).toEqual(['ada', 'amy', 'bob', 'System']);
  });

  it('null owner falls into the System bucket', () => {
    const groups = groupJobsByOwner([job('1', null)], { currentUserId: 'u_me', resolveName });
    expect(groups).toHaveLength(1);
    expect(groups[0].label).toBe('System');
    expect(groups[0].userId).toBeNull();
  });

  it('unknown (unresolvable) owner id falls into System', () => {
    const groups = groupJobsByOwner([job('1', 'u_ghost')], { currentUserId: 'u_me', resolveName });
    expect(groups).toHaveLength(1);
    expect(groups[0].key).toBe('system');
  });

  it('a single owner yields a single group (caller suppresses headers)', () => {
    const groups = groupJobsByOwner([job('1', 'u_me'), job('2', 'u_me')], { currentUserId: 'u_me', resolveName });
    expect(groups).toHaveLength(1);
    expect(groups[0].jobs.map((j) => j.id)).toEqual(['1', '2']);
  });

  it('preserves input order within a group', () => {
    const groups = groupJobsByOwner(
      [job('a', 'u_bob'), job('b', 'u_bob'), job('c', 'u_bob')],
      { currentUserId: null, resolveName },
    );
    expect(groups[0].jobs.map((j) => j.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('countJobOwnerGroups', () => {
  it('counts the buckets groupJobsByOwner would build', () => {
    const jobs = [job('1', 'u_me'), job('2', 'u_bob'), job('3', 'u_bob'), job('4', null)];
    expect(countJobOwnerGroups(jobs, resolveName)).toBe(3);
    expect(countJobOwnerGroups(jobs, resolveName)).toBe(
      groupJobsByOwner(jobs, { currentUserId: 'u_me', resolveName }).length,
    );
  });

  it('folds unowned and unresolvable owners into the one System bucket', () => {
    expect(countJobOwnerGroups([job('1', null), job('2', 'u_ghost')], resolveName)).toBe(1);
  });

  it('counts nothing for an empty list', () => {
    expect(countJobOwnerGroups([], resolveName)).toBe(0);
  });
});
