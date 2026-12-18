import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import {
  ServerSettingsService,
  DEFAULT_SYSTEM_PROMPT,
  ALL_TOOL_CATEGORIES,
  getDefaultEnabledCategories,
  getServerDefaultPrompt,
} from './ServerSettingsService.js';
import { filterToolsByCategories, getToolCategory, TOOL_CATEGORIES, AGENT_TOOLS } from '@runhq/server-runtime';

describe('ServerSettingsService', () => {
  let service: ServerSettingsService;
  const serverId = 'ws_test123';

  beforeEach(() => {
    initDb({ path: ':memory:' });
    service = new ServerSettingsService(getDb());
  });

  afterEach(() => {
    closeDb();
  });

  // =========================================================================
  // Helper function tests
  // =========================================================================

  describe('getDefaultEnabledCategories', () => {
    it('should return all categories enabled except login by default', () => {
      const categories = getDefaultEnabledCategories();

      for (const cat of ALL_TOOL_CATEGORIES) {
        expect(categories[cat]).toBe(cat !== 'login');
      }
    });

    it('should include all expected categories', () => {
      const categories = getDefaultEnabledCategories();
      const keys = Object.keys(categories);

      expect(keys).toContain('terminal');
      expect(keys).toContain('ssh');
      expect(keys).toContain('user');
      expect(keys).toContain('login');
      expect(keys).toContain('monitoring');
      expect(keys).toContain('configuration');
      expect(keys).toContain('memory');
      expect(keys).toContain('files');
      expect(keys).toContain('project');
      expect(keys).toContain('operator');
      expect(keys).toContain('skills');
    });
  });

  // =========================================================================
  // Server default prompt
  // =========================================================================

  describe('server default prompt', () => {
    it('includes the two-call finish protocol (job_status then FINISH)', () => {
      const prompt = getServerDefaultPrompt();
      expect(prompt).toMatch(/job_status/);
      expect(prompt).toMatch(/FINISH/);
    });
  });

  // =========================================================================
  // get()
  // =========================================================================

  describe('get', () => {
    it('should create default settings if none exist', () => {
      const settings = service.get(serverId);

      expect(settings.id).toMatch(/^pset_/);
      expect(settings.serverId).toBe(serverId);
      expect(settings.defaultSystemPrompt).toBeNull();
      expect(settings.enabledToolCategories).toBeNull();
      expect(settings.createdAt).toBeInstanceOf(Date);
      expect(settings.updatedAt).toBeInstanceOf(Date);
    });

    it('should return existing settings', () => {
      const first = service.get(serverId);
      const second = service.get(serverId);

      expect(second.id).toBe(first.id);
      expect(second.serverId).toBe(first.serverId);
    });

    it('should create separate settings for different projects', () => {
      const settings1 = service.get('proj_a');
      const settings2 = service.get('proj_b');

      expect(settings1.id).not.toBe(settings2.id);
      expect(settings1.serverId).toBe('proj_a');
      expect(settings2.serverId).toBe('proj_b');
    });
  });

  // =========================================================================
  // update()
  // =========================================================================

  describe('update', () => {
    it('should update defaultSystemPrompt', () => {
      service.get(serverId); // Ensure settings exist

      const updated = service.update(serverId, {
        defaultSystemPrompt: 'You are a coding assistant',
      });

      expect(updated.defaultSystemPrompt).toBe('You are a coding assistant');
    });

    it('should clear defaultSystemPrompt when set to null', () => {
      service.update(serverId, { defaultSystemPrompt: 'Some prompt' });
      const updated = service.update(serverId, { defaultSystemPrompt: null });

      expect(updated.defaultSystemPrompt).toBeNull();
    });

    it('should update enabledToolCategories', () => {
      const categories = {
        terminal: false,
        ssh: true,
        user: true,
        login: true,
        monitoring: true,
        configuration: true,
        memory: true,
        tasks: true,
        files: true,
        project: true,
        operator: true,
        skills: true,
        graph: true,
      } as const;

      const updated = service.update(serverId, {
        enabledToolCategories: categories,
      });

      expect(updated.enabledToolCategories).toEqual(categories);
      expect(updated.enabledToolCategories!.terminal).toBe(false);
    });

    it('should clear enabledToolCategories when set to null', () => {
      const categories = getDefaultEnabledCategories();
      categories.ssh = false;

      service.update(serverId, { enabledToolCategories: categories });
      const updated = service.update(serverId, { enabledToolCategories: null });

      expect(updated.enabledToolCategories).toBeNull();
    });

    it('should update updatedAt timestamp', () => {
      const original = service.get(serverId);

      // Small delay to ensure timestamp difference
      const updated = service.update(serverId, { defaultSystemPrompt: 'New' });

      expect(updated.updatedAt.getTime()).toBeGreaterThanOrEqual(original.updatedAt.getTime());
    });

    it('should create settings if they do not exist', () => {
      const updated = service.update('proj_new', {
        defaultSystemPrompt: 'Created via update',
      });

      expect(updated.serverId).toBe('proj_new');
      expect(updated.defaultSystemPrompt).toBe('Created via update');
    });

    it('defaults auditEngine to null (inherit the server default)', () => {
      const settings = service.get(serverId);
      expect(settings.auditEngine).toBeNull();
      expect(settings.auditClaudeModel).toBeNull();
      expect(settings.auditClaudeThinkingEffort).toBeNull();
      expect(settings.auditCodexModel).toBeNull();
      expect(settings.auditCodexThinkingEffort).toBeNull();
    });

    it('round-trips a valid auditEngine override and persists it', () => {
      expect(service.update(serverId, { auditEngine: 'codex' }).auditEngine).toBe('codex');
      // Re-fetch: the override must survive, not silently revert.
      expect(service.get(serverId).auditEngine).toBe('codex');
      expect(service.update(serverId, { auditEngine: 'api' }).auditEngine).toBe('api');
      expect(service.update(serverId, { auditEngine: 'auto' }).auditEngine).toBe('auto');
    });

    it('clears the override back to null when asked', () => {
      service.update(serverId, { auditEngine: 'codex' });
      expect(service.update(serverId, { auditEngine: null }).auditEngine).toBeNull();
    });

    it('drops a junk auditEngine to null rather than persisting it', () => {
      // A bad PATCH must never wedge audits onto a non-existent engine.
      expect(service.update(serverId, { auditEngine: 'gpt5' as never }).auditEngine).toBeNull();
    });

    it('leaves auditEngine untouched when the key is absent from the update', () => {
      service.update(serverId, { auditEngine: 'codex' });
      // An unrelated update must not disturb the audit override.
      expect(service.update(serverId, { defaultPinnedChat: true }).auditEngine).toBe('codex');
    });

    it('round-trips CLI audit model and thinking effort overrides', () => {
      const updated = service.update(serverId, {
        auditClaudeModel: 'claude-opus-4-8',
        auditClaudeThinkingEffort: 'max',
        auditCodexModel: 'gpt-5.6-sol',
        auditCodexThinkingEffort: 'xhigh',
      });
      expect(updated.auditClaudeModel).toBe('claude-opus-4-8');
      expect(updated.auditClaudeThinkingEffort).toBe('max');
      expect(updated.auditCodexModel).toBe('gpt-5.6-sol');
      expect(updated.auditCodexThinkingEffort).toBe('xhigh');

      const refetched = service.get(serverId);
      expect(refetched.auditClaudeModel).toBe('claude-opus-4-8');
      expect(refetched.auditClaudeThinkingEffort).toBe('max');
      expect(refetched.auditCodexModel).toBe('gpt-5.6-sol');
      expect(refetched.auditCodexThinkingEffort).toBe('xhigh');
    });

    it('keeps current-generation and earlier Claude audit models alike', () => {
      for (const model of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-1', 'claude-fable-5', 'claude-opus-4-8', 'claude-sonnet-4-6'] as const) {
        expect(service.update(serverId, { auditClaudeModel: model }).auditClaudeModel).toBe(model);
        expect(service.get(serverId).auditClaudeModel).toBe(model);
      }
    });

    it('drops an unknown Claude audit model to inherit', () => {
      service.update(serverId, { auditClaudeModel: 'claude-opus-5-5' });
      const updated = service.update(serverId, { auditClaudeModel: 'claude-opus-9' as never });
      expect(updated.auditClaudeModel).toBeNull();
    });

    it('clears CLI audit overrides back to null', () => {
      service.update(serverId, {
        auditClaudeModel: 'claude-fable-5',
        auditClaudeThinkingEffort: 'high',
        auditCodexModel: 'gpt-5.5',
        auditCodexThinkingEffort: 'medium',
      });
      const updated = service.update(serverId, {
        auditClaudeModel: null,
        auditClaudeThinkingEffort: null,
        auditCodexModel: null,
        auditCodexThinkingEffort: null,
      });
      expect(updated.auditClaudeModel).toBeNull();
      expect(updated.auditClaudeThinkingEffort).toBeNull();
      expect(updated.auditCodexModel).toBeNull();
      expect(updated.auditCodexThinkingEffort).toBeNull();
    });

    it('drops junk CLI audit model and effort values to null', () => {
      const updated = service.update(serverId, {
        auditClaudeModel: 'claude-haiku-4-5' as never,
        auditClaudeThinkingEffort: 'ultra' as never,
        auditCodexModel: 'o3' as never,
        auditCodexThinkingEffort: 'max' as never,
      });
      expect(updated.auditClaudeModel).toBeNull();
      expect(updated.auditClaudeThinkingEffort).toBeNull();
      expect(updated.auditCodexModel).toBeNull();
      expect(updated.auditCodexThinkingEffort).toBeNull();
    });
  });

  // =========================================================================
  // CPU admission queue settings
  // =========================================================================

  describe('CPU queue settings', () => {
    it('defaults to disabled with a 70% threshold', () => {
      const settings = service.get(serverId);
      expect(settings.cpuQueueEnabled).toBe(false);
      expect(settings.cpuQueueThreshold).toBe(70);
      expect(service.getCpuQueueConfig(serverId)).toEqual({ enabled: false, threshold: 70 });
    });

    it('enables queuing and persists the threshold', () => {
      const updated = service.update(serverId, { cpuQueueEnabled: true, cpuQueueThreshold: 80 });
      expect(updated.cpuQueueEnabled).toBe(true);
      expect(updated.cpuQueueThreshold).toBe(80);
      expect(service.getCpuQueueConfig(serverId)).toEqual({ enabled: true, threshold: 80 });
    });

    it('clamps an out-of-range threshold into 50..95', () => {
      expect(service.update(serverId, { cpuQueueThreshold: 120 }).cpuQueueThreshold).toBe(95);
      expect(service.update(serverId, { cpuQueueThreshold: 5 }).cpuQueueThreshold).toBe(50);
    });

    it('persists cpuQueue settings after re-fetching', () => {
      service.update(serverId, { cpuQueueEnabled: true, cpuQueueThreshold: 65 });
      const refetched = service.get(serverId);
      expect(refetched.cpuQueueEnabled).toBe(true);
      expect(refetched.cpuQueueThreshold).toBe(65);
    });
  });

  // =========================================================================
  // Memory admission queue settings
  // =========================================================================

  describe('memory queue settings', () => {
    it('defaults to disabled with an 80% threshold', () => {
      const settings = service.get(serverId);
      expect(settings.memoryQueueEnabled).toBe(false);
      expect(settings.memoryQueueThreshold).toBe(80);
      expect(service.getMemoryQueueConfig(serverId)).toEqual({ enabled: false, threshold: 80 });
    });

    it('enables queuing and persists the threshold', () => {
      const updated = service.update(serverId, { memoryQueueEnabled: true, memoryQueueThreshold: 85 });
      expect(updated.memoryQueueEnabled).toBe(true);
      expect(updated.memoryQueueThreshold).toBe(85);
      expect(service.getMemoryQueueConfig(serverId)).toEqual({ enabled: true, threshold: 85 });
    });

    it('clamps an out-of-range threshold into 50..95', () => {
      expect(service.update(serverId, { memoryQueueThreshold: 120 }).memoryQueueThreshold).toBe(95);
      expect(service.update(serverId, { memoryQueueThreshold: 5 }).memoryQueueThreshold).toBe(50);
    });

    it('persists memoryQueue settings after re-fetching', () => {
      service.update(serverId, { memoryQueueEnabled: true, memoryQueueThreshold: 75 });
      const refetched = service.get(serverId);
      expect(refetched.memoryQueueEnabled).toBe(true);
      expect(refetched.memoryQueueThreshold).toBe(75);
    });

    it('is independent of the CPU queue setting', () => {
      service.update(serverId, { cpuQueueEnabled: true, cpuQueueThreshold: 60, memoryQueueEnabled: false });
      const s = service.get(serverId);
      expect(s.cpuQueueEnabled).toBe(true);
      expect(s.memoryQueueEnabled).toBe(false);
      expect(service.getMemoryQueueConfig(serverId)).toEqual({ enabled: false, threshold: 80 });
    });
  });

  // =========================================================================
  // getEffectiveSystemPrompt()
  // =========================================================================

  describe('getEffectiveSystemPrompt', () => {
    it('should return default prompt when none is set', () => {
      const prompt = service.getEffectiveSystemPrompt(serverId);

      expect(prompt).toBe(DEFAULT_SYSTEM_PROMPT);
    });

    it('should return custom prompt when set', () => {
      service.update(serverId, { defaultSystemPrompt: 'Custom prompt' });

      const prompt = service.getEffectiveSystemPrompt(serverId);

      expect(prompt).toBe('Custom prompt');
    });

    it('should return default prompt after clearing custom prompt', () => {
      service.update(serverId, { defaultSystemPrompt: 'Custom prompt' });
      service.update(serverId, { defaultSystemPrompt: null });

      const prompt = service.getEffectiveSystemPrompt(serverId);

      expect(prompt).toBe(DEFAULT_SYSTEM_PROMPT);
    });

    it('should return default for empty string prompt', () => {
      service.update(serverId, { defaultSystemPrompt: '' });

      const prompt = service.getEffectiveSystemPrompt(serverId);

      // Empty string is falsy, so defaults to DEFAULT_SYSTEM_PROMPT
      expect(prompt).toBe(DEFAULT_SYSTEM_PROMPT);
    });
  });

  // =========================================================================
  // getEffectiveToolCategories()
  // =========================================================================

  describe('getEffectiveToolCategories', () => {
    it('should return default categories when none set', () => {
      const categories = service.getEffectiveToolCategories(serverId);

      for (const cat of ALL_TOOL_CATEGORIES) {
        expect(categories[cat]).toBe(cat !== 'login');
      }
    });

    it('should return custom categories when set', () => {
      const customCategories = getDefaultEnabledCategories();
      customCategories.ssh = false;
      customCategories.terminal = false;

      service.update(serverId, { enabledToolCategories: customCategories });

      const categories = service.getEffectiveToolCategories(serverId);

      expect(categories.ssh).toBe(false);
      expect(categories.terminal).toBe(false);
      expect(categories.files).toBe(true);
    });

    it('should return default after clearing custom categories', () => {
      const customCategories = getDefaultEnabledCategories();
      customCategories.ssh = false;

      service.update(serverId, { enabledToolCategories: customCategories });
      service.update(serverId, { enabledToolCategories: null });

      const categories = service.getEffectiveToolCategories(serverId);

      expect(categories.ssh).toBe(true);
    });
  });

  // =========================================================================
  // isCategoryEnabled()
  // =========================================================================

  describe('isCategoryEnabled', () => {
    it('should return the default enabled state for all categories', () => {
      for (const cat of ALL_TOOL_CATEGORIES) {
        expect(service.isCategoryEnabled(serverId, cat)).toBe(cat !== 'login');
      }
    });

    it('should return false when category is disabled', () => {
      const categories = getDefaultEnabledCategories();
      categories.ssh = false;

      service.update(serverId, { enabledToolCategories: categories });

      expect(service.isCategoryEnabled(serverId, 'ssh')).toBe(false);
      expect(service.isCategoryEnabled(serverId, 'terminal')).toBe(true);
    });
  });
});

// =========================================================================
// Tool filtering tests (in runtime package but tested here for integration)
// =========================================================================

describe('Tool Filtering', () => {
  describe('getToolCategory', () => {
    it('should return correct category for terminal tools', () => {
      expect(getToolCategory('terminal_run')).toBe('terminal');
    });

    it('should return correct category for ssh tools', () => {
      expect(getToolCategory('ssh_connect')).toBe('ssh');
      expect(getToolCategory('ssh_run')).toBe('ssh');
    });

    it('should return undefined for unknown tools', () => {
      expect(getToolCategory('unknown_tool')).toBeUndefined();
    });
  });

  describe('filterToolsByCategories', () => {
    it('should return all tools when no filter is provided', () => {
      const filtered = filterToolsByCategories(null);

      expect(filtered).toHaveLength(AGENT_TOOLS.length);
    });

    it('should return all tools when undefined is provided', () => {
      const filtered = filterToolsByCategories(undefined);

      expect(filtered).toHaveLength(AGENT_TOOLS.length);
    });

    it('should filter out disabled categories', () => {
      const categories = { ...getDefaultEnabledCategories(), ssh: false };

      const filtered = filterToolsByCategories(categories);

      // Should not include any ssh tools
      const sshTools = filtered.filter((t) => t.name.startsWith('ssh_'));
      expect(sshTools).toHaveLength(0);

      // Should include terminal tools
      const terminalTools = filtered.filter((t) => t.name === 'terminal_run');
      expect(terminalTools.length).toBeGreaterThan(0);
    });

    it('should disable multiple categories', () => {
      const categories = { ...getDefaultEnabledCategories(), ssh: false, terminal: false };

      const filtered = filterToolsByCategories(categories);

      const sshTools = filtered.filter((t) => t.name.startsWith('ssh_'));
      const terminalTools = filtered.filter((t) => t.name === 'terminal_run');

      expect(sshTools).toHaveLength(0);
      expect(terminalTools).toHaveLength(0);
    });

    it('should include tools from categories not specified in filter', () => {
      // Only specify ssh as disabled
      const categories = { ssh: false } as Record<string, boolean>;

      const filtered = filterToolsByCategories(categories);

      // Terminal should still be included (not specified = enabled)
      const terminalTools = filtered.filter((t) => t.name === 'terminal_run');
      expect(terminalTools.length).toBeGreaterThan(0);
    });

    it('should only keep enabled categories when all others are disabled', () => {
      const categories = Object.fromEntries(
        ALL_TOOL_CATEGORIES.map((cat) => [cat, cat === 'ssh']),
      ) as Record<string, boolean>;

      const filtered = filterToolsByCategories(categories);

      // All categorized tools should be ssh tools
      const nonSshTools = filtered.filter(
        (t) => !t.name.startsWith('ssh_') && getToolCategory(t.name) !== undefined
      );
      expect(nonSshTools).toHaveLength(0);

      // Should have ssh tools
      const sshTools = filtered.filter((t) => t.name.startsWith('ssh_'));
      expect(sshTools.length).toBeGreaterThan(0);
    });
  });
});
