/**
 * The Claude account pool's switching rule, as Server settings › Claude
 * accounts stores it: on by default at 99% (the pool only switches when it
 * holds a second account with headroom), kept within the range the page offers.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ServerSettingsService } from './ServerSettingsService.js';

describe('ServerSettingsService — Claude accounts', () => {
  let service: ServerSettingsService;
  const serverId = 'ws_claude_accounts';

  beforeEach(() => {
    initDb({ path: ':memory:' });
    service = new ServerSettingsService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('switches automatically at 99% unless told otherwise', () => {
    expect(service.getClaudeAccountsSettings(serverId)).toEqual({ autoSwitch: true, thresholdPercent: 99 });
  });

  it('keeps what it is given, each field on its own', () => {
    service.updateClaudeAccountsSettings(serverId, { autoSwitch: false });
    expect(service.getClaudeAccountsSettings(serverId)).toEqual({ autoSwitch: false, thresholdPercent: 99 });
    service.updateClaudeAccountsSettings(serverId, { thresholdPercent: 95 });
    expect(service.getClaudeAccountsSettings(serverId)).toEqual({ autoSwitch: false, thresholdPercent: 95 });
  });

  it('clamps the threshold into 50–100', () => {
    expect(service.updateClaudeAccountsSettings(serverId, { thresholdPercent: 140 }).thresholdPercent).toBe(100);
    expect(service.updateClaudeAccountsSettings(serverId, { thresholdPercent: 3 }).thresholdPercent).toBe(50);
    expect(service.updateClaudeAccountsSettings(serverId, { thresholdPercent: 96.6 }).thresholdPercent).toBe(97);
  });
});
