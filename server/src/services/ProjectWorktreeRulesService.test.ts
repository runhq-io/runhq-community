import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { ProjectWorktreeRulesService, DEFAULT_DENY_GLOBS } from './ProjectWorktreeRulesService.js';

let db: Database.Database;
let svc: ProjectWorktreeRulesService;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`CREATE TABLE projects (
    id TEXT PRIMARY KEY, starting_folder TEXT, updated_at INTEGER NOT NULL DEFAULT 0,
    worktree_rules_enabled INTEGER NOT NULL DEFAULT 1,
    worktree_rules_denied_globs TEXT NOT NULL DEFAULT '${JSON.stringify(DEFAULT_DENY_GLOBS)}'
  )`);
  db.prepare(`INSERT INTO projects (id, starting_folder) VALUES ('p1', '/tmp')`).run();
  svc = new ProjectWorktreeRulesService(db);
});

describe('ProjectWorktreeRulesService', () => {
  it('returns defaults for a fresh project', () => {
    const s = svc.getState('p1');
    expect(s.enabled).toBe(true);
    expect(s.deniedGlobs).toEqual(DEFAULT_DENY_GLOBS);
  });

  it('toggles enabled', () => {
    svc.setEnabled('p1', false);
    expect(svc.getState('p1').enabled).toBe(false);
  });

  it('sets deniedGlobs, trimming/deduping and rejecting empties', () => {
    svc.setDeniedGlobs('p1', ['  .env ', '.env', 'secrets/**', '']);
    expect(svc.getState('p1').deniedGlobs).toEqual(['.env', 'secrets/**']);
  });

  it('rejects absolute paths and .. segments', () => {
    expect(() => svc.setDeniedGlobs('p1', ['/etc/passwd'])).toThrow();
    expect(() => svc.setDeniedGlobs('p1', ['../secrets'])).toThrow();
  });

  it('throws for unknown project', () => {
    expect(() => svc.getState('nope')).toThrow();
  });
});
