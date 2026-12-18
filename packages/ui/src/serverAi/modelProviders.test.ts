import { describe, expect, it } from 'vitest';
import type { ModelProviderView, ModelProvidersResponse, ServerAiStatus } from '@runhq/server-protocol';
import {
  emptyProviderForm,
  issuesForProvider,
  mappingWith,
  parseModelIds,
  parseTargetKey,
  providerFormOf,
  providerFormProblem,
  providerInputFromForm,
  providerPatchFromForm,
  roleTargetOptions,
  targetKey,
} from './modelProviders';
import { applyProviderOutcome } from './useModelProviders';

const provider = (over: Partial<ModelProviderView> = {}): ModelProviderView => ({
  id: 'p1',
  kind: 'openai-compatible',
  name: 'Ollama',
  baseUrl: 'http://localhost:11434/v1',
  hasApiKey: true,
  models: [
    { id: 'llama3', declared: { toolCalling: true }, probed: null, effective: { toolCalling: true, structuredOutput: null, contextTokens: null } },
    { id: 'qwen', declared: {}, probed: null, effective: { toolCalling: null, structuredOutput: null, contextTokens: null } },
  ],
  lastTest: null,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
  ...over,
});

const status = (over: Partial<ServerAiStatus> = {}): ServerAiStatus => ({ provider: null, hostedAi: null, coderSignInOwnerOnly: false, ...over });

describe('model provider form', () => {
  it('reads model ids from lines and commas, each once', () => {
    expect(parseModelIds(' llama3 \nqwen, llama3,\n\n')).toEqual(['llama3', 'qwen']);
  });

  it('needs a name and a model', () => {
    expect(providerFormProblem(emptyProviderForm())).toBe('name');
    expect(providerFormProblem({ ...emptyProviderForm(), name: 'x' })).toBe('models');
    expect(providerFormProblem({ ...emptyProviderForm(), name: 'x', models: 'm' })).toBeNull();
  });

  it('builds an add body: blank base URL is the public API, a blank key is not sent', () => {
    expect(providerInputFromForm({ kind: 'anthropic-key', name: ' Anthropic ', baseUrl: ' ', apiKey: '', models: 'claude-x' })).toEqual({
      kind: 'anthropic-key', name: 'Anthropic', baseUrl: null, models: [{ id: 'claude-x' }],
    });
    expect(providerInputFromForm({ kind: 'gemini', name: 'G', baseUrl: '', apiKey: ' k ', models: 'g' }).apiKey).toBe('k');
  });

  it('never fills the key from a provider', () => {
    const form = providerFormOf(provider());
    expect(form.apiKey).toBe('');
    expect(form.models).toBe('llama3\nqwen');
  });

  it('patches only what changed; blank key keeps, a typed one replaces', () => {
    const p = provider();
    expect(providerPatchFromForm(providerFormOf(p), p)).toEqual({});
    expect(providerPatchFromForm({ ...providerFormOf(p), name: 'Local', apiKey: 'new' }, p)).toEqual({ name: 'Local', apiKey: 'new' });
    expect(providerPatchFromForm({ ...providerFormOf(p), baseUrl: '' }, p)).toEqual({ baseUrl: null });
  });

  it('keeps a model’s declared abilities when the model list changes', () => {
    const p = provider();
    expect(providerPatchFromForm({ ...providerFormOf(p), models: 'llama3\nmistral' }, p).models).toEqual([
      { id: 'llama3', declared: { toolCalling: true } },
      { id: 'mistral' },
    ]);
  });
});

describe('role mapping', () => {
  it('offers every model of every provider, and round-trips the choice', () => {
    const opts = roleTargetOptions([provider()]);
    expect(opts.map((o) => o.label)).toEqual(['Ollama · llama3', 'Ollama · qwen']);
    expect(parseTargetKey(opts[1].key)).toEqual({ providerId: 'p1', model: 'qwen' });
    expect(parseTargetKey('')).toBeNull();
    expect(parseTargetKey('nope')).toBeNull();
    expect(targetKey({ providerId: 'a', model: 'b' })).toBe(opts[0].key.replace('p1', 'a').replace('llama3', 'b'));
  });

  it('sets and unsets a role, and the default', () => {
    const t = { providerId: 'p1', model: 'llama3' };
    const m1 = mappingWith({ default: null, roles: {} }, 'summary', t);
    expect(m1).toEqual({ default: null, roles: { summary: t } });
    expect(mappingWith(m1, 'summary', null)).toEqual({ default: null, roles: {} });
    expect(mappingWith(m1, 'default', t)).toEqual({ default: t, roles: { summary: t } });
  });

  it('lists only the issues of the provider asked about', () => {
    const s = status({
      capabilityIssues: [
        { role: 'analysis', providerId: 'p1', model: 'qwen', issue: 'untested', message: 'Test qwen' },
        { role: 'reply', providerId: 'p2', model: 'x', issue: 'missing_key', message: 'No key' },
      ],
    });
    expect(issuesForProvider(s, 'p1').map((i) => i.message)).toEqual(['Test qwen']);
    expect(issuesForProvider(null, 'p1')).toEqual([]);
  });
});

describe('applyProviderOutcome', () => {
  it('replaces an edited provider, appends a new one, and takes the new state', () => {
    const listing: ModelProvidersResponse = { providers: [provider()], mapping: { default: null, roles: {} }, status: status() };
    const edited = applyProviderOutcome(listing, { provider: provider({ name: 'Renamed' }), test: null, status: status({ provider: 'openai-compatible' }) })!;
    expect(edited.providers.map((p) => p.name)).toEqual(['Renamed']);
    expect(edited.status.provider).toBe('openai-compatible');
    const added = applyProviderOutcome(listing, { provider: provider({ id: 'p2', name: 'New' }), test: null, status: status() })!;
    expect(added.providers.map((p) => p.id)).toEqual(['p1', 'p2']);
  });
});
