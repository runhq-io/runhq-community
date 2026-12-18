/**
 * `GET /api/server-settings` must tell the client what each `null` PR-audit
 * override falls back to — the settings page renders those values inside its
 * "Server default" options, and without the payload it can only show a label
 * that names nothing.
 *
 * Drives the real route factory over a real SQLite database.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import type { ResolvedAuditDefaults } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { ServerSettingsService } from '../../services/ServerSettingsService.js';
import { createSettingsRoutes } from './settings.js';
import type { RouteDeps, Variables } from './deps.js';
import type { Config } from '../../config.js';

const SERVER_ID = 'ws_settings_audit_defaults';

function mount(config: Partial<Config>): Hono<{ Variables: Variables }> {
  const app = new Hono<{ Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('userId', 'owner_1');
    c.set('isOwner', true);
    await next();
  });
  const deps = {
    config: { serverId: SERVER_ID, dataDir: '/tmp', ...config } as unknown as Config,
    serverSettingsService: new ServerSettingsService(getDb()),
    roleService: { resolveAgentPermissions: () => ({ manage_roles: true, administrator: true }) },
    agentService: {},
    channelService: {},
  } as unknown as RouteDeps;
  app.route('/api', createSettingsRoutes(deps));
  return app;
}

async function readAuditDefaults(app: Hono<{ Variables: Variables }>): Promise<ResolvedAuditDefaults> {
  const res = await app.request('/api/server-settings');
  expect(res.status).toBe(200);
  const body = await res.json() as { auditDefaults: ResolvedAuditDefaults };
  return body.auditDefaults;
}

beforeEach(() => {
  initDb({ path: ':memory:' });
});

afterEach(() => {
  closeDb();
});

describe('GET /api/server-settings — auditDefaults', () => {
  it('reports the metered API engine and the per-CLI model pins on an unconfigured server', async () => {
    expect(await readAuditDefaults(mount({}))).toEqual({
      engine: 'auto',
      claudeModel: 'claude-sonnet-5-5',
      codexModel: 'gpt-5.5',
      claudeThinkingEffort: null,
      codexThinkingEffort: null,
    });
  });

  it('reports the engine RUNHQ_AUDIT_ENGINE selected', async () => {
    expect((await readAuditDefaults(mount({ auditEngine: 'codex' }))).engine).toBe('codex');
  });

  it('reports a fleet-wide RUNHQ_AUDIT_CLI_MODEL override for both CLIs', async () => {
    const defaults = await readAuditDefaults(mount({ auditCliModel: 'claude-opus-4-8' }));
    expect(defaults.claudeModel).toBe('claude-opus-4-8');
    expect(defaults.codexModel).toBe('claude-opus-4-8');
  });

  it('reports null models when RUNHQ_AUDIT_CLI_MODEL is explicitly empty (the CLI decides)', async () => {
    const defaults = await readAuditDefaults(mount({ auditCliModel: '' }));
    expect(defaults.claudeModel).toBeNull();
    expect(defaults.codexModel).toBeNull();
  });

  it('describes the fallbacks, not the owner overrides stored on the row', async () => {
    // The overrides live in `settings`; `auditDefaults` answers the different
    // question of what an inherited (null) field resolves to.
    const app = mount({ auditEngine: 'codex' });
    const patched = await app.request('/api/server-settings', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ auditEngine: 'claude', auditClaudeModel: 'claude-fable-5' }),
    });
    expect(patched.status).toBe(200);

    const res = await app.request('/api/server-settings');
    const body = await res.json() as {
      settings: { auditEngine: string; auditClaudeModel: string };
      auditDefaults: ResolvedAuditDefaults;
    };
    expect(body.settings.auditEngine).toBe('claude');
    expect(body.settings.auditClaudeModel).toBe('claude-fable-5');
    expect(body.auditDefaults.engine).toBe('codex');
    expect(body.auditDefaults.claudeModel).toBe('claude-sonnet-5-5');
  });
});
