import { describe, it, expect } from 'vitest';
import { resolveProjectTabs } from './projectTabs';
import type { Project } from '@runhq/server-protocol';

const base = { id: 'p1', serverId: 's1', name: 'P' } as unknown as Project;

describe('resolveProjectTabs', () => {
  it('falls back to a single folder tab when there are no tabs', () => {
    expect(resolveProjectTabs({ ...base, tabs: null } as Project)).toEqual([{ id: 'folder', type: 'folder' }]);
  });

  it('drops the legacy activity tab', () => {
    const out = resolveProjectTabs({ ...base, tabs: [
      { id: 'activity', type: 'activity' },
      { id: 'b1', type: 'browser', url: '5180' },
    ] } as Project);
    expect(out.find((t) => t.type === 'activity')).toBeUndefined();
    expect(out).toEqual([{ id: 'b1', type: 'browser', url: '5180' }]);
  });

  it('moves folder tabs to the end, preserving other order', () => {
    const out = resolveProjectTabs({ ...base, tabs: [
      { id: 'folder', type: 'folder' },
      { id: 'b1', type: 'browser', url: '5180' },
      { id: 't1', type: 'terminal', command: 'npm run dev' },
    ] } as Project);
    expect(out.map((t) => t.id)).toEqual(['b1', 't1', 'folder']);
  });
});
