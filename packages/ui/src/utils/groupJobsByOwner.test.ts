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

describe('jobs a widget user started', () => {
  const fromWidget = (id: string, starterId: string, name: string, ownerUserId: string | null = null): Job =>
    ({ ...job(id, ownerUserId), startedByWidgetUser: { id: starterId, name } }) as Job;

  it('groups an unowned widget job under the widget user who started it, not System', () => {
    const groups = groupJobsByOwner(
      [fromWidget('1', 'app:42', 'Jane Visitor'), job('2', null)],
      { currentUserId: 'u_me', resolveName },
    );
    expect(groups.map((g) => [g.label, g.kind])).toEqual([['Jane Visitor', 'widget'], ['System', 'system']]);
    expect(groups[0].userId).toBeNull();
    expect(groups[0].jobs.map((j) => j.id)).toEqual(['1']);
  });

  it('keeps two widget users who share a name apart (grouped by identity, not name)', () => {
    const groups = groupJobsByOwner(
      [fromWidget('1', 'app:1', 'Alex'), fromWidget('2', 'app:2', 'Alex'), fromWidget('3', 'app:1', 'Alex')],
      { currentUserId: 'u_me', resolveName },
    );
    expect(groups.map((g) => g.jobs.map((j) => j.id))).toEqual([['1', '3'], ['2']]);
  });

  it('a member owner wins: a widget job reassigned to a member sits in their group', () => {
    const groups = groupJobsByOwner([fromWidget('1', 'app:42', 'Jane Visitor', 'u_bob')], { currentUserId: 'u_me', resolveName });
    expect(groups.map((g) => [g.label, g.kind])).toEqual([['bob', 'member']]);
  });

  it('sorts widget users among people, System still last', () => {
    const groups = groupJobsByOwner(
      [job('1', null), fromWidget('2', 'app:9', 'carol'), job('3', 'u_bob'), job('4', 'u_me')],
      { currentUserId: 'u_me', resolveName },
    );
    expect(groups.map((g) => g.label)).toEqual(['ada', 'bob', 'carol', 'System']);
  });

  it('counts each widget user as their own bucket', () => {
    expect(countJobOwnerGroups([fromWidget('1', 'app:1', 'A'), fromWidget('2', 'app:2', 'B'), job('3', null)], resolveName)).toBe(3);
  });
});
