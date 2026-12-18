/**
 * Settings › AI models, as data: the owner's providers, the role mapping, and
 * the add / edit form, turned into the server's shapes
 * (server/src/http/routes/modelProviders.ts). No React here.
 */
import type {
  ModelProviderInput,
  ModelProviderKind,
  ModelProviderPatch,
  ModelProviderView,
  ModelRoleMapping,
  ModelRoleTarget,
  ServerAiCapabilityIssue,
  ServerAiRole,
  ServerAiStatus,
} from '@runhq/server-protocol';

/** Every role a server model call can be for, in the order Settings lists them. */
export const SERVER_AI_ROLES = ['labeling', 'summary', 'reply', 'routing', 'screen', 'analysis'] as const satisfies readonly ServerAiRole[];

export const MODEL_PROVIDER_KINDS = ['anthropic-key', 'openai-compatible', 'gemini'] as const satisfies readonly ModelProviderKind[];

/** The kind's product name. */
export const MODEL_PROVIDER_KIND_LABELS: Record<ModelProviderKind, string> = {
  'anthropic-key': 'Anthropic',
  'openai-compatible': 'OpenAI-compatible',
  gemini: 'Google Gemini',
};

/** What the add / edit form holds. The key field is write-only: never filled from a provider. */
export interface ModelProviderForm {
  kind: ModelProviderKind;
  name: string;
  baseUrl: string;
  /** Typed here only; blank on an edit keeps the saved one. */
  apiKey: string;
  /** Model ids, one per line or comma-separated. */
  models: string;
}

export function emptyProviderForm(kind: ModelProviderKind = 'openai-compatible'): ModelProviderForm {
  return { kind, name: '', baseUrl: '', apiKey: '', models: '' };
}

/** The form for editing `provider`: its own values, and an empty key. */
export function providerFormOf(provider: ModelProviderView): ModelProviderForm {
  return {
    kind: provider.kind,
    name: provider.name,
    baseUrl: provider.baseUrl ?? '',
    apiKey: '',
    models: provider.models.map((m) => m.id).join('\n'),
  };
}

/** Model ids from the field: split on commas and lines, trimmed, each once. */
export function parseModelIds(text: string): string[] {
  const seen = new Set<string>();
  for (const part of text.split(/[\n,]/)) {
    const id = part.trim();
    if (id) seen.add(id);
  }
  return [...seen];
}

/** Why the form cannot be sent yet, or null. */
export function providerFormProblem(form: ModelProviderForm): 'name' | 'models' | null {
  if (!form.name.trim()) return 'name';
  if (parseModelIds(form.models).length === 0) return 'models';
  return null;
}

/** The POST body for a new provider. */
export function providerInputFromForm(form: ModelProviderForm): ModelProviderInput {
  const baseUrl = form.baseUrl.trim();
  const apiKey = form.apiKey.trim();
  return {
    kind: form.kind,
    name: form.name.trim(),
    baseUrl: baseUrl || null,
    ...(apiKey ? { apiKey } : {}),
    models: parseModelIds(form.models).map((id) => ({ id })),
  };
}

/**
 * The PATCH body for an edit: only what changed. A typed key replaces the
 * saved one; a blank key keeps it. A model that stays keeps what its owner
 * declared about it.
 */
export function providerPatchFromForm(form: ModelProviderForm, provider: ModelProviderView): ModelProviderPatch {
  const patch: ModelProviderPatch = {};
  const name = form.name.trim();
  if (name !== provider.name) patch.name = name;
  const baseUrl = form.baseUrl.trim() || null;
  if (baseUrl !== provider.baseUrl) patch.baseUrl = baseUrl;
  const apiKey = form.apiKey.trim();
  if (apiKey) patch.apiKey = apiKey;
  const ids = parseModelIds(form.models);
  const before = provider.models.map((m) => m.id);
  if (ids.length !== before.length || ids.some((id, i) => id !== before[i])) {
    const declared = new Map(provider.models.map((m) => [m.id, m.declared]));
    patch.models = ids.map((id) => {
      const d = declared.get(id);
      return d && Object.keys(d).length > 0 ? { id, declared: d } : { id };
    });
  }
  return patch;
}

/** A provider/model pair as one select value. */
export function targetKey(target: ModelRoleTarget): string {
  return JSON.stringify([target.providerId, target.model]);
}

export function parseTargetKey(key: string): ModelRoleTarget | null {
  if (!key) return null;
  try {
    const value: unknown = JSON.parse(key);
    if (Array.isArray(value) && value.length === 2 && typeof value[0] === 'string' && typeof value[1] === 'string') {
      return { providerId: value[0], model: value[1] };
    }
  } catch {
    // not a target
  }
  return null;
}

export interface RoleTargetOption {
  key: string;
  target: ModelRoleTarget;
  /** "Provider name · model". */
  label: string;
}

/** Every model of every provider, as what a role can be mapped to. */
export function roleTargetOptions(providers: readonly ModelProviderView[]): RoleTargetOption[] {
  return providers.flatMap((p) =>
    p.models.map((m) => {
      const target = { providerId: p.id, model: m.id };
      return { key: targetKey(target), target, label: `${p.name} · ${m.id}` };
    }),
  );
}

/** The mapping with `role` (or the default) answered by `target`; null hands it back to the built-in rule (or the default). */
export function mappingWith(mapping: ModelRoleMapping, role: ServerAiRole | 'default', target: ModelRoleTarget | null): ModelRoleMapping {
  if (role === 'default') return { default: target, roles: { ...mapping.roles } };
  const roles = { ...mapping.roles };
  if (target) roles[role] = target;
  else delete roles[role];
  return { default: mapping.default, roles };
}

/** What the server says the provider's mapped models cannot do. */
export function issuesForProvider(status: ServerAiStatus | null | undefined, providerId: string): ServerAiCapabilityIssue[] {
  return (status?.capabilityIssues ?? []).filter((i) => i.providerId === providerId);
}
