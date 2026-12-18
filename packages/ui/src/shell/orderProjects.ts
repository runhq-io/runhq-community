/**
 * orderProjects — the order the channel pane (web) and the server drawer
 * (app) list a server's projects in.
 *
 * The USER'S order: `sortOrder`, the arrangement they drag into place on the
 * Dashboard grid and in Server settings → Projects. Ties (an un-arranged
 * server, where every project is 0) fall back to the name so the list is
 * still stable.
 *
 * It used to be most-recently-visited first — the retired project picker's
 * dropdown order, where "the project I was just in is at the top" was the
 * point. In a pane where every project is a persistent, collapsible category
 * the same rule is a list that rearranges itself under the pointer: selecting
 * Jobs / Preview / Todo inside a project stamps a visit and hoists that
 * project to the top. A sidebar is a place you learn; it must not move.
 *
 * Pure: the store's `projects` map (or any list) in, an array out. Visit
 * records still exist for what they are good at — `findPreviousProjectId`
 * (Ctrl+Shift+P).
 */
import type { Project } from '@runhq/server-protocol';

export function orderProjects(projects: ReadonlyMap<string, Project> | Iterable<Project>): Project[] {
  const list = projects instanceof Map ? Array.from(projects.values()) : Array.from(projects as Iterable<Project>);
  return list.sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.name.localeCompare(b.name);
  });
}
