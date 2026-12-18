/**
 * Bug #1 gate — `project.tabs` must survive the REAL ProjectService
 * serialization that feeds the client project store.
 *
 * The client's workspace view (`ProjectWorkspaceView` → `resolveProjectTabs`)
 * renders the configured Preview/Browser/Terminal tabs ONLY if the `Project`
 * object it receives actually carries `tabs`. Every server path that hydrates
 * the client store (`GET /api/init`'s `tanks`, `GET /api/tanks`,
 * `GET /api/tanks/:id`, and the `tank:updated` broadcast) builds its `Project`
 * DTOs via `ProjectService.list()` / `ProjectService.get()`. This test drives
 * those REAL methods against a REAL in-memory DB (no mock of the serializer or
 * store) and asserts the returned DTO exposes `tabs` as a parsed
 * `ProjectTabEntry[]` — not the raw JSON string, not omitted.
 *
 * It must be impossible for this test to pass while the real API drops `tabs`.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { ProjectTabEntry } from '@runhq/server-protocol';
import { initDb, getDb, closeDb } from '../db/index.js';
import { ProjectService } from './TankService.js';

const SERVER_ID = 'srv_test';

const SEED_TABS: ProjectTabEntry[] = [
  { id: 'folder', type: 'folder' },
  { id: 'activity', type: 'activity' },
  { id: 'tab_browser', type: 'browser', name: 'App', url: 'http://localhost:5180' },
  { id: 'tab_term_1', type: 'terminal', name: 'Server', command: 'pnpm dev' },
  { id: 'tab_term_2', type: 'terminal', name: 'Logs', command: 'pnpm logs' },
];

describe('ProjectService serialization carries project.tabs end-to-end', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('create() returns the project with tabs as a parsed array', () => {
    const svc = new ProjectService(getDb());
    const created = svc.create({ name: 'RunHQ', serverId: SERVER_ID, tabs: SEED_TABS });
    expect(Array.isArray(created.tabs)).toBe(true);
    expect(created.tabs).toEqual(SEED_TABS);
  });

  it('get() — the path GET /api/tanks/:id and tank:updated use — returns parsed tabs', () => {
    const svc = new ProjectService(getDb());
    const created = svc.create({ name: 'RunHQ', serverId: SERVER_ID, tabs: SEED_TABS });

    const fetched = svc.get(created.id);
    expect(fetched).not.toBeNull();
    // Must be the parsed array, NOT the raw JSON string, NOT undefined/omitted.
    expect(typeof fetched!.tabs).not.toBe('string');
    expect(Array.isArray(fetched!.tabs)).toBe(true);
    expect(fetched!.tabs).toEqual(SEED_TABS);
    // Browser + terminal tabs (the ones Bug #1 reported missing) are present.
    expect(fetched!.tabs!.some(t => t.type === 'browser')).toBe(true);
    expect(fetched!.tabs!.filter(t => t.type === 'terminal')).toHaveLength(2);
  });

  it('list() — the path GET /api/init (tanks) and GET /api/tanks use — returns parsed tabs', () => {
    const svc = new ProjectService(getDb());
    svc.create({ name: 'RunHQ', serverId: SERVER_ID, tabs: SEED_TABS });

    const listed = svc.list(SERVER_ID);
    expect(listed).toHaveLength(1);
    const dto = listed[0];
    expect(typeof dto.tabs).not.toBe('string');
    expect(Array.isArray(dto.tabs)).toBe(true);
    expect(dto.tabs).toEqual(SEED_TABS);
  });

  it('round-trips through JSON.stringify (the wire) without losing tabs', () => {
    const svc = new ProjectService(getDb());
    const created = svc.create({ name: 'RunHQ', serverId: SERVER_ID, tabs: SEED_TABS });
    // Mirrors `c.json({ data: projectService.list(...) })` → fetch → res.json().
    const overWire = JSON.parse(JSON.stringify(svc.get(created.id)));
    expect(overWire.tabs).toEqual(SEED_TABS);
  });

  it('regression: a project with no tabs serializes tabs as null (back-compat)', () => {
    const svc = new ProjectService(getDb());
    const created = svc.create({ name: 'Legacy', serverId: SERVER_ID });
    expect(svc.get(created.id)!.tabs).toBeNull();
  });
});
