/**
 * What this edition adds to the shared registries — the tool catalog
 * (tools/catalog.ts), the project-settings sections (projectSettings.ts) and
 * the chat assistant's client tools (assistant.ts).
 *
 * RunHQ Community adds nothing: its tools and settings are the shared ones.
 */
import type { EditionRetiredTool, EditionToolSpec } from './tools/types.js';
import type { SettingsSectionSpec } from './projectSettings.js';
import type { AssistantToolDefinition } from './assistant.js';

export const EDITION_TOOLS = [] as const satisfies readonly EditionToolSpec[];

export const EDITION_RETIRED_TOOLS = {} as const satisfies Readonly<Record<string, EditionRetiredTool>>;

export const EDITION_SETTINGS_SECTIONS = [] as const satisfies readonly SettingsSectionSpec[];

export type EditionSettingsTarget = never;

export const EDITION_ASSISTANT_CLIENT_TOOLS: readonly AssistantToolDefinition[] = [];
