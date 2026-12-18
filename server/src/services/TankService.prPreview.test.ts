import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ProjectService } from './TankService.js';

describe('ProjectService PR-preview start commands round-trip', () => {
  let svc: ProjectService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new ProjectService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('persists and reads back the prPreviewStartCommands list', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    svc.update(p.id, {
      prPreviewStartCommands: [
        { id: 'c1', name: 'web', command: 'cd client && npm run dev -- --port $PORT' },
        { id: 'c2', command: 'cd server && npm start' },
      ],
    });
    const out = svc.get(p.id)!;
    expect(out.prPreviewStartCommands).toEqual([
      { id: 'c1', name: 'web', command: 'cd client && npm run dev -- --port $PORT' },
      { id: 'c2', command: 'cd server && npm start' },
    ]);
    // Legacy single column mirrors the first entry for older server paths.
    expect(out.prPreviewStartCommand).toBe('cd client && npm run dev -- --port $PORT');
  });

  it('defaults prPreviewStartCommands to null when never set', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    expect(svc.get(p.id)!.prPreviewStartCommands).toBeNull();
  });

  it('drops blank-command entries and collapses an all-blank list to null', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    svc.update(p.id, {
      prPreviewStartCommands: [
        { id: 'c1', command: '  pnpm dev  ' },
        { id: 'c2', command: '   ' },
        { id: 'c3', command: '' },
      ],
    });
    const out = svc.get(p.id)!;
    expect(out.prPreviewStartCommands).toEqual([{ id: 'c1', command: 'pnpm dev' }]);
    expect(out.prPreviewStartCommand).toBe('pnpm dev');

    svc.update(p.id, { prPreviewStartCommands: [{ id: 'c1', command: '   ' }] });
    const cleared = svc.get(p.id)!;
    expect(cleared.prPreviewStartCommands).toBeNull();
    expect(cleared.prPreviewStartCommand).toBeNull();
  });

  it('still honors a legacy single prPreviewStartCommand write when no list is provided', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    svc.update(p.id, { prPreviewStartCommand: 'pnpm dev -- --port $PORT' });
    const out = svc.get(p.id)!;
    expect(out.prPreviewStartCommand).toBe('pnpm dev -- --port $PORT');
    expect(out.prPreviewStartCommands).toBeNull();
  });

});
