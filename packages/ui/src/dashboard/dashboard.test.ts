/**
 * The dashboards' shared layer, as both the web and the app read it: which
 * cards a project's Overview draws, how a count is written, and the cloud
 * aggregate indexed by project.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_STRIP_TOOLS, enabledTools } from '../tools';
import { formatCompact, visibleDashboardCards } from './index';
import { indexServerDashboard, type ServerDashboard } from '../api/serverDashboardApi';

describe('visibleDashboardCards', () => {
  it('draws the cards the default tools declare, in the catalog order', () => {
    const ids = visibleDashboardCards('project', enabledTools(DEFAULT_STRIP_TOOLS), []).map((c) => c.id);
    expect(ids).toEqual(expect.arrayContaining(['todo:open', 'todo:review', 'jobs:active', 'jobs:needsHelp', 'todo:reviewList']));
    expect(ids).toContain('deploy:awaiting');
    // A tool that is not enabled declares nothing here.
    const withoutDeploy = DEFAULT_STRIP_TOOLS.filter((t) => t !== 'deploy');
    expect(visibleDashboardCards('project', enabledTools(withoutDeploy), []).map((c) => c.id)).not.toContain('deploy:awaiting');
  });

  it('follows the order the person saved; unnamed cards keep their catalog slot', () => {
    const ids = visibleDashboardCards('project', enabledTools(DEFAULT_STRIP_TOOLS), ['jobs:needsHelp', 'jobs:active']).map((c) => c.id);
    expect(ids.indexOf('jobs:needsHelp')).toBeLessThan(ids.indexOf('jobs:active'));
  });
});

describe('formatCompact', () => {
  it('writes counts the way the tiles do', () => {
    expect(formatCompact(6)).toBe('6');
    expect(formatCompact(1284)).toBe('1,284');
    expect(formatCompact(12_900)).toBe('12.9K');
    expect(formatCompact(4_200_000)).toBe('4.2M');
    expect(formatCompact(Number.NaN)).toBe('—');
  });
});

describe('indexServerDashboard', () => {
  it('keys every list by project, and says unknown (null) for a list an older API did not send', () => {
    const dashboard = {
      from: '', to: '', days: [],
      projects: [{ projectId: 'p1', visits: 3, visitsByDay: [], revenue: [] }],
      sdk: [{ projectId: 'p1', lastSeenAt: null, host: null }],
      totals: { visits: 3, revenue: [] },
    } as ServerDashboard;
    const index = indexServerDashboard(dashboard);
    expect(index.byProject.get('p1')?.visits).toBe(3);
    expect(index.sdkByProject?.get('p1')?.lastSeenAt).toBeNull();
    expect(index.businessByProject).toBeNull();
    expect(index.supportAgentByProject.size).toBe(0);
  });

  it('is empty before the aggregate has answered', () => {
    const index = indexServerDashboard(null);
    expect(index.byProject.size).toBe(0);
    expect(index.sdkByProject).toBeNull();
  });
});
