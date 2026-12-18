import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ProjectService } from './TankService.js';

describe('ProjectService tabs round-trip', () => {
  let svc: ProjectService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new ProjectService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('persists and reads back tabs', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    svc.update(p.id, { tabs: [{ id: 'folder', type: 'folder' }, { id: 'activity', type: 'activity' }] });
    expect(svc.get(p.id)!.tabs).toEqual([{ id: 'folder', type: 'folder' }, { id: 'activity', type: 'activity' }]);
  });

  it('defaults tabs to null when never set', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    expect(svc.get(p.id)!.tabs).toBeNull();
  });

  it('collapses an explicit empty tabs array to null', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    svc.update(p.id, { tabs: [] });
    expect(svc.get(p.id)!.tabs).toBeNull();
  });
});
