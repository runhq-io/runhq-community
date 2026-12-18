import { Hono } from 'hono';
import type { RouteDeps, Variables } from './deps.js';
import { createPermissionHelpers } from './deps.js';
import type { UpdateServerSettingsInput } from '@runhq/server-protocol';
import { loadPrompt, composeSystemPrompt, getCriticalRules, getPlatformInstructions, getTerminalEfficiencyInstructions } from '@runhq/server-runtime';
import { resolveAuditDefaults } from '../../services/github/auditDefaults.js';

/**
 * The only server settings a template may carry.
 *
 * `import-template` is gated on `manage_agent`, a weaker permission than the
 * `manage_roles` that `PATCH /server-settings` requires. Forwarding a caller's
 * raw `serverSettings` object into the service would let a template writer set
 * ANY field — so the payload is narrowed, on both export and import, to the
 * template-shaped settings below.
 */
const TEMPLATE_SETTING_KEYS = [
  'defaultSystemPrompt',
  'enabledToolCategories',
  'defaultTaskUseWorktree',
  'cpuQueueEnabled',
  'cpuQueueThreshold',
  'memoryQueueEnabled',
  'memoryQueueThreshold',
  'auditEngine',
  'auditClaudeModel',
  'auditClaudeThinkingEffort',
  'auditCodexModel',
  'auditCodexThinkingEffort',
] as const satisfies readonly (keyof UpdateServerSettingsInput)[];

/** Drop every key a template isn't allowed to carry. */
function pickTemplateSettings(input: unknown): UpdateServerSettingsInput {
  if (!input || typeof input !== 'object') return {};
  const source = input as Record<string, unknown>;
  const picked: Record<string, unknown> = {};
  for (const key of TEMPLATE_SETTING_KEYS) {
    if (key in source) picked[key] = source[key];
  }
  return picked as UpdateServerSettingsInput;
}

export function createSettingsRoutes(deps: RouteDeps): Hono<{ Variables: Variables }> {
  const { serverSettingsService, agentService, channelService, config } = deps;
  const api = new Hono<{ Variables: Variables }>();
  const { requireServerPermission } = createPermissionHelpers(config, deps.roleService);

  // =========================================================================
  // Server Settings
  // =========================================================================

  // Get server settings
  api.get('/server-settings', (c) => {
    const settings = serverSettingsService.get(config.serverId);
    const effectiveSystemPrompt = serverSettingsService.getEffectiveSystemPrompt(config.serverId);
    // What each `null` PR-audit override actually falls back to on this server.
    // Sent alongside the row so the settings UI can name its "Server default"
    // options instead of leaving the owner to guess which engine/model an
    // inherited setting will run.
    const auditDefaults = resolveAuditDefaults(config);
    return c.json({ success: true, settings, effectiveSystemPrompt, auditDefaults });
  });

  // =========================================================================
  // Prompts (admin view/edit of system prompts)
  // =========================================================================

  // Get prompt files and effective prompt
  api.get('/prompts', (c) => {
    const denied = requireServerPermission(c, 'manage_roles');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const settings = serverSettingsService.get(config.serverId);
    const basePrompt = loadPrompt('system');
    const effectivePrompt = serverSettingsService.getEffectiveSystemPrompt(config.serverId);
    const dynamicParts = {
      criticalRules: getCriticalRules(),
      platformInstructions: getPlatformInstructions(),
      terminalEfficiency: getTerminalEfficiencyInstructions(),
    };

    return c.json({
      success: true,
      prompts: {
        // The raw system.md file from runtime
        baseSystemPrompt: basePrompt,
        // The custom override (null = using base)
        customSystemPrompt: settings.defaultSystemPrompt,
        // The fully composed prompt agents actually receive (base/custom + dynamic parts)
        effectivePrompt,
        // Dynamic parts appended automatically
        dynamicParts,
      },
    });
  });

  // Update the custom system prompt override
  api.patch('/prompts', async (c) => {
    const denied = requireServerPermission(c, 'manage_roles');
    if (denied) return c.json({ success: false, error: denied }, 403);

    try {
      const body = await c.req.json() as { customSystemPrompt: string | null };
      const customPrompt = body.customSystemPrompt;

      // null or empty string = reset to default
      const settings = serverSettingsService.update(config.serverId, {
        defaultSystemPrompt: customPrompt || null,
      });

      const effectivePrompt = serverSettingsService.getEffectiveSystemPrompt(config.serverId);

      return c.json({ success: true, settings, effectivePrompt });
    } catch (error) {
      return c.json({ success: false, error: String(error) }, 400);
    }
  });

  // Update server settings (requires manage_project or owner)
  api.patch('/server-settings', async (c) => {
    const denied = requireServerPermission(c, 'manage_roles');
    if (denied) {
      console.log(`[HTTP] PATCH /server-settings DENIED: userId=${c.get('userId')}, isOwner=${c.get('isOwner')}`);
      return c.json({ success: false, error: denied }, 403);
    }

    try {
      const body = await c.req.json() as UpdateServerSettingsInput;
      console.log(`[HTTP] PATCH /server-settings: serverId=${config.serverId}, body=`, JSON.stringify(body));
      // The job agent must name one of this workspace's agents — a typo'd or
      // foreign id would otherwise hide every agent picker behind an agent
      // that can't run anything.
      const jobAgentId = typeof body.defaultJobAgentId === 'string' ? body.defaultJobAgentId.trim() : '';
      if (jobAgentId && !deps.agentEntityService?.get(jobAgentId)) {
        return c.json({ success: false, error: 'That agent does not exist' }, 400);
      }
      const settings = serverSettingsService.update(config.serverId, body);
      deps.eventBus?.emit('server-settings:change', settings);
      return c.json({ success: true, settings });
    } catch (error) {
      return c.json({ success: false, error: String(error) }, 400);
    }
  });

  // =========================================================================
  // Template Export/Import (for server templates)
  // =========================================================================

  api.get('/export-template', (c) => {
    const denied = requireServerPermission(c, 'manage_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);

    const categories = agentService.listCategories(config.serverId);
    const agents = agentService.list({ serverId: config.serverId });
    const channels = channelService.list(config.serverId);
    const settings = serverSettingsService.get(config.serverId);

    return c.json({
      success: true,
      data: {
        categories: categories.map(cat => ({
          _templateId: cat.id,
          name: cat.name,
          sortOrder: cat.sortOrder,
        })),
        agents: agents.map(a => ({
          name: a.name,
          jobTitle: a.jobTitle,
          systemPrompt: a.systemPrompt,
          model: a.model,
          config: a.config,
          character: a.character,
          objective: a.objective,
          executionType: a.executionType,
          capabilities: a.capabilities,
          categoryId: a.categoryId,
          runtime: a.runtime,
          sortOrder: a.sortOrder,
        })),
        channels: channels.map(ch => ({
          name: ch.name,
          description: ch.description,
          enabledFeatures: ch.enabledFeatures,
          previewUrl: ch.previewUrl,
          isPrivate: ch.isPrivate,
          categoryId: ch.categoryId,
          agentConfig: ch.agentConfig,
          sortOrder: ch.sortOrder,
        })),
        serverSettings: settings ? pickTemplateSettings(settings) : null,
      },
    });
  });

  api.post('/import-template', async (c) => {
    const denied = requireServerPermission(c, 'manage_agent');
    if (denied) return c.json({ success: false, error: denied }, 403);

    try {
      const { categories, agents, channels, serverSettings } = await c.req.json();
      const userId = c.get('userId');

      // 1. Create categories, build old->new ID map
      const categoryMap = new Map<string, string>();
      for (const cat of categories || []) {
        const created = agentService.createCategory({
          serverId: config.serverId,
          name: cat.name,
          sortOrder: cat.sortOrder ?? 0,
        });
        if (cat._templateId) {
          categoryMap.set(cat._templateId, created.id);
        }
      }

      // 2. Create agents with remapped categoryId
      for (const agent of agents || []) {
        agentService.create({
          serverId: config.serverId,
          name: agent.name,
          jobTitle: agent.jobTitle,
          systemPrompt: agent.systemPrompt,
          model: agent.model,
          config: agent.config,
          character: agent.character,
          objective: agent.objective,
          executionType: agent.executionType,
          capabilities: agent.capabilities,
          categoryId: agent.categoryId ? categoryMap.get(agent.categoryId) ?? undefined : undefined,
          runtime: agent.runtime,
        }, userId ?? undefined);
      }

      // 3. Create channels with remapped categoryId
      for (const ch of channels || []) {
        channelService.create({
          serverId: config.serverId,
          name: ch.name,
          description: ch.description,
          enabledFeatures: ch.enabledFeatures,
          previewUrl: ch.previewUrl,
          isPrivate: ch.isPrivate,
          categoryId: ch.categoryId ? categoryMap.get(ch.categoryId) ?? undefined : undefined,
          agentConfig: ch.agentConfig,
        }, userId ?? undefined);
      }

      // 4. Apply server settings — narrowed to the template-shaped fields, so a
      // `manage_agent` holder can't reach settings gated on `manage_roles`.
      if (serverSettings) {
        const templateSettings = pickTemplateSettings(serverSettings);
        if (Object.keys(templateSettings).length > 0) {
          serverSettingsService.update(config.serverId, templateSettings);
        }
      }

      return c.json({ success: true });
    } catch (error) {
      console.error('[HTTP] import-template error:', error);
      return c.json({ success: false, error: String(error) }, 500);
    }
  });

  // Get session token expiry (proxied to cloud API)
  api.get('/session-settings', async (c) => {
    if (!config.cloudApiUrl || !config.serverToken) {
      return c.json({ success: true, sessionTokenExpirySeconds: 86400 });
    }

    try {
      const res = await fetch(`${config.cloudApiUrl}/api/servers/${config.serverId}/session-settings`, {
        headers: { 'X-Server-Token': config.serverToken },
      });
      const data = await res.json() as { sessionTokenExpirySeconds?: number };
      return c.json({ success: true, sessionTokenExpirySeconds: data.sessionTokenExpirySeconds ?? 86400 });
    } catch {
      return c.json({ success: true, sessionTokenExpirySeconds: 86400 });
    }
  });

  // Update session token expiry (proxied to cloud API)
  api.patch('/session-settings', async (c) => {
    const denied = requireServerPermission(c, 'manage_roles');
    if (denied) {
      return c.json({ success: false, error: denied }, 403);
    }

    if (!config.cloudApiUrl || !config.serverToken) {
      return c.json({ success: false, error: 'Cloud API not configured' }, 501);
    }

    try {
      const body = await c.req.json() as { sessionTokenExpirySeconds?: number };
      const res = await fetch(`${config.cloudApiUrl}/api/servers/${config.serverId}/session-settings`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Server-Token': config.serverToken,
        },
        body: JSON.stringify(body),
      });

      const data = await res.json() as { success?: boolean; sessionTokenExpirySeconds?: number; error?: string };
      if (!res.ok) {
        return c.json({ success: false, error: data.error || `Cloud API error: ${res.status}` }, res.status as any);
      }

      return c.json({ success: true, sessionTokenExpirySeconds: data.sessionTokenExpirySeconds });
    } catch (error) {
      console.error('[Settings] Session settings proxy failed:', error);
      return c.json({ success: false, error: 'Failed to update session settings: cloud API unavailable' }, 502);
    }
  });

  return api;
}
