/**
 * Migration 26: server_settings.team_browser, the team browser's switch. Off on every
 * existing workspace and on a fresh one: nothing starts a browser until the workspace turns it on.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { closeDb, initDb, LATEST_USER_VERSION } from './index.js';
import { ServerSettingsService } from '../services/ServerSettingsService.js';

let tmpDir: string;
let dbPath: string;

describe('the team browser switch (user_version 26) and its approval level (27)', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'team-browser-migration-'));
    dbPath = join(tmpDir, 'runhq.db');
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('adds the column, off, and the setting reads and writes through it', () => {
    const db = initDb({ path: dbPath });
    const sqlite = (db as unknown as { $client: Database.Database }).$client;
    expect(sqlite.pragma('user_version', { simple: true })).toBe(LATEST_USER_VERSION);
    const col = (sqlite.prepare('PRAGMA table_info(server_settings)').all() as Array<{ name: string; dflt_value: string }>).find((c) => c.name === 'team_browser');
    expect(col?.dflt_value).toBe('0');
    const settings = new ServerSettingsService(db as never);
    expect(settings.get('s1').teamBrowser).toBe(false);
    expect(settings.update('s1', { teamBrowser: true }).teamBrowser).toBe(true);
  });

  it('the approval level: what matters until changed; any of the three levels saves; anything else is refused', () => {
    const db = initDb({ path: dbPath });
    const sqlite = (db as unknown as { $client: Database.Database }).$client;
    const col = (sqlite.prepare('PRAGMA table_info(server_settings)').all() as Array<{ name: string; dflt_value: string }>).find((c) => c.name === 'team_browser_approvals');
    expect(col?.dflt_value).toBe("'what-matters'");
    const settings = new ServerSettingsService(db as never);
    expect(settings.get('s1').teamBrowserApprovals).toBe('what-matters');
    expect(settings.update('s1', { teamBrowserApprovals: 'never' }).teamBrowserApprovals).toBe('never');
    expect(settings.get('s1').teamBrowserApprovals).toBe('never');
    expect(settings.update('s1', { teamBrowserApprovals: 'everything' }).teamBrowserApprovals).toBe('everything');
    expect(() => settings.update('s1', { teamBrowserApprovals: 'sometimes' as never })).toThrow(/teamBrowserApprovals must be one of/);
    expect(settings.get('s1').teamBrowserApprovals).toBe('everything');
  });
});
