/**
 * `defaultTaskUseWorktree` — the server-wide default for the task
 * "Run on an isolated branch" checkbox.
 *
 * Workspaces that never configured it must read `true`, which is how the
 * checkbox behaved before the setting existed. Turning it off is what gates
 * both the pre-checked checkbox and the AI's worktree suggestion.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ServerSettingsService } from './ServerSettingsService.js';

describe('ServerSettingsService.defaultTaskUseWorktree', () => {
  let service: ServerSettingsService;
  const serverId = 'ws_worktree_default';

  beforeEach(() => {
    initDb({ path: ':memory:' });
    service = new ServerSettingsService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  it('defaults to true for a server that never configured it', () => {
    expect(service.get(serverId).defaultTaskUseWorktree).toBe(true);
    expect(service.getDefaultTaskUseWorktree(serverId)).toBe(true);
  });

  it('persists a disabled value', () => {
    service.update(serverId, { defaultTaskUseWorktree: false });

    expect(service.get(serverId).defaultTaskUseWorktree).toBe(false);
    expect(service.getDefaultTaskUseWorktree(serverId)).toBe(false);
  });

  it('can be re-enabled after being disabled', () => {
    service.update(serverId, { defaultTaskUseWorktree: false });
    service.update(serverId, { defaultTaskUseWorktree: true });

    expect(service.getDefaultTaskUseWorktree(serverId)).toBe(true);
  });

  it('is left untouched by updates that omit it', () => {
    service.update(serverId, { defaultTaskUseWorktree: false });
    service.update(serverId, { defaultPinnedChat: true });

    const settings = service.get(serverId);
    expect(settings.defaultTaskUseWorktree).toBe(false);
    expect(settings.defaultPinnedChat).toBe(true);
  });
});
