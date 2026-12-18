import { describe, it, expect } from 'vitest';
import { resolveProjectTabs } from './projectTabs';
import type { Project } from '@runhq/server-protocol';

const proj = (over: Partial<Project>): Project => ({
  id: 'p1', serverId: 's', name: 'P', sortOrder: 0, createdAt: 0, updatedAt: 0, ...over,
} as Project);

describe('resolveProjectTabs', () => {
  it('returns project.tabs with folder moved last (default ordering)', () => {
    const tabs = [{ id: 'folder', type: 'folder' }, { id: 'b', type: 'browser', url: 'x' }] as any;
    expect(resolveProjectTabs(proj({ tabs }))).toEqual([
      { id: 'b', type: 'browser', url: 'x' },
      { id: 'folder', type: 'folder' },
    ]);
  });
  it('falls back to folder only when tabs empty/null', () => {
    expect(resolveProjectTabs(proj({ tabs: null })).map(t => t.type)).toEqual(['folder']);
    expect(resolveProjectTabs(proj({ tabs: [] })).map(t => t.type)).toEqual(['folder']);
  });
  it('strips the removed legacy activity tab from persisted tabs', () => {
    const tabs = [
      { id: 'folder', type: 'folder' },
      { id: 'activity', type: 'activity' },
      { id: 'b', type: 'browser', url: 'x' },
    ] as any;
    expect(resolveProjectTabs(proj({ tabs })).map(t => t.type)).toEqual(['browser', 'folder']);
  });
  it('falls back to folder when a project somehow has ONLY an activity tab', () => {
    expect(resolveProjectTabs(proj({ tabs: [{ id: 'activity', type: 'activity' }] as any })).map(t => t.type)).toEqual(['folder']);
  });
});
