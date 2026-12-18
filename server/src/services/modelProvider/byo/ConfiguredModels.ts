/**
 * The owner's configured model providers as the server uses them: what the
 * routes edit, what the router asks "who answers this role?", and what
 * `ServerAiStatus` says a mapped model cannot do.
 *
 * What a model can do comes from three places, field by field, first wins:
 *
 *   declared   what the owner stated for it (a server that answers a probe
 *              misleadingly, a window the API does not state)
 *   probed     what its last test measured (`ByoModelProvider.probe`)
 *   the API    what the kind's API itself guarantees whatever the model:
 *              the Anthropic Messages API forces tool use on every model;
 *              Gemini's generateContent takes a responseSchema. An
 *              OpenAI-compatible endpoint guarantees nothing, so its models
 *              are unknown until tested or declared.
 *
 * Never from a model's name.
 *
 * Keys: set and cleared here, stored in the secrets store
 * ({@link AiKeyVault}), read only to build the provider that sends them to
 * the endpoint they were given for. Moving a provider to another endpoint
 * takes the key being given again (or cleared): the key must never follow an
 * edited URL to a server it was not entered for. A provider's error message
 * that quotes the key has it masked before anyone sees or logs it.
 */
import { randomBytes } from 'node:crypto';
import type {
  ModelCapabilities,
  ModelProviderKind,
  ModelProviderTestResult,
  ModelProviderView,
  ModelRoleMapping,
  ModelRoleTarget,
  ServerAiCapabilityIssue,
  ServerAiRole,
  ServerAiStatus,
} from '@runhq/server-protocol';
import { ModelCallError, type ModelCall, type ModelProvider, type ModelRole, type StructuredModelCall } from '../ModelProvider.js';
import { AnthropicKeyProvider } from './AnthropicKeyProvider.js';
import type { AiKeyVault } from './AiKeyVault.js';
import { GeminiProvider } from './GeminiProvider.js';
import { providerKeyRef, SERVER_AI_ROLES, type ModelProviderConfigStore, type StoredModel, type StoredProvider } from './ModelProviderConfigStore.js';
import { OpenAiCompatibleProvider } from './OpenAiCompatibleProvider.js';
import type { ByoModelProvider, ByoProviderOptions, ModelSettings } from './types.js';

export const MODEL_PROVIDER_KINDS: readonly ModelProviderKind[] = ['anthropic-key', 'openai-compatible', 'gemini'];

/**
 * The smallest context window each role's calls fit in. An analysis call
 * carries a repo listing, a diff or a log (the audit truncates a diff to
 * 160,000 characters, ~40k tokens); the rest carry a ticket, a message or a
 * short transcript.
 */
export const MIN_CONTEXT_TOKENS: Record<ServerAiRole, number> = {
  labeling: 8_000,
  summary: 16_000,
  reply: 8_000,
  routing: 8_000,
  screen: 8_000,
  analysis: 64_000,
};

/** How long each request of a test may take: a local model's first load is slow. */
export const DEFAULT_TEST_TIMEOUT_MS = 60_000;

const API_GUARANTEES: Record<ModelProviderKind, ModelCapabilities> = {
  'anthropic-key': { toolCalling: true, structuredOutput: ['tool'], contextTokens: null },
  gemini: { toolCalling: null, structuredOutput: ['json_schema'], contextTokens: null },
  'openai-compatible': { toolCalling: null, structuredOutput: null, contextTokens: null },
};

/** A kind's public API needs a key; an endpoint the owner names (a local server, a gateway) may not. */
const needsKey = (p: Pick<StoredProvider, 'kind' | 'baseUrl'>): boolean => p.baseUrl === null && p.kind !== 'openai-compatible';

/** A request a person made that cannot be carried out, with the HTTP status that says why. */
export class ModelProviderConfigError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
    this.name = 'ModelProviderConfigError';
  }
}

export interface ModelInput {
  id: string;
  declared?: Partial<ModelCapabilities>;
}

export interface ModelProviderInput {
  kind: ModelProviderKind;
  name: string;
  baseUrl?: string | null;
  apiKey?: string | null;
  models: ModelInput[];
}

/** `apiKey`: a string sets it, null clears it, absent keeps it. */
export interface ModelProviderPatch {
  name?: string;
  baseUrl?: string | null;
  apiKey?: string | null;
  models?: ModelInput[];
}

export interface ConfiguredModelsDeps {
  store: ModelProviderConfigStore;
  keys: Pick<AiKeyVault, 'get' | 'set' | 'delete' | 'has'>;
  /** Seam for tests: the adapter for a kind. */
  createProvider?: (kind: ModelProviderKind, options: ByoProviderOptions) => ByoModelProvider;
  fetch?: typeof fetch;
  testTimeoutMs?: number;
  now?: () => Date;
}

export function createByoProvider(kind: ModelProviderKind, options: ByoProviderOptions): ByoModelProvider {
  switch (kind) {
    case 'anthropic-key':
      return new AnthropicKeyProvider(options);
    case 'openai-compatible':
      return new OpenAiCompatibleProvider(options);
    case 'gemini':
      return new GeminiProvider(options);
  }
}

/** The capabilities the server goes by for a model of `kind`. */
export function effectiveCapabilities(kind: ModelProviderKind, model: Pick<StoredModel, 'declared' | 'probed'>): ModelCapabilities {
  const api = API_GUARANTEES[kind];
  const pick = <K extends keyof ModelCapabilities>(key: K): ModelCapabilities[K] => {
    const declared = model.declared[key];
    if (declared !== undefined && declared !== null) return declared as ModelCapabilities[K];
    const probed = model.probed?.[key];
    if (model.probed && probed !== undefined) return probed;
    return api[key];
  };
  return { toolCalling: pick('toolCalling'), structuredOutput: pick('structuredOutput'), contextTokens: pick('contextTokens') };
}

/**
 * `value` checked as an endpoint a key may be sent to: http(s), no
 * credentials, query or fragment (a key or token in the URL would be sent on
 * every request and shown on every read). Trailing slashes are dropped.
 */
export function normalizeEndpoint(value: string, what = 'Base URL'): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new ModelProviderConfigError(`${what} is not a URL.`, 400);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new ModelProviderConfigError(`${what} must be http:// or https://.`, 400);
  if (url.username || url.password) throw new ModelProviderConfigError(`${what} must not hold a user name or password: give the key in its own field.`, 400);
  if (url.search || url.hash) throw new ModelProviderConfigError(`${what} must not have a query or fragment.`, 400);
  return url.toString().replace(/\/+$/, '');
}

/** `message` with every occurrence of `secret` masked. */
export function redact(message: string, secret: string | null): string {
  if (!secret || secret.length < 4) return message;
  return message.split(secret).join('[key]');
}

const DECLARED_KEYS = ['toolCalling', 'structuredOutput', 'contextTokens'] as const;
const MODES = new Set(['json_schema', 'tool', 'json_mode']);

function cleanDeclared(declared: Partial<ModelCapabilities> | undefined): Partial<ModelCapabilities> {
  const out: Partial<ModelCapabilities> = {};
  if (!declared) return out;
  for (const key of Object.keys(declared)) {
    if (!(DECLARED_KEYS as readonly string[]).includes(key)) throw new ModelProviderConfigError(`Unknown capability "${key}".`, 400);
  }
  if (declared.toolCalling !== undefined && declared.toolCalling !== null) {
    if (typeof declared.toolCalling !== 'boolean') throw new ModelProviderConfigError('toolCalling must be true or false.', 400);
    out.toolCalling = declared.toolCalling;
  }
  if (declared.structuredOutput !== undefined && declared.structuredOutput !== null) {
    const modes = declared.structuredOutput;
    if (!Array.isArray(modes) || modes.some((m) => !MODES.has(m)) || new Set(modes).size !== modes.length) {
      throw new ModelProviderConfigError('structuredOutput must list json_schema, tool and/or json_mode, best first.', 400);
    }
    out.structuredOutput = [...modes];
  }
  if (declared.contextTokens !== undefined && declared.contextTokens !== null) {
    if (!Number.isInteger(declared.contextTokens) || declared.contextTokens <= 0) throw new ModelProviderConfigError('contextTokens must be a positive whole number.', 400);
    out.contextTokens = declared.contextTokens;
  }
  return out;
}

export class ConfiguredModels {
  private readonly adapters = new Map<string, { stamp: string; provider: ByoModelProvider }>();

  constructor(private readonly deps: ConfiguredModelsDeps) {}

  // ── Reads ──────────────────────────────────────────────────────────────

  list(): ModelProviderView[] {
    return this.deps.store.list().map((p) => this.view(p));
  }

  get(id: string): ModelProviderView {
    return this.view(this.require(id));
  }

  mapping(): ModelRoleMapping {
    return this.deps.store.mapping();
  }

  // ── Edits ──────────────────────────────────────────────────────────────

  add(input: ModelProviderInput): ModelProviderView {
    if (!MODEL_PROVIDER_KINDS.includes(input.kind)) throw new ModelProviderConfigError(`Unknown provider kind "${String(input.kind)}".`, 400);
    const baseUrl = input.baseUrl ? normalizeEndpoint(input.baseUrl) : null;
    const apiKey = this.cleanKey(input.apiKey);
    if (!apiKey && needsKey({ kind: input.kind, baseUrl })) throw new ModelProviderConfigError(`${input.kind} needs an API key.`, 400);
    const id = `mp_${randomBytes(8).toString('hex')}`;
    const models = this.cleanModels(input.models, []);
    // The key first: a row with no key behind it would read as "configured" for a moment.
    if (apiKey) this.deps.keys.set(providerKeyRef(id), apiKey);
    return this.view(this.deps.store.insert({ id, kind: input.kind, name: this.cleanName(input.name), baseUrl, models }));
  }

  update(id: string, patch: ModelProviderPatch): ModelProviderView {
    const current = this.require(id);
    const baseUrl = patch.baseUrl === undefined ? current.baseUrl : patch.baseUrl ? normalizeEndpoint(patch.baseUrl) : null;
    const ref = providerKeyRef(id);
    const hadKey = this.deps.keys.has(ref);
    if (baseUrl !== current.baseUrl && hadKey && patch.apiKey === undefined) {
      throw new ModelProviderConfigError('Moving a provider to another endpoint takes its key again: give the key (or clear it) with the new URL.', 409);
    }
    const apiKey = patch.apiKey === undefined ? undefined : this.cleanKey(patch.apiKey);
    const willHaveKey = apiKey === undefined ? hadKey : apiKey !== null;
    if (!willHaveKey && needsKey({ kind: current.kind, baseUrl })) throw new ModelProviderConfigError(`${current.kind} needs an API key.`, 400);
    const models = patch.models ? this.cleanModels(patch.models, current.models) : current.models;
    // Another endpoint, another key, or other models: what the last test said is no longer about this provider.
    const changed = baseUrl !== current.baseUrl || apiKey !== undefined;
    if (apiKey === null) this.deps.keys.delete(ref);
    else if (apiKey !== undefined) this.deps.keys.set(ref, apiKey);
    const updated = this.deps.store.update(id, {
      name: patch.name === undefined ? current.name : this.cleanName(patch.name),
      baseUrl,
      models: changed ? models.map((m) => ({ ...m, probed: null, wire: {} })) : models,
      lastTest: changed ? null : current.lastTest,
    });
    this.deps.store.dropRoutesToMissingModels(id, models.map((m) => m.id));
    return this.view(updated!);
  }

  remove(id: string): void {
    this.require(id);
    this.deps.store.delete(id);
    this.deps.keys.delete(providerKeyRef(id));
    this.adapters.delete(id);
  }

  setMapping(mapping: ModelRoleMapping): ModelRoleMapping {
    const check = (target: ModelRoleTarget | null | undefined, what: string): void => {
      if (!target) return;
      const provider = this.deps.store.get(target.providerId);
      if (!provider) throw new ModelProviderConfigError(`${what}: no provider ${target.providerId}.`, 404);
      if (!provider.models.some((m) => m.id === target.model)) throw new ModelProviderConfigError(`${what}: ${provider.name} has no model "${target.model}".`, 400);
    };
    check(mapping.default, 'default');
    for (const [role, target] of Object.entries(mapping.roles)) {
      if (!(SERVER_AI_ROLES as readonly string[]).includes(role)) throw new ModelProviderConfigError(`Unknown role "${role}".`, 400);
      check(target, role);
    }
    this.deps.store.setMapping(mapping);
    return this.deps.store.mapping();
  }

  /**
   * Test `model` (default: the provider's first): probe it, and keep what was
   * measured — the capabilities the router goes by and the result shown
   * with the provider. A provider that refuses is a failed result, not a throw.
   */
  async test(id: string, model?: string, signal?: AbortSignal): Promise<ModelProviderTestResult> {
    const provider = this.require(id);
    const target = model ?? provider.models[0]?.id;
    if (!target || !provider.models.some((m) => m.id === target)) throw new ModelProviderConfigError(`${provider.name} has no model "${target ?? ''}".`, 400);
    const now = this.deps.now ?? (() => new Date());
    const started = Date.now();
    let result: ModelProviderTestResult;
    let measured: Pick<StoredModel, 'probed' | 'wire'> | null = null;
    try {
      const probe = await this.adapter(provider).probe(target, { timeoutMs: this.deps.testTimeoutMs ?? DEFAULT_TEST_TIMEOUT_MS, ...(signal ? { signal } : {}) });
      const testedAt = now().toISOString();
      measured = { probed: { ...probe.capabilities, testedAt }, wire: probe.wire };
      result = { ok: true, model: target, testedAt, latencyMs: Date.now() - started, capabilities: probe.capabilities };
    } catch (err) {
      const key = this.deps.keys.get(providerKeyRef(id));
      result = {
        ok: false,
        model: target,
        testedAt: now().toISOString(),
        latencyMs: Date.now() - started,
        failure: err instanceof ModelCallError ? err.failure : 'failed',
        message: redact(err instanceof Error ? err.message : String(err), key),
      };
    }
    // The provider may have been edited or removed while the test ran: what was measured is written only onto the
    // same endpoint and key it was measured on (an edit of either clears the last test: `update`).
    const fresh = this.deps.store.get(id);
    if (fresh && fresh.updatedAt === provider.updatedAt) {
      this.deps.store.update(id, {
        name: fresh.name,
        baseUrl: fresh.baseUrl,
        models: measured ? fresh.models.map((m) => (m.id === target ? { ...m, ...measured } : m)) : fresh.models,
        lastTest: result,
      });
    }
    return result;
  }

  // ── What the router asks ───────────────────────────────────────────────

  /** The configured model answering `role`, bound to it; null when no configured model is mapped to it. */
  forRole(role: ModelRole): ModelProvider | null {
    const target = this.targetOf(role);
    if (!target) return null;
    const provider = this.deps.store.get(target.providerId);
    const model = provider?.models.find((m) => m.id === target.model);
    if (!provider || !model) return null;
    return this.bind(provider, model);
  }

  /** The configured part of `ServerAiStatus`. */
  status(): Pick<ServerAiStatus, 'configured' | 'roles' | 'capabilityIssues'> {
    const mapping = this.deps.store.mapping();
    const providers = new Map(this.deps.store.list().map((p) => [p.id, p]));
    const withKind = (t: ModelRoleTarget) => {
      const p = providers.get(t.providerId);
      return p ? { ...t, kind: p.kind } : null;
    };
    // Nothing configured adds nothing: the status reads exactly as on a server without configured providers.
    const out: Pick<ServerAiStatus, 'configured' | 'roles' | 'capabilityIssues'> = {};
    const issues = this.issues(mapping, providers);
    if (issues.length > 0) out.capabilityIssues = issues;
    const configured = mapping.default ? withKind(mapping.default) : null;
    if (configured) out.configured = configured;
    const roles: NonNullable<ServerAiStatus['roles']> = {};
    for (const role of SERVER_AI_ROLES) {
      const target = mapping.roles[role];
      const t = target ? withKind(target) : null;
      if (t) roles[role] = t;
    }
    if (Object.keys(roles).length > 0) out.roles = roles;
    return out;
  }

  /** Whether any configured model answers some role. */
  hasAny(): boolean {
    const m = this.deps.store.mapping();
    return m.default !== null || Object.keys(m.roles).length > 0;
  }

  // ── Internals ──────────────────────────────────────────────────────────

  private targetOf(role: ModelRole): ModelRoleTarget | null {
    const mapping = this.deps.store.mapping();
    return mapping.roles[role] ?? mapping.default;
  }

  private issues(mapping: ModelRoleMapping, providers: Map<string, StoredProvider>): ServerAiCapabilityIssue[] {
    const issues: ServerAiCapabilityIssue[] = [];
    const check = (label: ServerAiRole | 'default', target: ModelRoleTarget, covers: readonly ServerAiRole[]): void => {
      const provider = providers.get(target.providerId);
      const model = provider?.models.find((m) => m.id === target.model);
      if (!provider || !model) return;
      const say = (issue: ServerAiCapabilityIssue['issue'], message: string, role: ServerAiRole | 'default' = label): void => {
        issues.push({ role, providerId: provider.id, model: model.id, issue, message });
      };
      if (needsKey(provider) && !this.deps.keys.has(providerKeyRef(provider.id))) say('missing_key', `${provider.name} has no API key.`);
      const caps = effectiveCapabilities(provider.kind, model);
      if (caps.structuredOutput === null) say('untested', `${model.id} has not been tested: test it, or declare what it can do.`);
      else if (caps.structuredOutput.length === 0) say('no_structured_output', `${model.id} can't answer in a fixed shape, so it can't name, screen, route or analyse.`);
      if (caps.toolCalling === false) say('no_tool_calling', `${model.id} can't call tools, so it can't run agents.`);
      if (caps.contextTokens !== null) {
        const role = covers.find((r) => caps.contextTokens! < MIN_CONTEXT_TOKENS[r]);
        if (role) say('small_context', `${model.id} holds ${caps.contextTokens} tokens; ${role} needs ${MIN_CONTEXT_TOKENS[role]}.`, role);
      }
    };
    const covered = SERVER_AI_ROLES.filter((r) => !mapping.roles[r]);
    if (mapping.default && covered.length > 0) check('default', mapping.default, covered);
    for (const role of SERVER_AI_ROLES) {
      const target = mapping.roles[role];
      if (target) check(role, target, [role]);
    }
    return issues;
  }

  /** The provider and model as one {@link ModelProvider}: every call goes to `model`, refusals masked of the key. */
  private bind(provider: StoredProvider, model: StoredModel): ModelProvider {
    const adapter = this.adapter(provider);
    const key = this.deps.keys.get(providerKeyRef(provider.id));
    const missingKey = needsKey(provider) && !key;
    const caps = effectiveCapabilities(provider.kind, model);
    const guard = async <T>(call: ModelCall, ask: () => Promise<T>): Promise<T> => {
      if (missingKey) throw new ModelCallError(`${call.caller}: ${provider.name} has no API key. Add it in Settings › AI.`, 'sign_in', provider.kind);
      try {
        return await ask();
      } catch (err) {
        if (err instanceof ModelCallError) {
          const message = redact(err.message, key);
          if (message === err.message) throw err;
          throw new ModelCallError(message, err.failure, err.provider, err.upstream);
        }
        throw new ModelCallError(redact(`${call.caller}: ${err instanceof Error ? err.message : String(err)}`, key), 'failed', provider.kind);
      }
    };
    return {
      id: provider.kind,
      text: (call) => guard(call, () => adapter.text({ ...call, model: model.id })),
      structured: (call: StructuredModelCall) => guard(call, () => {
        if (caps.structuredOutput !== null && caps.structuredOutput.length === 0) {
          throw new ModelCallError(`${call.caller}: ${model.id} can't answer in a fixed shape (Settings › AI says so); map ${call.role} to another model.`, 'unsupported', provider.kind);
        }
        return adapter.structured({ ...call, model: model.id });
      }),
    };
  }

  private adapter(provider: StoredProvider): ByoModelProvider {
    const key = this.deps.keys.get(providerKeyRef(provider.id));
    // A new adapter whenever the row or the key changed: an SDK client holds its key.
    const stamp = `${provider.updatedAt}:${provider.baseUrl ?? ''}:${key ? key.length : 0}:${key ? key.slice(-4) : ''}`;
    const cached = this.adapters.get(provider.id);
    if (cached && cached.stamp === stamp) return cached.provider;
    const create = this.deps.createProvider ?? createByoProvider;
    const instance = create(provider.kind, {
      baseUrl: provider.baseUrl,
      apiKey: key,
      settingsOf: (id) => this.settingsOf(provider.id, id),
      ...(this.deps.fetch ? { fetch: this.deps.fetch } : {}),
    });
    this.adapters.set(provider.id, { stamp, provider: instance });
    return instance;
  }

  /** Read fresh: a test that just finished changes what the next call uses. */
  private settingsOf(providerId: string, modelId: string): ModelSettings | null {
    const provider = this.deps.store.get(providerId);
    const model = provider?.models.find((m) => m.id === modelId);
    if (!provider || !model) return null;
    return { capabilities: effectiveCapabilities(provider.kind, model), wire: model.wire };
  }

  private require(id: string): StoredProvider {
    const provider = this.deps.store.get(id);
    if (!provider) throw new ModelProviderConfigError(`No model provider ${id}.`, 404);
    return provider;
  }

  private view(p: StoredProvider): ModelProviderView {
    return {
      id: p.id,
      kind: p.kind,
      name: p.name,
      baseUrl: p.baseUrl,
      hasApiKey: this.deps.keys.has(providerKeyRef(p.id)),
      models: p.models.map((m) => ({ id: m.id, declared: m.declared, probed: m.probed, effective: effectiveCapabilities(p.kind, m) })),
      lastTest: p.lastTest,
      createdAt: new Date(p.createdAt).toISOString(),
      updatedAt: new Date(p.updatedAt).toISOString(),
    };
  }

  private cleanName(name: string): string {
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed || trimmed.length > 100) throw new ModelProviderConfigError('Name must be 1–100 characters.', 400);
    return trimmed;
  }

  private cleanKey(key: string | null | undefined): string | null {
    if (key === null || key === undefined) return null;
    const trimmed = key.trim();
    if (!trimmed) return null;
    if (trimmed.length > 4096 || /[\r\n]/.test(trimmed)) throw new ModelProviderConfigError('That API key is not one line of text.', 400);
    return trimmed;
  }

  /** The models as given, keeping what was measured of the ones the provider already had. */
  private cleanModels(models: ModelInput[], existing: StoredModel[]): StoredModel[] {
    if (!Array.isArray(models) || models.length === 0) throw new ModelProviderConfigError('List at least one model.', 400);
    const seen = new Set<string>();
    return models.map((m) => {
      const id = typeof m?.id === 'string' ? m.id.trim() : '';
      if (!id || id.length > 200) throw new ModelProviderConfigError('Every model needs an id of 1–200 characters.', 400);
      if (seen.has(id)) throw new ModelProviderConfigError(`Model "${id}" is listed twice.`, 400);
      seen.add(id);
      const before = existing.find((e) => e.id === id);
      return { id, declared: cleanDeclared(m.declared), probed: before?.probed ?? null, wire: before?.wire ?? {} };
    });
  }
}
