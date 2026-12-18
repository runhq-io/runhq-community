import { describe, it, expect } from 'vitest';
import type { Project } from '@runhq/server-protocol';
import { findPreviousProjectId } from './previousProject';

function makeProject(id: string, name: string): Project {
  return {
    id,
    serverId: 's1',
    name,
    sortOrder: 0,
    createdAt: 0,
    updatedAt: 0,
  } as Project;
}

const projects = new Map([
  ['a', makeProject('a', 'Alpha')],
  ['b', makeProject('b', 'Bravo')],
  ['c', makeProject('c', 'Charlie')],
]);

describe('findPreviousProjectId', () => {
  it('returns the most recently visited project other than the selected one', () => {
    // Visited a (now current), before that b, before that c.
    expect(findPreviousProjectId(projects, 'a', { a: 3000, b: 2000, c: 1000 })).toBe('b');
  });

  it('excludes the selected project even when it holds the newest visit', () => {
    expect(findPreviousProjectId(projects, 'b', { a: 1000, b: 3000 })).toBe('a');
  });

  it('returns null when no other project has ever been visited', () => {
    expect(findPreviousProjectId(projects, 'a', { a: 3000 })).toBeNull();
    expect(findPreviousProjectId(projects, 'a', {})).toBeNull();
  });

  it('ignores visits for projects that no longer exist', () => {
    // 'z' was deleted but its visit record lingers in storage.
    expect(findPreviousProjectId(projects, 'a', { a: 3000, z: 2500, c: 1000 })).toBe('c');
  });

  it('falls back to the most recently visited project when nothing is selected', () => {
    // e.g. on the server-home landing — "previous" is the project just left.
    expect(findPreviousProjectId(projects, null, { b: 2000, c: 1000 })).toBe('b');
  });

  it('returns null when there are no projects', () => {
    expect(findPreviousProjectId(new Map(), 'a', { a: 1000, b: 500 })).toBeNull();
  });
});
