import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ProjectService } from './TankService.js';

describe('ProjectService slot-mode fields', () => {
  let svc: ProjectService;

  beforeEach(() => {
    initDb({ path: ':memory:' });
    svc = new ProjectService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('defaults to split mode with no services and no pinned port', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    const out = svc.get(p.id)!;
    expect(out.previewMode ?? 'split').toBe('split');
    expect(out.previewServices ?? null).toBeNull();
    expect(out.previewBasePort ?? null).toBeNull();
    expect(out.previewMainDisabled ?? false).toBe(false);
  });

  it('round-trips slot mode, base port, services and mainDisabled', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    svc.update(p.id, {
      previewMode: 'slot',
      previewBasePort: 3000,
      previewServices: [{ id: 'svc_1', name: 'Postgres', command: 'pg_ctlcluster 15 main start' }],
      previewMainDisabled: true,
    });
    const out = svc.get(p.id)!;
    expect(out.previewMode).toBe('slot');
    expect(out.previewBasePort).toBe(3000);
    expect(out.previewServices).toEqual([
      { id: 'svc_1', name: 'Postgres', command: 'pg_ctlcluster 15 main start' },
    ]);
    expect(out.previewMainDisabled).toBe(true);
  });

  it('drops blank-command service entries and stores null for an empty list', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    svc.update(p.id, { previewServices: [{ id: 'a', command: '   ' }] });
    expect(svc.get(p.id)!.previewServices ?? null).toBeNull();
  });

  it('trims service commands and omits an absent name', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    svc.update(p.id, { previewServices: [{ id: 'a', command: '  pg_ctlcluster 15 main start  ' }] });
    expect(svc.get(p.id)!.previewServices).toEqual([
      { id: 'a', command: 'pg_ctlcluster 15 main start' },
    ]);
  });

  it('rejects a base port outside the unprivileged range', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    // Loud rather than clamped: the pinned port is the preview's public
    // identity, so a bad value must be corrected by the user, not guessed at.
    expect(() => svc.update(p.id, { previewBasePort: 80 })).toThrow(/base port/i);
    expect(() => svc.update(p.id, { previewBasePort: 70000 })).toThrow(/base port/i);
    expect(() => svc.update(p.id, { previewBasePort: 3000.5 })).toThrow(/base port/i);
  });

  it('allows clearing the base port back to null', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/x' });
    svc.update(p.id, { previewBasePort: 3000 });
    svc.update(p.id, { previewBasePort: null });
    expect(svc.get(p.id)!.previewBasePort).toBeNull();
  });
});
