import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { TabLayoutService } from './TabLayoutService.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE project_tab_layouts (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      project_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      layout TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(server_id, project_id, user_id)
    );
  `);
  return db;
}

describe('TabLayoutService', () => {
  let db: Database.Database;
  let svc: TabLayoutService;

  beforeEach(() => {
    db = makeDb();
    svc = new TabLayoutService(db);
  });

  it('get returns null when no layout has been saved', () => {
    expect(svc.get('s1', 'p1', 'u1')).toBeNull();
  });

  it('round-trips: put then get returns the same sanitized layout', () => {
    const saved = svc.put('s1', 'p1', 'u1', { openTabs: ['jobs', 'todo'], activeTab: 'todo' });
    expect(saved).toEqual({ openTabs: ['jobs', 'todo'], activeTab: 'todo' });
    expect(svc.get('s1', 'p1', 'u1')).toEqual({ openTabs: ['jobs', 'todo'], activeTab: 'todo' });
  });

  it('persists members and deploy tabs (regression: dropped by a stale allowlist)', () => {
    const saved = svc.put('s1', 'p1', 'u1', {
      openTabs: ['jobs', 'members', 'deploy'],
      activeTab: 'deploy',
    });
    expect(saved.openTabs).toEqual(['jobs', 'members', 'deploy']);
    expect(saved.activeTab).toBe('deploy');
    // Survives a "restart" — a fresh service instance over the same db.
    const reloaded = new TabLayoutService(db).get('s1', 'p1', 'u1');
    expect(reloaded).toEqual({ openTabs: ['jobs', 'members', 'deploy'], activeTab: 'deploy' });
  });

  it('accepts every current client tab id', () => {
    const all = ['todo', 'jobs', 'preview', 'files', 'agents', 'members', 'commits', 'deploy', 'settings'];
    const saved = svc.put('s1', 'p1', 'u1', { openTabs: all, activeTab: 'settings' });
    expect(saved.openTabs).toEqual(all);
    expect(saved.activeTab).toBe('settings');
  });

  it('preserves a tab id the server has never heard of (forward-compat: no allowlist)', () => {
    // The exact failure mode behind the recurring "Deploy/Members vanish" bug:
    // a tab that exists on the client but not in this layer's vocabulary must be
    // persisted verbatim, not silently dropped. The client re-sanitizes against
    // its own TOOL_IDS on hydrate, so an id we don't recognise is harmless; a
    // DROPPED id destroys the user's tab on the next reload.
    const saved = svc.put('s1', 'p1', 'u1', {
      openTabs: ['jobs', 'future_tab', 'members', 'deploy'],
      activeTab: 'future_tab',
    });
    expect(saved.openTabs).toEqual(['jobs', 'future_tab', 'members', 'deploy']);
    expect(saved.activeTab).toBe('future_tab');
    const reloaded = new TabLayoutService(db).get('s1', 'p1', 'u1');
    expect(reloaded).toEqual({
      openTabs: ['jobs', 'future_tab', 'members', 'deploy'],
      activeTab: 'future_tab',
    });
  });

  it('migrates the retired `pulls` id to `commits`', () => {
    const saved = svc.put('s1', 'p1', 'u1', { openTabs: ['jobs', 'pulls'], activeTab: 'pulls' });
    expect(saved.openTabs).toEqual(['jobs', 'commits']);
    expect(saved.activeTab).toBe('commits');
  });

  it('dedupes when `pulls` and `commits` both appear (alias collapses onto commits)', () => {
    const saved = svc.put('s1', 'p1', 'u1', {
      openTabs: ['commits', 'pulls'],
      activeTab: 'pulls',
    });
    expect(saved.openTabs).toEqual(['commits']);
    expect(saved.activeTab).toBe('commits');
  });

  it('preserves ids it does not recognise (the client owns the vocabulary)', () => {
    // No server-side allowlist: unknown-but-well-formed ids round-trip untouched
    // so a newer client tab is never destroyed by an older server.
    const saved = svc.put('s1', 'p1', 'u1', {
      openTabs: ['jobs', 'bogus', 'preview', 'nope'],
      activeTab: 'preview',
    });
    expect(saved.openTabs).toEqual(['jobs', 'bogus', 'preview', 'nope']);
    expect(saved.activeTab).toBe('preview');
  });

  it('drops non-string and empty entries from openTabs', () => {
    const saved = svc.put('s1', 'p1', 'u1', {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      openTabs: ['jobs', '', null as any, 42 as any, 'preview'],
      activeTab: 'preview',
    });
    expect(saved.openTabs).toEqual(['jobs', 'preview']);
    expect(saved.activeTab).toBe('preview');
  });

  it('dedupes repeated tab ids preserving first-seen order', () => {
    const saved = svc.put('s1', 'p1', 'u1', {
      openTabs: ['jobs', 'todo', 'jobs', 'todo'],
      activeTab: 'todo',
    });
    expect(saved.openTabs).toEqual(['jobs', 'todo']);
  });

  it('corrects activeTab when it is not present in openTabs', () => {
    const saved = svc.put('s1', 'p1', 'u1', { openTabs: ['jobs', 'todo'], activeTab: 'preview' });
    expect(saved.activeTab).toBe('jobs');
  });

  it('corrects activeTab when it is an unknown id', () => {
    const saved = svc.put('s1', 'p1', 'u1', { openTabs: ['todo', 'jobs'], activeTab: 'garbage' });
    expect(saved.activeTab).toBe('todo');
  });

  it('falls back to the default layout when openTabs is empty after sanitizing', () => {
    // Only genuinely-unusable input (empty / all non-string) collapses to the
    // default — unknown-but-well-formed ids are preserved (see above).
    const saved = svc.put('s1', 'p1', 'u1', {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      openTabs: [null as any, 7 as any, ''],
      activeTab: 'nope',
    });
    expect(saved).toEqual({ openTabs: ['overview'], activeTab: 'overview' });
  });

  it('get returns null when the stored layout column is invalid JSON', () => {
    const now = Date.now();
    db.prepare(
      `INSERT INTO project_tab_layouts (id, server_id, project_id, user_id, layout, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run('id_garbage', 's1', 'p1', 'u1', '{not valid json', now, now);
    expect(svc.get('s1', 'p1', 'u1')).toBeNull();
  });

  it('keeps layouts isolated per user', () => {
    svc.put('s1', 'p1', 'u1', { openTabs: ['jobs'], activeTab: 'jobs' });
    svc.put('s1', 'p1', 'u2', { openTabs: ['todo', 'agents'], activeTab: 'agents' });

    expect(svc.get('s1', 'p1', 'u1')).toEqual({ openTabs: ['jobs'], activeTab: 'jobs' });
    expect(svc.get('s1', 'p1', 'u2')).toEqual({ openTabs: ['todo', 'agents'], activeTab: 'agents' });
  });

  it('upserts in place — a second put for the same scope updates the one row', () => {
    svc.put('s1', 'p1', 'u1', { openTabs: ['jobs'], activeTab: 'jobs' });
    svc.put('s1', 'p1', 'u1', { openTabs: ['todo', 'files'], activeTab: 'files' });

    const rows = db
      .prepare(`SELECT COUNT(*) c FROM project_tab_layouts WHERE server_id='s1' AND project_id='p1' AND user_id='u1'`)
      .get() as { c: number };
    expect(rows.c).toBe(1);
    expect(svc.get('s1', 'p1', 'u1')).toEqual({ openTabs: ['todo', 'files'], activeTab: 'files' });
  });

  describe('pinnedTabs', () => {
    it('round-trips the pinned set, migrating retired ids and dropping junk/duplicates', () => {
      const saved = svc.put('s1', 'pp1', 'u1', {
        openTabs: ['jobs', 'deploy', 'commits'],
        activeTab: 'commits',
        selection: { kind: 'tab', tab: 'commits' },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        pinnedTabs: ['jobs', 'pulls', 'deploy', 'jobs', '' as any, 7 as any, 'future-tab'],
      });
      // Same rules as openTabs: alias, dedupe, keep unknown ids (the client
      // owns the vocabulary), drop non-strings and empties.
      expect(saved.pinnedTabs).toEqual(['jobs', 'commits', 'deploy', 'future-tab']);
      expect(svc.get('s1', 'pp1', 'u1')).toEqual(saved);
    });

    it('does not invent a pinned set when the client sent none (an older client)', () => {
      const saved = svc.put('s1', 'pp2', 'u1', { openTabs: ['jobs'], activeTab: 'jobs' });
      expect('pinnedTabs' in saved).toBe(false);
      expect(svc.get('s1', 'pp2', 'u1')).toEqual({ openTabs: ['jobs'], activeTab: 'jobs' });
    });

    it('omits a pinned set that sanitizes to nothing — the client falls back to its defaults', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const saved = svc.put('s1', 'pp3', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', pinnedTabs: ['', null as any] });
      expect('pinnedTabs' in saved).toBe(false);
    });

    it('survives the default-layout path when openTabs is unusable', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const saved = svc.put('s1', 'pp4', 'u1', { openTabs: [null as any], activeTab: 'nope', pinnedTabs: ['deploy'] });
      expect(saved).toEqual({ openTabs: ['overview'], activeTab: 'overview', pinnedTabs: ['deploy'] });
    });
  });

  describe('stripTabs', () => {
    it('round-trips the strip list with the same hygiene as pinnedTabs, and independently of it', () => {
      const saved = svc.put('s1', 'ps1', 'u1', {
        openTabs: ['jobs', 'deploy'],
        activeTab: 'jobs',
        pinnedTabs: ['jobs'],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        stripTabs: ['deploy', 'pulls', 'jobs', 'deploy', '' as any, 'future-tab'],
      });
      expect(saved.stripTabs).toEqual(['deploy', 'commits', 'jobs', 'future-tab']);
      expect(saved.pinnedTabs).toEqual(['jobs']);
      expect(svc.get('s1', 'ps1', 'u1')).toEqual(saved);
    });

    it('does not invent a strip list when the client sent none, and omits one that sanitizes to nothing', () => {
      expect('stripTabs' in svc.put('s1', 'ps2', 'u1', { openTabs: ['jobs'], activeTab: 'jobs' })).toBe(false);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect('stripTabs' in svc.put('s1', 'ps3', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', stripTabs: [7 as any] })).toBe(false);
    });

    it('survives the default-layout path when openTabs is unusable', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const saved = svc.put('s1', 'ps4', 'u1', { openTabs: [null as any], activeTab: 'nope', stripTabs: ['deploy'] });
      expect(saved).toEqual({ openTabs: ['overview'], activeTab: 'overview', stripTabs: ['deploy'] });
    });
  });

  // Agent chats once had a group in the client's pane (`pinnedChats`,
  // `agentChatPinned`). They live in the top bar's Help panel now: a row
  // stored back then reads without them, and a write sheds them.
  describe('retired agent-chat pane fields', () => {
    it('drops them from a stored row and from a PUT', () => {
      db.prepare(
        `INSERT INTO project_tab_layouts (id, server_id, project_id, user_id, layout, created_at, updated_at)
         VALUES ('r1', 's1', 'rc1', 'u1', ?, 0, 0)`,
      ).run(JSON.stringify({ openTabs: ['jobs'], activeTab: 'jobs', pinnedChats: ['ch_a'], agentChatPinned: false }));
      expect(svc.get('s1', 'rc1', 'u1')).toEqual({ openTabs: ['jobs'], activeTab: 'jobs' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const saved = svc.put('s1', 'rc1', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', pinnedChats: ['ch_b'], agentChatPinned: true } as any);
      expect(saved).toEqual({ openTabs: ['jobs'], activeTab: 'jobs' });
    });
  });

  // A client that does not know a list field cannot clear it: an older
  // client still open after a deploy PUTs without `stripTabs` (or, before
  // that, without `pinnedTabs`); the row is replaced whole, so the field
  // must be carried over from what is stored. A client that SENDS the field
  // — even empty — is stating its value.
  describe('a list a client does not send keeps its stored value', () => {
    it('keeps stripTabs and pinnedTabs across a PUT that omits them', () => {
      svc.put('s1', 'pk1', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', pinnedTabs: ['overview', 'jobs'], stripTabs: ['chat', 'jobs'] });
      const saved = svc.put('s1', 'pk1', 'u1', { openTabs: ['todo'], activeTab: 'todo', selection: { kind: 'tab', tab: 'todo' } });
      expect(saved).toEqual({
        openTabs: ['todo'], activeTab: 'todo', selection: { kind: 'tab', tab: 'todo' },
        pinnedTabs: ['overview', 'jobs'], stripTabs: ['chat', 'jobs'],
      });
      expect(svc.get('s1', 'pk1', 'u1')).toEqual(saved);
    });

    it('lets a client that sends a list replace it, and scopes the carry-over to the same user and project', () => {
      svc.put('s1', 'pk2', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', stripTabs: ['chat', 'jobs'] });
      expect(svc.put('s1', 'pk2', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', stripTabs: ['chat', 'deploy'] }).stripTabs).toEqual(['chat', 'deploy']);
      expect('stripTabs' in svc.put('s1', 'pk2', 'u2', { openTabs: ['jobs'], activeTab: 'jobs' })).toBe(false);
      expect('stripTabs' in svc.put('s1', 'pk3', 'u1', { openTabs: ['jobs'], activeTab: 'jobs' })).toBe(false);
    });
  });

  // The mark that a strip is the user's own arrangement travels WITH the
  // strip: the client reads a strip only beside it, so a mark separated from
  // its strip — or a strip from its mark — would show the wrong tabs.
  describe('stripArranged', () => {
    it('stores the mark beside the strip it vouches for, and only `true`', () => {
      expect(svc.put('s1', 'pa1', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', stripTabs: ['jobs', 'deploy'], stripArranged: true }))
        .toMatchObject({ stripTabs: ['jobs', 'deploy'], stripArranged: true });
      expect(svc.get('s1', 'pa1', 'u1')?.stripArranged).toBe(true);
      expect('stripArranged' in svc.put('s1', 'pa2', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', stripTabs: ['jobs'], stripArranged: false })).toBe(false);
      expect('stripArranged' in svc.put('s1', 'pa3', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', stripArranged: true })).toBe(false);
    });

    it('carries the mark over with the strip when a PUT omits the strip', () => {
      svc.put('s1', 'pa4', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', stripTabs: ['jobs', 'deploy'], stripArranged: true });
      expect(svc.put('s1', 'pa4', 'u1', { openTabs: ['todo'], activeTab: 'todo' }))
        .toMatchObject({ stripTabs: ['jobs', 'deploy'], stripArranged: true });
    });

    // An older client writes its whole strip on every save, unmarked. A
    // DIFFERENT strip replaces the stored one and drops the mark, so the
    // client reads the defaults rather than mistaking that snapshot for the
    // user's choice; the SAME strip (re-saved from what it hydrated) is still
    // the one the mark vouches for.
    it('drops the mark for a different strip sent without it, and keeps it for the same strip', () => {
      svc.put('s1', 'pa5', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', stripTabs: ['jobs', 'deploy'], stripArranged: true });
      expect(svc.put('s1', 'pa5', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', stripTabs: ['jobs', 'deploy'] }))
        .toMatchObject({ stripTabs: ['jobs', 'deploy'], stripArranged: true });
      const saved = svc.put('s1', 'pa5', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', stripTabs: ['overview', 'jobs', 'deploy'] });
      expect(saved.stripTabs).toEqual(['overview', 'jobs', 'deploy']);
      expect('stripArranged' in saved).toBe(false);
    });
  });

  // The dashboard card order: the same per-viewer list again, but of CARD
  // ids (`todo:open`) — which, like a channel id, is not a tab id, so the
  // retired-tab alias table must not touch one.
  describe('dashboardCards', () => {
    it('round-trips the card order as given, dropping junk and duplicates', () => {
      const saved = svc.put('s1', 'dc1', 'u1', {
        openTabs: ['jobs'],
        activeTab: 'jobs',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        dashboardCards: ['todo:open', 'jobs:active', 'todo:open', '' as any, 7 as any, null as any, 'revenue:mrr'],
      });
      expect(saved.dashboardCards).toEqual(['todo:open', 'jobs:active', 'revenue:mrr']);
      expect(svc.get('s1', 'dc1', 'u1')).toEqual(saved);
    });

    it('never rewrites a card id through the tab aliases', () => {
      // `pulls` → `commits` is a TAB migration. A card is not a tab: a card
      // id that begins with a retired tab id must come back exactly as it
      // went in, or the user's arrangement points at a card no tool
      // declares. The bare `pulls` here proves it too — a card id is opaque
      // to this layer, so it is not even parsed into tool and key.
      const saved = svc.put('s1', 'dc2', 'u1', {
        openTabs: ['pulls'],
        activeTab: 'pulls',
        pinnedTabs: ['pulls'],
        dashboardCards: ['pulls:x', 'pulls', 'commits:x'],
      });
      expect(saved.pinnedTabs).toEqual(['commits']);
      expect(saved.dashboardCards).toEqual(['pulls:x', 'pulls', 'commits:x']);
      expect(new TabLayoutService(db).get('s1', 'dc2', 'u1')!.dashboardCards)
        .toEqual(['pulls:x', 'pulls', 'commits:x']);
    });

    it('does not invent one when the client sent none, and omits one that sanitizes to nothing', () => {
      expect('dashboardCards' in svc.put('s1', 'dc3', 'u1', { openTabs: ['jobs'], activeTab: 'jobs' })).toBe(false);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      expect('dashboardCards' in svc.put('s1', 'dc4', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', dashboardCards: ['', 7 as any] })).toBe(false);
    });

    it('survives the default-layout path when openTabs is unusable', () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const saved = svc.put('s1', 'dc5', 'u1', { openTabs: [null as any], activeTab: 'nope', dashboardCards: ['todo:open'] });
      expect(saved).toEqual({ openTabs: ['overview'], activeTab: 'overview', dashboardCards: ['todo:open'] });
    });

    it('is independent of the other lists', () => {
      const saved = svc.put('s1', 'dc6', 'u1', {
        openTabs: ['jobs'], activeTab: 'jobs',
        pinnedTabs: ['overview', 'jobs'], stripTabs: ['jobs', 'deploy'],
        dashboardCards: ['jobs:active'],
      });
      expect(saved).toEqual({
        openTabs: ['jobs'], activeTab: 'jobs',
        pinnedTabs: ['overview', 'jobs'], stripTabs: ['jobs', 'deploy'],
        dashboardCards: ['jobs:active'],
      });
    });

    // Dragging the cards back to the catalog's order is a client statement,
    // not an omission: an empty list must clear the stored one, or the old
    // arrangement comes back on reload. An older client that has never heard
    // of the field sends nothing and must not wipe it.
    it('an explicitly empty list clears the stored one, while an omitted list keeps it', () => {
      svc.put('s1', 'dc7', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', dashboardCards: ['todo:open', 'jobs:active'] });
      expect(svc.put('s1', 'dc7', 'u1', { openTabs: ['jobs'], activeTab: 'jobs' }).dashboardCards)
        .toEqual(['todo:open', 'jobs:active']);
      expect('dashboardCards' in svc.put('s1', 'dc7', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', dashboardCards: [] })).toBe(false);
      expect(svc.get('s1', 'dc7', 'u1')).toEqual({ openTabs: ['jobs'], activeTab: 'jobs' });
    });

    it('keeps card orders isolated per user', () => {
      svc.put('s1', 'dc8', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', dashboardCards: ['todo:open'] });
      svc.put('s1', 'dc8', 'u2', { openTabs: ['jobs'], activeTab: 'jobs', dashboardCards: ['jobs:active'] });
      expect(svc.get('s1', 'dc8', 'u1')!.dashboardCards).toEqual(['todo:open']);
      expect(svc.get('s1', 'dc8', 'u2')!.dashboardCards).toEqual(['jobs:active']);
    });
  });

  // The bulk read behind the dashboards: every project at once, for one
  // user, on one server.
  describe('listForUser', () => {
    it('returns every project this user has a layout for, keyed by project id', () => {
      svc.put('s1', 'p1', 'u1', { openTabs: ['jobs'], activeTab: 'jobs', stripTabs: ['jobs', 'todo'], dashboardCards: ['todo:open'] });
      svc.put('s1', 'p2', 'u1', { openTabs: ['deploy'], activeTab: 'deploy' });
      expect(svc.listForUser('s1', 'u1')).toEqual({
        p1: { openTabs: ['jobs'], activeTab: 'jobs', stripTabs: ['jobs', 'todo'], dashboardCards: ['todo:open'] },
        p2: { openTabs: ['deploy'], activeTab: 'deploy' },
      });
    });

    it('is empty when the user has saved nothing', () => {
      svc.put('s1', 'p1', 'u2', { openTabs: ['jobs'], activeTab: 'jobs' });
      expect(svc.listForUser('s1', 'u1')).toEqual({});
    });

    it('never reaches another user or another server', () => {
      svc.put('s1', 'p1', 'u1', { openTabs: ['jobs'], activeTab: 'jobs' });
      svc.put('s1', 'p1', 'u2', { openTabs: ['todo'], activeTab: 'todo' });
      svc.put('s2', 'p9', 'u1', { openTabs: ['files'], activeTab: 'files' });
      expect(Object.keys(svc.listForUser('s1', 'u1'))).toEqual(['p1']);
      expect(svc.listForUser('s1', 'u1').p1.activeTab).toBe('jobs');
    });

    // One unreadable row must not cost the caller the others — the whole
    // point of the bulk read is a dashboard's first paint.
    it('skips a corrupt row and returns the rest', () => {
      svc.put('s1', 'p_ok', 'u1', { openTabs: ['jobs'], activeTab: 'jobs' });
      const now = Date.now();
      db.prepare(
        `INSERT INTO project_tab_layouts (id, server_id, project_id, user_id, layout, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run('id_bad', 's1', 'p_bad', 'u1', '{not valid json', now, now);
      expect(svc.listForUser('s1', 'u1')).toEqual({ p_ok: { openTabs: ['jobs'], activeTab: 'jobs' } });
    });
  });

  describe('selection passthrough', () => {
    it('round-trips an opaque selection field', () => {
      const saved = svc.put('s1', 'p1', 'u1', {
        openTabs: ['commits'],
        activeTab: 'commits',
        selection: { kind: 'chat', channelId: 'c1' },
      });
      expect(saved.selection).toEqual({ kind: 'chat', channelId: 'c1' });
      expect(svc.get('s1', 'p1', 'u1')).toEqual(saved);
    });

    it('does not invent a selection when the client sent none', () => {
      const saved = svc.put('s1', 'p2', 'u1', { openTabs: ['jobs'], activeTab: 'jobs' });
      expect('selection' in saved).toBe(false);
      expect(svc.get('s1', 'p2', 'u1')).toEqual({ openTabs: ['jobs'], activeTab: 'jobs' });
    });

    it('keeps a selection the server does not understand', () => {
      // Forward compatibility: a newer client's selection kind must survive.
      const saved = svc.put('s1', 'p3', 'u1', {
        openTabs: ['jobs'],
        activeTab: 'jobs',
        selection: { kind: 'future', x: 1 },
      });
      expect(saved.selection).toEqual({ kind: 'future', x: 1 });
      expect(new TabLayoutService(db).get('s1', 'p3', 'u1')).toEqual({
        openTabs: ['jobs'],
        activeTab: 'jobs',
        selection: { kind: 'future', x: 1 },
      });
    });

    it('preserves the selection even when openTabs collapses to the default', () => {
      // sanitize() has TWO return paths; an empty/unusable openTabs must not
      // silently discard the field the whole pane navigates from.
      const saved = svc.put('s1', 'p4', 'u1', {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        openTabs: [null as any, ''],
        activeTab: 'nope',
        selection: { kind: 'chat', channelId: 'c9' },
      });
      expect(saved).toEqual({
        openTabs: ['overview'],
        activeTab: 'overview',
        selection: { kind: 'chat', channelId: 'c9' },
      });
    });
  });
});