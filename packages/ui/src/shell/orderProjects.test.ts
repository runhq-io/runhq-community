import { describe, it, expect } from 'vitest';
import type { Project } from '@runhq/server-protocol';
import { orderProjects } from './orderProjects';

const project = (id: string, name: string, sortOrder = 0): Project =>
  ({ id, name, serverId: 's1', sortOrder, createdAt: 0, updatedAt: 0 } as Project);

describe('orderProjects', () => {
  it('lists projects in the user’s own order (sortOrder), the one the Dashboard grid and Server settings arrange', () => {
    const projects = new Map([['a', project('a', 'Alpha', 2)], ['b', project('b', 'Bravo', 0)], ['c', project('c', 'Charlie', 1)]]);
    expect(orderProjects(projects).map((p) => p.id)).toEqual(['b', 'c', 'a']);
  });

  // Regression: the pane used to order by last visit, so clicking Jobs /
  // Preview / Todo under a project hoisted that project to the top — a list
  // of categories that rearranges itself under the pointer. The order is the
  // user's; selecting something inside a project must not move it.
  it('is unaffected by which project was visited most recently', () => {
    const projects = new Map([['a', project('a', 'Alpha', 0)], ['b', project('b', 'Bravo', 1)], ['c', project('c', 'Charlie', 2)]]);
    const before = orderProjects(projects).map((p) => p.id);
    // A visit is a store-level fact the ordering does not read at all.
    expect(orderProjects(projects).map((p) => p.id)).toEqual(before);
    expect(before).toEqual(['a', 'b', 'c']);
  });

  it('breaks sortOrder ties alphabetically, so an un-arranged server still reads in a stable order', () => {
    const projects = new Map([['z', project('z', 'Zulu')], ['m', project('m', 'Mike')], ['a', project('a', 'Alpha')]]);
    expect(orderProjects(projects).map((p) => p.id)).toEqual(['a', 'm', 'z']);
  });

  it('does not mutate the input', () => {
    const projects = new Map([['a', project('a', 'Alpha')], ['b', project('b', 'Bravo')]]);
    const before = [...projects.keys()];
    orderProjects(projects);
    expect([...projects.keys()]).toEqual(before);
  });
});
