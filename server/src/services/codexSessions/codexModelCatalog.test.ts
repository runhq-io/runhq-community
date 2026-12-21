import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { defaultEffortFor, readCodexModelCatalog, resolvedModelOf } from './codexModelCatalog.js';

function home(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-home-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

const cache = JSON.stringify({
  models: [
    { slug: 'gpt-5.5', display_name: 'GPT-5.5', description: 'Everyday', visibility: 'list', priority: 12, default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }] },
    { slug: 'gpt-6-astra', display_name: 'GPT-6-Astra', description: 'Most capable', visibility: 'list', priority: 1, default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }, { effort: 'nonsense' }] },
    { slug: 'codex-auto-review', display_name: 'Codex Auto Review', description: '', visibility: 'hide', priority: 43, supported_reasoning_levels: [] },
  ],
});

describe('readCodexModelCatalog', () => {
  it('lists the CLI\'s listed models by priority, headed by Default = the recommended (first) one, with the levels each takes and its own default level', () => {
    const catalog = readCodexModelCatalog(home({ 'models_cache.json': cache }));
    expect(catalog.models.map((m) => m.value)).toEqual(['default', 'gpt-6-astra', 'gpt-5.5']);
    expect(catalog.models[0]).toMatchObject({ value: 'default', resolvedModel: 'gpt-6-astra', displayName: 'Default', description: 'GPT-6-Astra · Most capable', supportedEffortLevels: ['low', 'high', 'ultra'], defaultEffort: 'low' });
    expect(catalog.models[2]).toMatchObject({ value: 'gpt-5.5', defaultEffort: 'medium' });
    // A level the API does not know is not offered.
    expect(catalog.models[1].supportedEffortLevels).toEqual(['low', 'high', 'ultra']);
    // Hidden models are not listed.
    expect(catalog.models.some((m) => m.value === 'codex-auto-review')).toBe(false);
  });

  it('config.toml\'s pinned model and effort (left by the CLI\'s own /model or a retirement prompt) are not Default', () => {
    // The dev box's case: a previous-generation model pinned at `low`.
    const catalog = readCodexModelCatalog(home({ 'models_cache.json': cache, 'config.toml': 'model = "gpt-5.5"\nmodel_reasoning_effort = "low"\n' }));
    expect(catalog.models[0]).toMatchObject({ value: 'default', resolvedModel: 'gpt-6-astra' });
    expect(defaultEffortFor(catalog, null)).toBe('low'); // gpt-6-astra's own level, not the pin's
    expect(defaultEffortFor(catalog, 'gpt-5.5')).toBe('medium');
  });

  it('without a cache the list is empty', () => {
    expect(readCodexModelCatalog(home({}))).toEqual({ models: [] });
    expect(readCodexModelCatalog(path.join(os.tmpdir(), 'no-such-codex-home'))).toEqual({ models: [] });
  });

  it('on the RunHQ pool the catalog is the pool account\'s, not the cache the workspace\'s own sign-in left', () => {
    const pool = [
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', description: 'Fast', visibility: 'list', priority: 1, default_reasoning_level: 'xhigh', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
    ];
    const catalog = readCodexModelCatalog(home({ 'models_cache.json': cache }), pool);
    expect(catalog.models.map((m) => m.value)).toEqual(['default', 'gpt-6.2-sol']);
    expect(catalog.models[0]).toMatchObject({ resolvedModel: 'gpt-6.2-sol' });
    // A default level the model does not take is no default.
    expect(catalog.models[1].defaultEffort).toBeNull();
  });

  it('resolvedModelOf / defaultEffortFor: Default → the recommended model; a pick → itself; nothing to claim while the catalog is empty', () => {
    const catalog = readCodexModelCatalog(home({ 'models_cache.json': cache }));
    expect(resolvedModelOf(catalog, null)).toBe('gpt-6-astra');
    expect(resolvedModelOf(catalog, 'default')).toBe('gpt-6-astra');
    expect(resolvedModelOf(catalog, 'gpt-5.5')).toBe('gpt-5.5');
    const empty = { models: [] };
    expect(resolvedModelOf(empty, null)).toBeNull();
    expect(resolvedModelOf(empty, 'gpt-5.5')).toBe('gpt-5.5');
    expect(defaultEffortFor(empty, null)).toBeNull();
  });
});
