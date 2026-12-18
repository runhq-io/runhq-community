/**
 * The configured model providers and the role mapping, as rows
 * (`model_providers`, `model_role_routes`: db/index.ts). Persistence only —
 * validation, keys and probing are `ConfiguredModels`'.
 *
 * A provider row never holds its key: the key is in the secrets store under
 * {@link providerKeyRef}. Deleting a provider deletes the role routes that
 * pointed at it in the same transaction, so no role is left naming a provider
 * that is gone.
 */
import type { Database } from 'better-sqlite3';
import type {
  ModelCapabilities,
  ModelProviderKind,
  ModelProviderTestResult,
  ModelRoleMapping,
  ModelRoleTarget,
  ServerAiRole,
} from '@runhq/server-protocol';
import type { WireHints } from './types.js';

export const SERVER_AI_ROLES: readonly ServerAiRole[] = ['labeling', 'summary', 'reply', 'routing', 'screen', 'analysis'];

export interface StoredModel {
  id: string;
  declared: Partial<ModelCapabilities>;
  probed: (ModelCapabilities & { testedAt: string }) | null;
  wire: WireHints;
}

export interface StoredProvider {
  id: string;
  kind: ModelProviderKind;
  name: string;
  baseUrl: string | null;
  models: StoredModel[];
  lastTest: ModelProviderTestResult | null;
  createdAt: number;
  updatedAt: number;
}

interface ProviderRaw {
  id: string;
  kind: string;
  name: string;
  base_url: string | null;
  models_json: string;
  last_test_json: string | null;
  created_at: number;
  updated_at: number;
}

/** The secrets-store name of a provider's key. Provider ids are generated (`mp_<hex>`), so this is always a valid name. */
export function providerKeyRef(providerId: string): string {
  return `MODEL_PROVIDER_${providerId.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

const parse = <T>(json: string | null, fallback: T): T => {
  if (!json) return fallback;
  try {
    return JSON.parse(json) as T;
  } catch {
    return fallback;
  }
};

const toProvider = (r: ProviderRaw): StoredProvider => ({
  id: r.id,
  kind: r.kind as ModelProviderKind,
  name: r.name,
  baseUrl: r.base_url,
  models: parse<StoredModel[]>(r.models_json, []),
  lastTest: parse<ModelProviderTestResult | null>(r.last_test_json, null),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export class ModelProviderConfigStore {
  constructor(
    private readonly sqlite: Database,
    private readonly serverId: string,
    private readonly now: () => number = Date.now,
  ) {}

  list(): StoredProvider[] {
    return (this.sqlite.prepare('SELECT * FROM model_providers WHERE server_id = ? ORDER BY created_at, id').all(this.serverId) as ProviderRaw[]).map(toProvider);
  }

  get(id: string): StoredProvider | null {
    const r = this.sqlite.prepare('SELECT * FROM model_providers WHERE server_id = ? AND id = ?').get(this.serverId, id) as ProviderRaw | undefined;
    return r ? toProvider(r) : null;
  }

  insert(p: Omit<StoredProvider, 'createdAt' | 'updatedAt' | 'lastTest'>): StoredProvider {
    const at = this.now();
    this.sqlite
      .prepare('INSERT INTO model_providers (id, server_id, kind, name, base_url, models_json, last_test_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)')
      .run(p.id, this.serverId, p.kind, p.name, p.baseUrl, JSON.stringify(p.models), at, at);
    return this.get(p.id)!;
  }

  /** Replace the editable fields; the models list is replaced whole. */
  update(id: string, p: Pick<StoredProvider, 'name' | 'baseUrl' | 'models' | 'lastTest'>): StoredProvider | null {
    const res = this.sqlite
      .prepare('UPDATE model_providers SET name = ?, base_url = ?, models_json = ?, last_test_json = ?, updated_at = ? WHERE server_id = ? AND id = ?')
      .run(p.name, p.baseUrl, JSON.stringify(p.models), p.lastTest ? JSON.stringify(p.lastTest) : null, this.now(), this.serverId, id);
    return res.changes > 0 ? this.get(id) : null;
  }

  /** Remove the provider and every role route naming it. */
  delete(id: string): boolean {
    return this.sqlite.transaction(() => {
      this.sqlite.prepare('DELETE FROM model_role_routes WHERE server_id = ? AND provider_id = ?').run(this.serverId, id);
      return this.sqlite.prepare('DELETE FROM model_providers WHERE server_id = ? AND id = ?').run(this.serverId, id).changes > 0;
    })();
  }

  /** Remove the role routes that name a model the provider no longer lists. */
  dropRoutesToMissingModels(providerId: string, models: readonly string[]): void {
    const routes = this.sqlite.prepare('SELECT role, model FROM model_role_routes WHERE server_id = ? AND provider_id = ?').all(this.serverId, providerId) as Array<{ role: string; model: string }>;
    const del = this.sqlite.prepare('DELETE FROM model_role_routes WHERE server_id = ? AND role = ?');
    for (const r of routes) if (!models.includes(r.model)) del.run(this.serverId, r.role);
  }

  mapping(): ModelRoleMapping {
    const rows = this.sqlite.prepare('SELECT role, provider_id, model FROM model_role_routes WHERE server_id = ?').all(this.serverId) as Array<{ role: string; provider_id: string; model: string }>;
    const mapping: ModelRoleMapping = { default: null, roles: {} };
    for (const r of rows) {
      const target: ModelRoleTarget = { providerId: r.provider_id, model: r.model };
      if (r.role === 'default') mapping.default = target;
      else if ((SERVER_AI_ROLES as readonly string[]).includes(r.role)) mapping.roles[r.role as ServerAiRole] = target;
    }
    return mapping;
  }

  /** Replace the whole mapping. */
  setMapping(mapping: ModelRoleMapping): void {
    this.sqlite.transaction(() => {
      this.sqlite.prepare('DELETE FROM model_role_routes WHERE server_id = ?').run(this.serverId);
      const insert = this.sqlite.prepare('INSERT INTO model_role_routes (server_id, role, provider_id, model) VALUES (?, ?, ?, ?)');
      if (mapping.default) insert.run(this.serverId, 'default', mapping.default.providerId, mapping.default.model);
      for (const role of SERVER_AI_ROLES) {
        const target = mapping.roles[role];
        if (target) insert.run(this.serverId, role, target.providerId, target.model);
      }
    })();
  }
}
