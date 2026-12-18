/**
 * The account's Codex model catalog, as the CLI itself keeps it.
 *
 * `codex` caches the models its account may use in
 * `<CODEX_HOME>/models_cache.json` — slug, display name, description, the
 * reasoning levels each takes, and which are listed vs hidden — refreshed
 * on its own runs. Reading that (rather than typing a list into the client)
 * is the Codex counterpart of asking Claude's CLI `initialize` for its
 * models: the chip offers what the CLI would, and a new model appears the
 * moment the CLI knows it. The CLI's configured default (`model =` in
 * `config.toml`) heads the list as `default`, the way Claude's list does.
 *
 * Read on demand — the file is small — and tolerant: an unreadable or absent
 * cache means an empty list (the chip then says the CLI has not reported
 * its models), never a throw on a chat's creation path.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isCodexEffortLevel, type CodexEffortLevel } from '@runhq/server-protocol';
import type { ClaudeModelOption } from '../claudeSessions/sessionSettings.js';
import { accountHome } from '../../workflow/codexSession.js';

export interface CodexModelCatalog {
  models: ClaudeModelOption[];
  /** `model =` from config.toml, when set. */
  defaultModel: string | null;
  /** `model_reasoning_effort =` from config.toml, when set. */
  defaultEffort: CodexEffortLevel | null;
}

export function codexHomeDir(): string {
  return process.env.CODEX_HOME || path.join(accountHome(), '.codex');
}

/** The top-level `key = "value"` entries of a TOML file — enough for config.toml's two model keys. */
function topLevelStrings(toml: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of toml.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) break; // a table begins; nothing after it is top-level
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"([^"]*)"/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

export function readCodexModelCatalog(home: string = codexHomeDir()): CodexModelCatalog {
  let defaultModel: string | null = null;
  let defaultEffort: CodexEffortLevel | null = null;
  try {
    const config = topLevelStrings(fs.readFileSync(path.join(home, 'config.toml'), 'utf8'));
    defaultModel = config.model || null;
    defaultEffort = isCodexEffortLevel(config.model_reasoning_effort) ? config.model_reasoning_effort : null;
  } catch {
    // No config: the CLI's own defaults apply.
  }

  let listed: Array<{ slug: string; displayName: string; description: string; levels: string[]; defaultLevel: string | null; priority: number }> = [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8')) as { models?: unknown };
    if (Array.isArray(raw.models)) {
      for (const entry of raw.models) {
        const m = entry as Record<string, unknown>;
        if (typeof m.slug !== 'string' || m.visibility !== 'list') continue;
        const levels = Array.isArray(m.supported_reasoning_levels)
          ? (m.supported_reasoning_levels as Array<{ effort?: unknown }>).map((l) => l.effort).filter((e): e is string => typeof e === 'string' && isCodexEffortLevel(e))
          : [];
        listed.push({
          slug: m.slug,
          displayName: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.slug,
          description: typeof m.description === 'string' ? m.description : '',
          levels,
          defaultLevel: typeof m.default_reasoning_level === 'string' ? m.default_reasoning_level : null,
          priority: typeof m.priority === 'number' ? m.priority : Number.MAX_SAFE_INTEGER,
        });
      }
    }
  } catch {
    listed = [];
  }
  listed.sort((a, b) => a.priority - b.priority);

  const models: ClaudeModelOption[] = listed.map((m) => ({
    value: m.slug,
    resolvedModel: m.slug,
    displayName: m.displayName,
    description: m.description,
    supportsEffort: m.levels.length > 0,
    supportedEffortLevels: m.levels,
  }));
  if (models.length > 0) {
    // What runs when no model is named: the configured one, else the CLI's
    // first choice. Named so the chip can say which that is.
    const configured = defaultModel ? listed.find((m) => m.slug === defaultModel) : undefined;
    const first = configured ?? listed[0];
    models.unshift({
      value: 'default',
      resolvedModel: first.slug,
      displayName: 'Default',
      description: `${first.displayName} · ${first.description}`.replace(/ · $/, ''),
      supportsEffort: first.levels.length > 0,
      supportedEffortLevels: first.levels,
    });
  }
  return { models, defaultModel, defaultEffort };
}

/** The effort a model runs at when none is set: the configured default when the model takes it, else the model's own. */
export function defaultEffortFor(catalog: CodexModelCatalog, model: string | null): CodexEffortLevel | null {
  const slug = model && model !== 'default' ? model : catalog.models.find((m) => m.value === 'default')?.resolvedModel ?? null;
  const option = slug ? catalog.models.find((m) => m.value === slug) : undefined;
  const levels = option?.supportedEffortLevels ?? [];
  if (catalog.defaultEffort && (levels.length === 0 || levels.includes(catalog.defaultEffort))) return catalog.defaultEffort;
  return null;
}
