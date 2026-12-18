import type { ModelProviderForm } from './modelProviders';
import type { ModelProviderOutcome, ModelProviderView, ModelProvidersResponse, ModelRoleMapping } from '@runhq/server-protocol';
import { serverBridge } from '../api/bridge';
import { providerInputFromForm, providerPatchFromForm } from './modelProviders';
import { useWorkspaceResource, type WorkspaceResourceStatus } from './useWorkspaceResource';

export type ModelProvidersBusy = 'add' | 'roles' | `edit:${string}` | `test:${string}` | `remove:${string}` | `clearKey:${string}`;

export interface ModelProvidersHook {
  status: WorkspaceResourceStatus;
  /** Providers (never a key), the role mapping, and the router's state. */
  listing: ModelProvidersResponse | null;
  busy: ModelProvidersBusy | null;
  actionError: string | null;
  /** The action `actionError` is about. */
  failedAction: ModelProvidersBusy | null;
  reload(): Promise<void>;
  clearActionError(): void;
  add(form: ModelProviderForm): Promise<boolean>;
  update(provider: ModelProviderView, form: ModelProviderForm): Promise<boolean>;
  /** Forget the provider's saved key. */
  clearKey(providerId: string): Promise<boolean>;
  remove(providerId: string): Promise<boolean>;
  test(providerId: string): Promise<boolean>;
  setRoles(mapping: ModelRoleMapping): Promise<boolean>;
}

/** An add / edit / test answer, folded into the listing. */
export function applyProviderOutcome(listing: ModelProvidersResponse | null, outcome: ModelProviderOutcome): ModelProvidersResponse | null {
  if (!listing) return listing;
  const has = listing.providers.some((p) => p.id === outcome.provider.id);
  return {
    ...listing,
    providers: has ? listing.providers.map((p) => (p.id === outcome.provider.id ? outcome.provider : p)) : [...listing.providers, outcome.provider],
    status: outcome.status,
  };
}

/** Server settings › AI models: the owner's model providers and which answers each role. */
export function useModelProviders(): ModelProvidersHook {
  const api = serverBridge()?.serverAi;
  const r = useWorkspaceResource<ModelProvidersResponse, ModelProvidersBusy>(api ? () => api.list() : null, []);
  const outcome = (o: ModelProviderOutcome, current: ModelProvidersResponse | null) => applyProviderOutcome(current, o);
  const replace = (next: ModelProvidersResponse) => next;
  const need = () => {
    const a = serverBridge()?.serverAi;
    if (!a) throw new Error('This server has no AI model settings');
    return a;
  };
  return {
    status: r.status,
    listing: r.data,
    busy: r.busy,
    actionError: r.actionError,
    failedAction: r.failedAction,
    reload: r.reload,
    clearActionError: r.clearActionError,
    add: (form) => r.run('add', () => need().add(providerInputFromForm(form)), outcome),
    update: (provider, form) => r.run(`edit:${provider.id}`, () => need().update(provider.id, providerPatchFromForm(form, provider)), outcome),
    clearKey: (id) => r.run(`clearKey:${id}`, () => need().update(id, { apiKey: null }), outcome),
    remove: (id) => r.run(`remove:${id}`, () => need().remove(id), replace),
    test: (id) => r.run(`test:${id}`, () => need().test(id), outcome),
    setRoles: (mapping) => r.run('roles', () => need().setRoles(mapping), replace),
  };
}
