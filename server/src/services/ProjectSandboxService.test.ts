import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ProjectSandboxService } from './ProjectSandboxService.js';
import { initDb, getDb, closeDb } from '../db/index.js';

function freshDb(): Database.Database {
  initDb({ path: ':memory:' });
  const sqlite: Database.Database = (getDb() as any).$client;
  sqlite.prepare(`INSERT INTO projects (id, server_id, name, sort_order, created_at, updated_at) VALUES ('p1', 's1', 'P', 0, 0, 0)`).run();
  return sqlite;
}

function freshDbWithStartingFolder(folder: string): Database.Database {
  initDb({ path: ':memory:' });
  const sqlite: Database.Database = (getDb() as any).$client;
  sqlite.prepare(`INSERT INTO projects (id, server_id, name, starting_folder, sort_order, created_at, updated_at) VALUES ('p1', 's1', 'P', ?, 0, 0, 0)`).run(folder);
  return sqlite;
}

describe('ProjectSandboxService.getState', () => {
  it('returns empty state for a project with no entries', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      const state = svc.getState('p1');
      expect(state.enabled).toBe(false);
      expect(state.trusted).toBe(false);
      expect(state.allowlist).toEqual([]);
    } finally { closeDb(); }
  });

  it('throws on unknown project', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      expect(() => svc.getState('nope')).toThrow(/not found/i);
    } finally { closeDb(); }
  });
});

describe('ProjectSandboxService flags', () => {
  it('setEnabled flips the column when starting_folder is set', () => {
    const sqlite = freshDbWithStartingFolder('/tmp');
    try {
      const svc = new ProjectSandboxService(sqlite);
      svc.setEnabled('p1', true);
      expect(svc.getState('p1').enabled).toBe(true);
      svc.setEnabled('p1', false);
      expect(svc.getState('p1').enabled).toBe(false);
    } finally { closeDb(); }
  });

  it('setEnabled(true) rejects when project has no startingFolder', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      expect(() => svc.setEnabled('p1', true)).toThrow(/startingFolder|starting folder/i);
    } finally { closeDb(); }
  });

  it('setEnabled(false) is allowed even without startingFolder', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      expect(() => svc.setEnabled('p1', false)).not.toThrow();
    } finally { closeDb(); }
  });

  it('setTrusted flips the column', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      svc.setTrusted('p1', true);
      expect(svc.getState('p1').trusted).toBe(true);
    } finally { closeDb(); }
  });
});

describe('ProjectSandboxService allowlist', () => {
  it('addEntry canonicalizes via realpath', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-'));
      const real = path.join(tmp, 'real.txt');
      fs.writeFileSync(real, '');
      const link = path.join(tmp, 'link.txt');
      fs.symlinkSync(real, link);
      const entry = svc.addEntry('p1', { hostPath: link, sandboxPath: link, mode: 'ro', tier: 3 }, 'system');
      expect(entry.hostPath).toBe(fs.realpathSync(link));
      expect(entry.sandboxPath).toBe(fs.realpathSync(link));
    } finally { closeDb(); }
  });

  it('addEntry rejects non-existent paths', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      expect(() =>
        svc.addEntry('p1', { hostPath: '/nope/does/not/exist', sandboxPath: '/x', mode: 'ro', tier: 3 }, 'system')
      ).toThrow(/does not exist/);
    } finally { closeDb(); }
  });

  it('addEntry rejects denylist /proc and /var/run/docker.sock', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      expect(() =>
        svc.addEntry('p1', { hostPath: '/proc', sandboxPath: '/proc', mode: 'ro', tier: 3 }, 'system')
      ).toThrow(/denied/i);
      // /var/run/docker.sock might not exist on test systems; only run if present
      if (fs.existsSync('/var/run/docker.sock')) {
        expect(() =>
          svc.addEntry('p1', { hostPath: '/var/run/docker.sock', sandboxPath: '/x', mode: 'ro', tier: 3 }, 'system')
        ).toThrow(/denied/i);
      }
    } finally { closeDb(); }
  });

  it('removeEntry deletes by id', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-'));
      const entry = svc.addEntry('p1', { hostPath: tmp, sandboxPath: tmp, mode: 'ro', tier: 3 }, 'system');
      svc.removeEntry(entry.id);
      expect(svc.getState('p1').allowlist).toEqual([]);
    } finally { closeDb(); }
  });
});

describe('ProjectSandboxService Tier 2 seeding', () => {
  it('seeds .gitconfig if it exists', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
      fs.writeFileSync(path.join(fakeHome, '.gitconfig'), '[user]\n  email=x@y\n');
      svc.seedTier2Defaults('p1', fakeHome, 'system');
      const paths = svc.getState('p1').allowlist.map((e) => e.hostPath);
      expect(paths).toContain(fs.realpathSync(path.join(fakeHome, '.gitconfig')));
    } finally { closeDb(); }
  });

  it('skips files that do not exist', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
      svc.seedTier2Defaults('p1', fakeHome, 'system');
      expect(svc.getState('p1').allowlist).toEqual([]);
    } finally { closeDb(); }
  });

  it('demotes .npmrc with _authToken to no-seed', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
      fs.writeFileSync(path.join(fakeHome, '.npmrc'), '//registry.npmjs.org/:_authToken=secret\n');
      svc.seedTier2Defaults('p1', fakeHome, 'system');
      expect(svc.getState('p1').allowlist.find((e) => e.hostPath.endsWith('.npmrc'))).toBeUndefined();
    } finally { closeDb(); }
  });

  it('demotes .npmrc with _auth= (basic auth)', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
      fs.writeFileSync(path.join(fakeHome, '.npmrc'), '_auth=czpwYXNz\n');
      svc.seedTier2Defaults('p1', fakeHome, 'system');
      expect(svc.getState('p1').allowlist.find((e) => e.hostPath.endsWith('.npmrc'))).toBeUndefined();
    } finally { closeDb(); }
  });

  it('seedTier2Defaults is idempotent (re-seed does not throw)', () => {
    const sqlite = freshDb();
    try {
      const svc = new ProjectSandboxService(sqlite);
      const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'home-'));
      fs.writeFileSync(path.join(fakeHome, '.gitconfig'), '');
      svc.seedTier2Defaults('p1', fakeHome, 'system');
      expect(() => svc.seedTier2Defaults('p1', fakeHome, 'system')).not.toThrow();
      // Should still have only one entry
      expect(svc.getState('p1').allowlist.filter((e) => e.hostPath.endsWith('.gitconfig'))).toHaveLength(1);
    } finally { closeDb(); }
  });
});
