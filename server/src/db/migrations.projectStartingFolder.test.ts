import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { migrateProjectStartingFolder } from './index.js';

/**
 * Raw harness mirroring migrations.legacyManualTrigger.test.ts: build an
 * in-memory DB with the projects table, seed rows, invoke the exported
 * migration, assert on the resulting starting_folder values and on-disk
 * folders. PROJECT_BASE_DIR is pointed at a throwaway temp dir so the
 * migration's mkdir never touches the real /app/data/home tree.
 */
let baseDir: string;

beforeEach(() => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'runhq-startfolder-'));
  process.env.PROJECT_BASE_DIR = baseDir;
});

afterEach(() => {
  delete process.env.PROJECT_BASE_DIR;
  fs.rmSync(baseDir, { recursive: true, force: true });
});

function setupDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      name TEXT NOT NULL,
      starting_folder TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  return db;
}

function insert(db: Database.Database, id: string, name: string, startingFolder: string | null): void {
  db.prepare(
    `INSERT INTO projects (id, server_id, name, starting_folder, sort_order, created_at, updated_at)
     VALUES (?, 's1', ?, ?, 0, 0, 0)`,
  ).run(id, name, startingFolder);
}

function folderOf(db: Database.Database, id: string): string | null {
  return (db.prepare(`SELECT starting_folder AS f FROM projects WHERE id = ?`).get(id) as { f: string | null }).f;
}

describe('migrateProjectStartingFolder', () => {
  it('repoints a project whose startingFolder is the shared base dir to its own folder', () => {
    const db = setupDb();
    insert(db, 'p1', 'Roomsy Pages', baseDir);

    migrateProjectStartingFolder(db);

    const expected = path.join(baseDir, 'roomsy-pages');
    expect(folderOf(db, 'p1')).toBe(expected);
    expect(fs.existsSync(expected)).toBe(true);
  });

  it('repoints a project whose startingFolder is NULL', () => {
    const db = setupDb();
    insert(db, 'p1', 'Marketing', null);

    migrateProjectStartingFolder(db);

    expect(folderOf(db, 'p1')).toBe(path.join(baseDir, 'marketing'));
  });

  it('handles the base dir written with a trailing slash', () => {
    const db = setupDb();
    insert(db, 'p1', 'Trailing', baseDir + '/');

    migrateProjectStartingFolder(db);

    expect(folderOf(db, 'p1')).toBe(path.join(baseDir, 'trailing'));
  });

  it('leaves a project that already has its own subfolder untouched', () => {
    const db = setupDb();
    const healthy = path.join(baseDir, 'runhq');
    insert(db, 'p1', 'RunHQ', healthy);

    migrateProjectStartingFolder(db);

    expect(folderOf(db, 'p1')).toBe(healthy);
    // mkdir is only invoked for repointed projects — an untouched project's
    // folder is not created by the migration.
    expect(fs.existsSync(healthy)).toBe(false);
  });

  it('never collides onto a healthy project that shares the same name', () => {
    const db = setupDb();
    insert(db, 'p_healthy', 'Shop', path.join(baseDir, 'shop'));
    insert(db, 'p_broken', 'Shop', baseDir);

    migrateProjectStartingFolder(db);

    expect(folderOf(db, 'p_healthy')).toBe(path.join(baseDir, 'shop'));
    expect(folderOf(db, 'p_broken')).toBe(path.join(baseDir, 'shop-2'));
  });

  it('gives two broken same-named projects distinct folders', () => {
    const db = setupDb();
    insert(db, 'p1', 'Blog', baseDir);
    insert(db, 'p2', 'Blog', null);

    migrateProjectStartingFolder(db);

    const f1 = folderOf(db, 'p1');
    const f2 = folderOf(db, 'p2');
    expect(f1).not.toBe(f2);
    expect([f1, f2].sort()).toEqual([path.join(baseDir, 'blog'), path.join(baseDir, 'blog-2')].sort());
  });

  it('falls back to an id-derived slug when the name yields no slug', () => {
    const db = setupDb();
    insert(db, 'tank_abcd1234', '!!!', baseDir);

    migrateProjectStartingFolder(db);

    expect(folderOf(db, 'tank_abcd1234')).toBe(path.join(baseDir, 'project-abcd1234'));
  });

  it('adopts an already-existing on-disk folder rather than failing', () => {
    const db = setupDb();
    const existing = path.join(baseDir, 'roomsy-pages');
    fs.mkdirSync(existing, { recursive: true });
    fs.writeFileSync(path.join(existing, 'package.json'), '{}');
    insert(db, 'p1', 'Roomsy Pages', baseDir);

    migrateProjectStartingFolder(db);

    expect(folderOf(db, 'p1')).toBe(existing);
    // Pre-existing contents are preserved (recursive mkdir is a no-op).
    expect(fs.existsSync(path.join(existing, 'package.json'))).toBe(true);
  });

  it('is idempotent — a second run repoints nothing', () => {
    const db = setupDb();
    insert(db, 'p1', 'Roomsy Pages', baseDir);

    migrateProjectStartingFolder(db);
    const after1 = folderOf(db, 'p1');
    migrateProjectStartingFolder(db);
    const after2 = folderOf(db, 'p1');

    expect(after2).toBe(after1);
    expect(after2).toBe(path.join(baseDir, 'roomsy-pages'));
  });
});
