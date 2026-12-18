/**
 * `POST /api/import-template` is gated on `manage_agent`, a weaker permission
 * than the `manage_roles` that `PATCH /server-settings` demands. Its
 * `serverSettings` payload must therefore be narrowed to the template-shaped
 * fields — a template writer must not be able to reach an arbitrary setting.
 *
 * We assert on what reaches `ServerSettingsService.update`, and round-trip a
 * legitimate template field through a real DB.
 */
import { describe, it, expect, beforeEach, afterEach, vi, type MockInstance } from 'vitest';
import { Hono } from 'hono';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { createSettingsRoutes } from './settings.js';
import type { RouteDeps, Variables } from './deps.js';
import type { Config } from '../../config.js';

const SERVER_ID = 'ws_import_template';

let app: Hono<{ Variables: Variables }>;
let settingsService: ServerSettingsService;
let updateSpy: MockInstance;

beforeEach(() => {
  initDb({ path: ':memory:' });
  settingsService = new ServerSettingsService(getDb());
  updateSpy = vi.spyOn(settingsService, 'update');

  app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'member_1');
    c.set('isOwner', false);
    await next();
  });
  const deps = {
    config: { serverId: SERVER_ID, dataDir: '/tmp' } as unknown as Config,
    serverSettingsService: settingsService,
    // A member with manage_agent but NOT manage_roles — the exact gap.
    roleService: { resolveAgentPermissions: () => ({ manage_agent: true, manage_roles: false, administrator: false }) },
    agentService: {
      listCategories: () => [],
      list: () => [],
      createCategory: vi.fn(),
      create: vi.fn(),
    },
    channelService: { list: () => [], create: vi.fn() },
  } as unknown as RouteDeps;
  app.route('/api', createSettingsRoutes(deps));
});

afterEach(() => {
  updateSpy.mockRestore();
  closeDb();
});

async function importTemplate(serverSettings: unknown) {
  return app.request('/api/import-template', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ categories: [], agents: [], channels: [], serverSettings }),
  });
}

describe('POST /api/import-template — serverSettings narrowing', () => {
  it('drops fields that are not template-shaped', async () => {
    const res = await importTemplate({
      defaultTaskUseWorktree: false,   // legitimate template field
      logChannelId: 'chan_evil',       // NOT a template field — must be dropped
      defaultPinnedChat: true,         // NOT a template field — must be dropped
    });

    expect(res.status).toBe(200);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    const applied = updateSpy.mock.calls[0][1];
    expect(applied).toEqual({ defaultTaskUseWorktree: false });
    expect(applied).not.toHaveProperty('logChannelId');
    expect(applied).not.toHaveProperty('defaultPinnedChat');
  });

  it('applies a legitimate template setting end-to-end', async () => {
    const res = await importTemplate({ defaultTaskUseWorktree: false });
    expect(res.status).toBe(200);

    expect(settingsService.getDefaultTaskUseWorktree(SERVER_ID)).toBe(false);
  });

  it('does not call update when the narrowed payload is empty', async () => {
    const res = await importTemplate({ logChannelId: 'chan_evil' });

    expect(res.status).toBe(200);
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('tolerates a non-object serverSettings without throwing', async () => {
    const res = await importTemplate('not-an-object');

    expect(res.status).toBe(200);
    expect(updateSpy).not.toHaveBeenCalled();
  });
});
