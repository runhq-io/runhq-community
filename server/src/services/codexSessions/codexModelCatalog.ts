/**
 * The account's Codex model catalog, as the CLI itself keeps it.
 *
 * `codex` caches the models its account may use in
 * `<CODEX_HOME>/models_cache.json` — slug, display name, description, the
 * reasoning levels each takes and its own default level, and which are listed
 * vs hidden — refreshed on its own runs. Reading that (rather than typing a
 * list into the client) is the Codex counterpart of asking Claude's CLI
 * `initialize` for its models: the chip offers what the CLI would, and a new
 * model appears the moment the CLI knows it.
 *
 * `default` heads the list, as it heads Claude's ("Default (recommended)"):
 * the account's recommended model — the catalog's first, which is what
 * `codex` runs with nothing pinned (measured, codex-cli 0.174.0: no `model =`
 * → gpt-6.3-astra, priority 1) — at that model's own default reasoning level.
 * Claude Code's Default is the same thing on its side (Opus 5.5 at the model's
 * default effort, measured with a clean config, 2.1.353).
 *
 * `model =` / `model_reasoning_effort =` in `config.toml` are NOT Default: the
 * CLI writes them itself as a side effect of interactive use — `/model` in the
 * terminal's codex, a model-retirement prompt — so on a workspace they pin
 * whatever someone last picked by hand (on the dev box: a previous-generation
 * model at `low`, which every Default job then ran on, and whose `low` even
 * leaked onto jobs started on another model). A RunHQ conversation therefore
 * states its model and effort on every turn ({@link resolvedModelOf},
 * {@link defaultEffortFor}); the pick New job remembers per person is where a
 * preferred model lives.
 *
 * Read on demand — the file is small — and tolerant: an unreadable or absent
 * cache means an empty list (the chip then says the CLI has not reported
 * its models), never a throw on a chat's creation path.
 *
 * On the RunHQ pool the cache is not the catalog: Codex on a model provider of
 * its own never asks it for `/models` nor rewrites the cache (measured,
 * codex-cli 0.174.0), so the file still holds what the workspace's own
 * ChatGPT sign-in could use. The pool account's list (`codexPoolCatalog.ts`)
 * is passed in instead.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isCodexEffortLevel, type CodexEffortLevel } from '@runhq/server-protocol';
import type { ClaudeModelOption } from '../claudeSessions/sessionSettings.js';
import { accountHome } from '../../workflow/codexSession.js';

/** A catalog entry: Claude's model-option shape plus the level the model runs at when none is set. */
export interface CodexModelOption extends ClaudeModelOption {
  /** The model's own `default_reasoning_level`, when it is one it takes. */
  defaultEffort: CodexEffortLevel | null;
}

export interface CodexModelCatalog {
  /** `default` first (the recommended model), then every listed model by priority. */
  models: CodexModelOption[];
}

/** One entry of a Codex model list — `models_cache.json`'s `models`, or ChatGPT's `/models` reply, which it caches as is. */
export type CodexModelEntry = Record<string, unknown>;

interface ParsedModel {
  slug: string;
  displayName: string;
  description: string;
  levels: string[];
  defaultLevel: CodexEffortLevel | null;
  listed: boolean;
  priority: number;
}

function parseModels(entries: readonly unknown[]): ParsedModel[] {
  const out: ParsedModel[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const m = entry as CodexModelEntry;
    if (typeof m.slug !== 'string' || !m.slug) continue;
    const levels = Array.isArray(m.supported_reasoning_levels)
      ? (m.supported_reasoning_levels as Array<{ effort?: unknown }>).map((l) => l?.effort).filter((e): e is string => typeof e === 'string' && isCodexEffortLevel(e))
      : [];
    const defaultLevel = m.default_reasoning_level;
    out.push({
      slug: m.slug,
      displayName: typeof m.display_name === 'string' && m.display_name ? m.display_name : m.slug,
      description: typeof m.description === 'string' ? m.description : '',
      levels,
      defaultLevel: isCodexEffortLevel(defaultLevel) && (levels.length === 0 || levels.includes(defaultLevel)) ? defaultLevel : null,
      listed: m.visibility === 'list',
      priority: typeof m.priority === 'number' ? m.priority : Number.MAX_SAFE_INTEGER,
    });
  }
  return out.sort((a, b) => a.priority - b.priority);
}

export function codexHomeDir(): string {
  return process.env.CODEX_HOME || path.join(accountHome(), '.codex');
}

/**
 * `poolModels`: the RunHQ pool account's model list, while Codex runs on the
 * pool — it replaces the cache, which is the workspace's own account's.
 */
export function readCodexModelCatalog(home: string = codexHomeDir(), poolModels?: readonly unknown[] | null): CodexModelCatalog {
  let known: ParsedModel[] = [];
  if (poolModels) {
    known = parseModels(poolModels);
  } else {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8')) as { models?: unknown };
      if (Array.isArray(raw.models)) known = parseModels(raw.models);
    } catch {
      known = [];
    }
  }
  const listed = known.filter((m) => m.listed);

  const models: CodexModelOption[] = listed.map((m) => ({
    value: m.slug,
    resolvedModel: m.slug,
    displayName: m.displayName,
    description: m.description,
    supportsEffort: m.levels.length > 0,
    supportedEffortLevels: m.levels,
    defaultEffort: m.defaultLevel,
  }));
  const recommended = models[0];
  if (recommended) {
    models.unshift({
      ...recommended,
      value: DEFAULT_MODEL,
      displayName: 'Default',
      description: `${recommended.displayName} · ${recommended.description}`.replace(/ · $/, ''),
    });
  }
  return { models };
}

const DEFAULT_MODEL = 'default';

/** The slug a model value runs as: `default`/null → the recommended model; null while the catalog is empty. */
export function resolvedModelOf(catalog: CodexModelCatalog, model: string | null): string | null {
  const value = model ?? DEFAULT_MODEL;
  return catalog.models.find((m) => m.value === value)?.resolvedModel ?? (model && model !== DEFAULT_MODEL ? model : null);
}

/** The effort a model runs at when none is set: the model's own default level (null when the catalog does not say). */
export function defaultEffortFor(catalog: CodexModelCatalog, model: string | null): CodexEffortLevel | null {
  const slug = resolvedModelOf(catalog, model);
  return (slug ? catalog.models.find((m) => m.value === slug)?.defaultEffort : null) ?? null;
}
