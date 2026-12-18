import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { defaultEffortFor, readCodexModelCatalog } from './codexModelCatalog.js';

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
  it('lists the CLI\'s listed models by priority, headed by the configured default, with the effort levels each takes', () => {
    const dir = home({ 'models_cache.json': cache, 'config.toml': 'model = "gpt-5.5"\nmodel_reasoning_effort = "high"\n\n[projects."/x"]\ntrust_level = "trusted"\n' });
    const catalog = readCodexModelCatalog(dir);
    expect(catalog.defaultModel).toBe('gpt-5.5');
    expect(catalog.defaultEffort).toBe('high');
    expect(catalog.models.map((m) => m.value)).toEqual(['default', 'gpt-6-astra', 'gpt-5.5']);
    expect(catalog.models[0]).toMatchObject({ value: 'default', resolvedModel: 'gpt-5.5', displayName: 'Default', description: 'GPT-5.5 · Everyday', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh'] });
    // A level the API does not know is not offered.
    expect(catalog.models[1].supportedEffortLevels).toEqual(['low', 'high', 'ultra']);
    // Hidden models are not listed.
    expect(catalog.models.some((m) => m.value === 'codex-auto-review')).toBe(false);
  });

  it('without a configured model the CLI\'s first choice is the default; without a cache the list is empty', () => {
    const catalog = readCodexModelCatalog(home({ 'models_cache.json': cache }));
    expect(catalog.models[0]).toMatchObject({ value: 'default', resolvedModel: 'gpt-6-astra' });
    expect(catalog.defaultEffort).toBeNull();
    expect(readCodexModelCatalog(home({}))).toEqual({ models: [], defaultModel: null, defaultEffort: null });
    expect(readCodexModelCatalog(path.join(os.tmpdir(), 'no-such-codex-home'))).toEqual({ models: [], defaultModel: null, defaultEffort: null });
  });

  it('defaultEffortFor: the configured effort when the model takes it, else nothing to claim', () => {
    const catalog = readCodexModelCatalog(home({ 'models_cache.json': cache, 'config.toml': 'model_reasoning_effort = "medium"\n' }));
    // No configured model → the default is the CLI's first choice, gpt-6-astra, which does not take 'medium'.
    expect(defaultEffortFor(catalog, null)).toBeNull();
    expect(defaultEffortFor(catalog, 'gpt-5.5')).toBe('medium');
  });
});
