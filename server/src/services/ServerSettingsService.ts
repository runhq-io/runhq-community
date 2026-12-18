import { eq } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';
import type {
  ServerSettings,
  UpdateServerSettingsInput,
  ToolCategory,
  AuditEngineKind,
  AuditClaudeModel,
  AuditClaudeThinkingEffort,
  AuditCodexModel,
  AuditCodexThinkingEffort,
  ClaudeAccountsSettings,
} from '@runhq/server-protocol';
import { AUDIT_CLAUDE_MODELS, AUDIT_ENGINE_KINDS, clampClaudeAutoSwitchThreshold, TEAM_BROWSER_APPROVALS, type TeamBrowserApprovals } from '@runhq/server-protocol';
import type { DrizzleDb } from '../db/index.js';
import { serverSettings, type ServerSettingsRow } from '../db/schema.js';
import { getDefaultSystemPrompt } from '@runhq/server-runtime';

/**
 * Get the default system prompt for agents.
 * This loads fresh each time to ensure prompts are always current.
 */
export function getServerDefaultPrompt(): string {
  const prompt = getDefaultSystemPrompt();
  console.log(`[ServerSettingsService] getServerDefaultPrompt() returned ${prompt.length} chars`);
  return prompt;
}

// Keep this for backwards compatibility but it's now a function call
export const DEFAULT_SYSTEM_PROMPT = getServerDefaultPrompt();

/**
 * All tool categories - used for default enabled state
 */
export const ALL_TOOL_CATEGORIES: ToolCategory[] = [
  'terminal',
  'ssh',
  'user',
  'login',
  'monitoring',
  'configuration',
  'memory',
  'tasks',
  'files',
  'project',
  'operator',
  'skills',
  'graph',
];

/**
 * Get default enabled tool categories (all enabled)
 */
export function getDefaultEnabledCategories(): Record<ToolCategory, boolean> {
  const categories: Record<string, boolean> = {};
  for (const cat of ALL_TOOL_CATEGORIES) {
    categories[cat] = cat !== 'login';
  }
  return categories as Record<ToolCategory, boolean>;
}

/** CPU admission-queue defaults and clamp bounds. */
export const DEFAULT_CPU_QUEUE_THRESHOLD = 70;
export const MIN_CPU_QUEUE_THRESHOLD = 50;
export const MAX_CPU_QUEUE_THRESHOLD = 95;

/** Clamp a requested CPU threshold into the supported range. */
export function clampCpuQueueThreshold(value: number | null | undefined): number {
  const n = Number.isFinite(value as number) ? Math.round(value as number) : DEFAULT_CPU_QUEUE_THRESHOLD;
  return Math.min(MAX_CPU_QUEUE_THRESHOLD, Math.max(MIN_CPU_QUEUE_THRESHOLD, n));
}

/** Memory admission-queue defaults and clamp bounds (memory runs higher steady-state → default 80). */
export const DEFAULT_MEMORY_QUEUE_THRESHOLD = 80;
export const MIN_MEMORY_QUEUE_THRESHOLD = 50;
export const MAX_MEMORY_QUEUE_THRESHOLD = 95;

/** Clamp a requested memory threshold into the supported range. */
export function clampMemoryQueueThreshold(value: number | null | undefined): number {
  const n = Number.isFinite(value as number) ? Math.round(value as number) : DEFAULT_MEMORY_QUEUE_THRESHOLD;
  return Math.min(MAX_MEMORY_QUEUE_THRESHOLD, Math.max(MIN_MEMORY_QUEUE_THRESHOLD, n));
}

const AUDIT_CLAUDE_THINKING_EFFORTS: readonly AuditClaudeThinkingEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const AUDIT_CODEX_MODELS: readonly AuditCodexModel[] = ['gpt-5.5', 'gpt-5.6-sol'];
const AUDIT_CODEX_THINKING_EFFORTS: readonly AuditCodexThinkingEffort[] = ['low', 'medium', 'high', 'xhigh'];

/**
 * Coerce an incoming audit-engine value to a stored one. A recognized kind is
 * kept; anything else — including an explicit request to clear the override —
 * becomes `null`, which the resolver reads as "inherit RUNHQ_AUDIT_ENGINE". A
 * junk value is dropped to null rather than persisted, so a bad PATCH can never
 * wedge audits onto a non-existent engine.
 */
function normalizeAuditEngine(value: unknown): AuditEngineKind | null {
  return (AUDIT_ENGINE_KINDS as readonly unknown[]).includes(value) ? (value as AuditEngineKind) : null;
}

function normalizeOption<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return allowed.includes(value as T) ? (value as T) : null;
}

export class ServerSettingsService {
  constructor(private db: DrizzleDb) {}

  /**
   * Convert database row to API type
   */
  private toServerSettings(row: ServerSettingsRow): ServerSettings {
    let enabledToolCategories: Record<ToolCategory, boolean> | null = null;
    if (row.enabledToolCategories) {
      try {
        enabledToolCategories = JSON.parse(row.enabledToolCategories);
      } catch {
        enabledToolCategories = null;
      }
    }

    return {
      id: row.id,
      serverId: row.serverId,
      defaultSystemPrompt: row.defaultSystemPrompt,
      enabledToolCategories,
      logChannelId: row.logChannelId ?? null,
      defaultPinnedChat: row.defaultPinnedChat ?? false,
      defaultTaskUseWorktree: row.defaultTaskUseWorktree ?? true,
      defaultJobAgentId: row.defaultJobAgentId ?? null,
      cpuQueueEnabled: row.cpuQueueEnabled ?? false,
      cpuQueueThreshold: row.cpuQueueThreshold ?? DEFAULT_CPU_QUEUE_THRESHOLD,
      isolateJobs: row.isolateJobs ?? false,
      teamBrowser: row.teamBrowser ?? false,
      teamBrowserApprovals: (TEAM_BROWSER_APPROVALS as readonly string[]).includes(row.teamBrowserApprovals ?? '') ? row.teamBrowserApprovals as TeamBrowserApprovals : 'what-matters',
      memoryQueueEnabled: row.memoryQueueEnabled ?? false,
      memoryQueueThreshold: row.memoryQueueThreshold ?? DEFAULT_MEMORY_QUEUE_THRESHOLD,
      auditEngine: normalizeAuditEngine(row.auditEngine),
      auditClaudeModel: normalizeOption(row.auditClaudeModel, AUDIT_CLAUDE_MODELS),
      auditClaudeThinkingEffort: normalizeOption(row.auditClaudeThinkingEffort, AUDIT_CLAUDE_THINKING_EFFORTS),
      auditCodexModel: normalizeOption(row.auditCodexModel, AUDIT_CODEX_MODELS),
      auditCodexThinkingEffort: normalizeOption(row.auditCodexThinkingEffort, AUDIT_CODEX_THINKING_EFFORTS),
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /**
   * Get server settings by server ID
   * Creates default settings if they don't exist
   */
  get(serverId: string): ServerSettings {
    const row = this.db
      .select()
      .from(serverSettings)
      .where(eq(serverSettings.serverId, serverId))
      .get();

    if (row) {
      return this.toServerSettings(row);
    }

    // Create default settings
    return this.create(serverId);
  }

  /**
   * Create default server settings
   */
  private create(serverId: string): ServerSettings {
    const now = new Date();
    const id = ids.serverSettings();

    this.db.insert(serverSettings).values({
      id,
      serverId,
      defaultSystemPrompt: null, // Will use DEFAULT_SYSTEM_PROMPT when null
      enabledToolCategories: null, // null = all enabled
      createdAt: now,
      updatedAt: now,
    }).run();

    const row = this.db
      .select()
      .from(serverSettings)
      .where(eq(serverSettings.id, id))
      .get();

    return this.toServerSettings(row!);
  }

  /**
   * Update server settings
   */
  update(serverId: string, input: UpdateServerSettingsInput): ServerSettings {
    // Ensure settings exist
    this.get(serverId);

    const updates: Partial<{
      defaultSystemPrompt: string | null;
      enabledToolCategories: string | null;
      logChannelId: string | null;
      defaultPinnedChat: boolean;
      defaultTaskUseWorktree: boolean;
      defaultJobAgentId: string | null;
      cpuQueueEnabled: boolean;
      cpuQueueThreshold: number;
      isolateJobs: boolean;
      teamBrowser: boolean;
      teamBrowserApprovals: string;
      memoryQueueEnabled: boolean;
      memoryQueueThreshold: number;
      auditEngine: AuditEngineKind | null;
      auditClaudeModel: AuditClaudeModel | null;
      auditClaudeThinkingEffort: AuditClaudeThinkingEffort | null;
      auditCodexModel: AuditCodexModel | null;
      auditCodexThinkingEffort: AuditCodexThinkingEffort | null;
      updatedAt: Date;
    }> = {
      updatedAt: new Date(),
    };

    if ('defaultSystemPrompt' in input) {
      updates.defaultSystemPrompt = input.defaultSystemPrompt ?? null;
    }

    if ('enabledToolCategories' in input) {
      updates.enabledToolCategories = input.enabledToolCategories
        ? JSON.stringify(input.enabledToolCategories)
        : null;
    }

    if ('logChannelId' in input) {
      updates.logChannelId = input.logChannelId ?? null;
    }

    if ('defaultPinnedChat' in input) {
      updates.defaultPinnedChat = input.defaultPinnedChat ?? false;
    }

    if ('defaultTaskUseWorktree' in input) {
      updates.defaultTaskUseWorktree = input.defaultTaskUseWorktree ?? true;
    }

    if ('defaultJobAgentId' in input) {
      updates.defaultJobAgentId = input.defaultJobAgentId?.trim() || null;
    }

    if ('cpuQueueEnabled' in input) {
      updates.cpuQueueEnabled = input.cpuQueueEnabled ?? false;
    }

    if ('teamBrowser' in input) {
      updates.teamBrowser = input.teamBrowser ?? false;
    }
    if ('teamBrowserApprovals' in input) {
      const v = input.teamBrowserApprovals;
      if (!v || !(TEAM_BROWSER_APPROVALS as readonly string[]).includes(v)) throw new Error(`teamBrowserApprovals must be one of: ${TEAM_BROWSER_APPROVALS.join(', ')}`);
      updates.teamBrowserApprovals = v;
    }
    if ('isolateJobs' in input) {
      updates.isolateJobs = input.isolateJobs ?? false;
    }

    if ('cpuQueueThreshold' in input) {
      updates.cpuQueueThreshold = clampCpuQueueThreshold(input.cpuQueueThreshold);
    }

    if ('memoryQueueEnabled' in input) {
      updates.memoryQueueEnabled = input.memoryQueueEnabled ?? false;
    }

    if ('memoryQueueThreshold' in input) {
      updates.memoryQueueThreshold = clampMemoryQueueThreshold(input.memoryQueueThreshold);
    }

    if ('auditEngine' in input) {
      // normalizeAuditEngine maps an unknown value (or an explicit clear) to null,
      // which the resolver reads as "inherit the server default".
      updates.auditEngine = normalizeAuditEngine(input.auditEngine);
    }

    if ('auditClaudeModel' in input) {
      updates.auditClaudeModel = normalizeOption(input.auditClaudeModel, AUDIT_CLAUDE_MODELS);
    }

    if ('auditClaudeThinkingEffort' in input) {
      updates.auditClaudeThinkingEffort = normalizeOption(input.auditClaudeThinkingEffort, AUDIT_CLAUDE_THINKING_EFFORTS);
    }

    if ('auditCodexModel' in input) {
      updates.auditCodexModel = normalizeOption(input.auditCodexModel, AUDIT_CODEX_MODELS);
    }

    if ('auditCodexThinkingEffort' in input) {
      updates.auditCodexThinkingEffort = normalizeOption(input.auditCodexThinkingEffort, AUDIT_CODEX_THINKING_EFFORTS);
    }

    this.db
      .update(serverSettings)
      .set(updates)
      .where(eq(serverSettings.serverId, serverId))
      .run();

    return this.get(serverId);
  }

  /**
   * Get the effective system prompt for an agent
   * Falls back to default if not set
   */
  getEffectiveSystemPrompt(serverId: string): string {
    const settings = this.get(serverId);
    // Load fresh default each time to ensure we get the latest
    return settings.defaultSystemPrompt || getServerDefaultPrompt();
  }

  /**
   * Get the effective enabled tool categories
   * Returns all categories enabled if not set
   */
  getEffectiveToolCategories(serverId: string): Record<ToolCategory, boolean> {
    const settings = this.get(serverId);
    return settings.enabledToolCategories || getDefaultEnabledCategories();
  }

  /**
   * Check if a specific tool category is enabled
   */
  isCategoryEnabled(serverId: string, category: ToolCategory): boolean {
    const categories = this.getEffectiveToolCategories(serverId);
    // Default to enabled if not specified
    return categories[category] !== false;
  }

  /**
   * Server-wide default for the task "Run on an isolated branch" checkbox.
   * When false, new tasks start with the checkbox off and the AI assignment
   * suggestion stops proposing a worktree — only an explicit human check
   * enables one. Servers that never configured it get `true`.
   */
  getDefaultTaskUseWorktree(serverId: string): boolean {
    return this.get(serverId).defaultTaskUseWorktree ?? true;
  }

  /**
   * The stored id of the agent every job runs on, or null when jobs pick their
   * agent. The id is not checked against the agents table here — resolve it
   * with `resolveDefaultJobAgent`, which reads a deleted agent as unset.
   */
  getDefaultJobAgentId(serverId: string): string | null {
    return this.get(serverId).defaultJobAgentId ?? null;
  }

  /**
   * CPU admission-queue configuration for this server. When `enabled` is false
   * the admission controller is a pass-through (jobs start immediately). The
   * threshold is always returned clamped into the supported range.
   */
  getCpuQueueConfig(serverId: string): { enabled: boolean; threshold: number } {
    const settings = this.get(serverId);
    return {
      enabled: settings.cpuQueueEnabled ?? false,
      threshold: clampCpuQueueThreshold(settings.cpuQueueThreshold),
    };
  }

  /**
   * Memory admission-queue configuration for this server. Mirrors
   * {@link getCpuQueueConfig}; when `enabled` is false the memory gate is a
   * pass-through. The threshold is always returned clamped.
   */
  getMemoryQueueConfig(serverId: string): { enabled: boolean; threshold: number } {
    const settings = this.get(serverId);
    return {
      enabled: settings.memoryQueueEnabled ?? false,
      threshold: clampMemoryQueueThreshold(settings.memoryQueueThreshold),
    };
  }

  /**
   * The Claude account pool's switching rule. Kept off the general
   * `ServerSettings` shape: it is read and written only by the pool's own
   * routes, under the same gate as the accounts themselves.
   */
  getClaudeAccountsSettings(serverId: string): ClaudeAccountsSettings {
    this.get(serverId);
    const row = this.db.select().from(serverSettings).where(eq(serverSettings.serverId, serverId)).get()!;
    return {
      autoSwitch: row.claudeAutoSwitch ?? true,
      thresholdPercent: clampClaudeAutoSwitchThreshold(row.claudeAutoSwitchThreshold),
    };
  }

  updateClaudeAccountsSettings(serverId: string, input: Partial<ClaudeAccountsSettings>): ClaudeAccountsSettings {
    this.get(serverId);
    const updates: Partial<{ claudeAutoSwitch: boolean; claudeAutoSwitchThreshold: number; updatedAt: Date }> = { updatedAt: new Date() };
    if (typeof input.autoSwitch === 'boolean') updates.claudeAutoSwitch = input.autoSwitch;
    if ('thresholdPercent' in input) updates.claudeAutoSwitchThreshold = clampClaudeAutoSwitchThreshold(input.thresholdPercent);
    this.db.update(serverSettings).set(updates).where(eq(serverSettings.serverId, serverId)).run();
    return this.getClaudeAccountsSettings(serverId);
  }
}
