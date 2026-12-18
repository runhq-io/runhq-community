import { describe, it, expect } from 'vitest';
import type { ShipProject } from '@/lib/shipOverview';
import { displayName, projectKey, queuedForDeployCount, readyToMergeCount, sortProjects, stableSortProjects, ticketCreatedLine, ticketStatusLabel, totalReadyToMerge } from './shipGrouping';

const project = (over: Partial<ShipProject> = {}): ShipProject => ({
  serverId: 's1',
  serverName: 'Server One',
  projectId: 'p1',
  projectName: 'Web',
  repo: { owner: 'acme', name: 'web' },
  tickets: [],
  lastDeploy: null,
  runningDeploy: null,
  ...over,
});

const ticket = (id: string, status: 'in_progress' | 'done' | 'reviewed' = 'done') => ({
  id, title: id, description: null, status, createdAt: null, createdByName: null, completedAt: null, upvotes: 0, downvotes: 0, pr: null,
});

describe('shipGrouping', () => {
  it('sorts by ready-to-merge count desc then displayName asc (in-progress does not count)', () => {
    const projects = [
      project({ projectId: 'a', projectName: 'Alpha', tickets: [ticket('1')] }),
      project({ projectId: 'b', projectName: 'Beta', tickets: [ticket('1'), ticket('2')] }),
      project({ projectId: 'c', projectName: 'Ada', tickets: [ticket('1')] }),
      // Four in-progress tickets, zero ready → sorts LAST despite most tickets.
      project({ projectId: 'd', projectName: 'Zeta', tickets: [ticket('1','in_progress'), ticket('2','in_progress'), ticket('3','in_progress'), ticket('4','in_progress')] }),
    ];
    expect(sortProjects(projects).map((p) => p.projectId)).toEqual(['b', 'c', 'a', 'd']);
  });

  describe('stableSortProjects', () => {
    it('ranks like sortProjects when nothing has been seen yet (first load)', () => {
      const projects = [
        project({ projectId: 'a', projectName: 'Alpha', tickets: [ticket('1')] }),
        project({ projectId: 'b', projectName: 'Beta', tickets: [ticket('1'), ticket('2')] }),
      ];
      expect(stableSortProjects(projects, []).map((p) => p.projectId)).toEqual(['b', 'a']);
    });

    it('keeps seen projects in their frozen positions when counts change (ticket deleted)', () => {
      const seenOrder = ['s1:b', 's1:a'];
      // Beta lost both ready tickets — count-ranking alone would now put Alpha first.
      const afterDelete = [
        project({ projectId: 'a', projectName: 'Alpha', tickets: [ticket('1')] }),
        project({ projectId: 'b', projectName: 'Beta', tickets: [] }),
      ];
      expect(stableSortProjects(afterDelete, seenOrder).map((p) => p.projectId)).toEqual(['b', 'a']);
    });

    it('appends unseen projects after seen ones, count-ranked among themselves', () => {
      const seenOrder = ['s1:b', 's1:a'];
      const projects = [
        // New arrivals: Nu(2) should outrank Mu(1), but both stay below the seen rows.
        project({ projectId: 'm', projectName: 'Mu', tickets: [ticket('1')] }),
        project({ projectId: 'n', projectName: 'Nu', tickets: [ticket('1'), ticket('2')] }),
        project({ projectId: 'a', projectName: 'Alpha', tickets: [ticket('1'), ticket('2'), ticket('3')] }),
        project({ projectId: 'b', projectName: 'Beta', tickets: [] }),
      ];
      expect(stableSortProjects(projects, seenOrder).map((p) => p.projectId)).toEqual(['b', 'a', 'n', 'm']);
    });

    it('ignores seen keys that are no longer present', () => {
      const seenOrder = ['s1:gone', 's1:a'];
      const projects = [project({ projectId: 'a', projectName: 'Alpha' })];
      expect(stableSortProjects(projects, seenOrder).map((p) => p.projectId)).toEqual(['a']);
    });

    it('does not mutate its inputs', () => {
      const projects = [
        project({ projectId: 'a', tickets: [] }),
        project({ projectId: 'b', tickets: [ticket('1')] }),
      ];
      const seenOrder = ['s1:a'];
      stableSortProjects(projects, seenOrder);
      expect(projects.map((p) => p.projectId)).toEqual(['a', 'b']);
      expect(seenOrder).toEqual(['s1:a']);
    });
  });

  it('readyToMergeCount counts only finished (non-in-progress) tickets', () => {
    expect(readyToMergeCount(project({ tickets: [ticket('1'), ticket('2','in_progress'), ticket('3','reviewed')] }))).toBe(2);
  });

  it('does not mutate its input', () => {
    const projects = [
      project({ projectId: 'a', tickets: [] }),
      project({ projectId: 'b', tickets: [ticket('1')] }),
    ];
    const before = projects.map((p) => p.projectId);
    sortProjects(projects);
    expect(projects.map((p) => p.projectId)).toEqual(before);
  });

  it('displayName falls back projectName → owner/repo → projectId', () => {
    expect(displayName(project())).toBe('Web');
    expect(displayName(project({ projectName: null }))).toBe('acme/web');
    expect(displayName(project({ projectName: null, repo: null }))).toBe('p1');
  });

  it('displayName never renders a blank label for empty/whitespace names', () => {
    expect(displayName(project({ projectName: '' }))).toBe('acme/web');
    expect(displayName(project({ projectName: '   ', repo: null }))).toBe('p1');
  });

  it('ticketStatusLabel maps the two admitted states', () => {
    expect(ticketStatusLabel('in_progress')).toBe('in progress');
    expect(ticketStatusLabel('done')).toBe('ready to merge');
    expect(ticketStatusLabel('reviewed')).toBe('ready to merge');
  });

  it('ticketCreatedLine attributes to the reporter when known', () => {
    const now = Date.parse('2026-07-19T10:00:00Z');
    const twoDaysBefore = '2026-07-17T10:00:00.000Z';
    expect(ticketCreatedLine({ createdAt: twoDaysBefore, createdByName: 'Jane' }, now)).toBe('created by Jane 2d ago');
    expect(ticketCreatedLine({ createdAt: twoDaysBefore, createdByName: null }, now)).toBe('created 2d ago');
    expect(ticketCreatedLine({ createdAt: null, createdByName: 'Jane' }, now)).toBeNull();
  });

  it('projectKey namespaces by server', () => {
    expect(projectKey(project())).not.toBe(projectKey(project({ serverId: 's2' })));
  });

  it('totalReadyToMerge sums ready tickets across projects, ignoring in-progress', () => {
    expect(totalReadyToMerge([
      project({ tickets: [ticket('1'), ticket('x', 'in_progress')] }),
      project({ tickets: [ticket('2'), ticket('3')] }),
    ])).toBe(3);
  });

  describe('queuedForDeployCount', () => {
    it('is the FINAL environment\'s queued count (cumulative along the pipeline)', () => {
      expect(queuedForDeployCount(project({
        deployQueue: {
          mergedCount: 2,
          environments: [
            { id: 'stg', name: 'staging', queued: 2 },
            { id: 'prod', name: 'production', queued: 3 },
          ],
        },
      }))).toBe(3);
    });

    it('falls back to mergedCount when no env config was mirrored', () => {
      expect(queuedForDeployCount(project({ deployQueue: { mergedCount: 4, environments: [] } }))).toBe(4);
    });

    it('is 0 when the BE payload predates the deploy queue', () => {
      expect(queuedForDeployCount(project())).toBe(0);
    });
  });
});
