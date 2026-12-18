/**
 * The `defaultTaskUseWorktree` setting over the real HTTP surface the client
 * uses: `GET /api/server-settings` (read on boot / settings page) and
 * `PATCH /api/server-settings` (the Agent Defaults toggle).
 *
 * Drives the real route factory over a real SQLite database.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { createSettingsRoutes } from './settings.js';
import type { RouteDeps, Variables } from './deps.js';
import type { Config } from '../../config.js';

const SERVER_ID = 'ws_settings_worktree';

let app: Hono<{ Variables: Variables }>;

beforeEach(() => {
  initDb({ path: ':memory:' });
  app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'owner_1');
    c.set('isOwner', true);
    await next();
  });
  const deps = {
    config: { serverId: SERVER_ID, dataDir: '/tmp' } as unknown as Config,
    serverSettingsService: new ServerSettingsService(getDb()),
    roleService: { resolveAgentPermissions: () => ({ manage_roles: true, administrator: true }) },
    agentService: {},
    channelService: {},
  } as unknown as RouteDeps;
  app.route('/api', createSettingsRoutes(deps));
});

afterEach(() => {
  closeDb();
});

async function getSettings(): Promise<{ defaultTaskUseWorktree: boolean }> {
  const res = await app.request('/api/server-settings');
  expect(res.status).toBe(200);
  const body = await res.json() as { settings: { defaultTaskUseWorktree: boolean } };
  return body.settings;
}

async function patch(input: Record<string, unknown>) {
  return app.request('/api/server-settings', {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}

describe('GET/PATCH /api/server-settings — defaultTaskUseWorktree', () => {
  it('is reported as true for a server that never configured it', async () => {
    expect((await getSettings()).defaultTaskUseWorktree).toBe(true);
  });

  it('round-trips a disabled value through PATCH then GET', async () => {
    const res = await patch({ defaultTaskUseWorktree: false });
    expect(res.status).toBe(200);
    const body = await res.json() as { success: boolean; settings: { defaultTaskUseWorktree: boolean } };
    expect(body.success).toBe(true);
    expect(body.settings.defaultTaskUseWorktree).toBe(false);

    expect((await getSettings()).defaultTaskUseWorktree).toBe(false);
  });

  it('round-trips back to enabled', async () => {
    await patch({ defaultTaskUseWorktree: false });
    await patch({ defaultTaskUseWorktree: true });

    expect((await getSettings()).defaultTaskUseWorktree).toBe(true);
  });

  it('is not clobbered by a PATCH of an unrelated setting', async () => {
    await patch({ defaultTaskUseWorktree: false });
    await patch({ defaultPinnedChat: true });

    expect((await getSettings()).defaultTaskUseWorktree).toBe(false);
  });
});
