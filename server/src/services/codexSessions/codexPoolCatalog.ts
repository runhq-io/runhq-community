/**
 * The RunHQ pool account's Codex model list, for the chat's model chip.
 *
 * Signed in to ChatGPT, Codex asks ChatGPT for `/models` (the account's own
 * catalog) and caches it in `models_cache.json`, which `codexModelCatalog.ts`
 * reads. On the pool's model provider it never asks (measured, codex-cli
 * 0.174.0): the cache keeps the workspace's own account's models, and a model
 * picked from it that the pool account lacks is refused
 * (`model_not_in_accessible_catalog`). So the list is asked of the pool
 * itself — the gateway relays `GET /models` to the pool account, the same
 * call and reply Codex would have made — and offered in the cache's place.
 *
 * Read synchronously (the catalog is read on every settings frame); fetched
 * in the background: on the pool's provider going in or changing token, and
 * again once the list is older than `ttlMs`. Until the first answer the
 * catalog falls back to the cache.
 */
import type { CodexGateway } from './codexGateway.js';

export interface CodexPoolCatalogDeps {
  /** The provider Codex runs on now, or null off the pool. */
  gateway: () => CodexGateway | null;
  /** The installed Codex's version — ChatGPT's `/models` answers for a `client_version`. */
  clientVersion: () => Promise<string | null>;
  fetch?: typeof fetch;
  ttlMs?: number;
  now?: () => number;
  log?: (level: 'info' | 'warn', message: string) => void;
}

const DEFAULT_TTL_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 15_000;

export class CodexPoolCatalog {
  private list: { key: string; models: unknown[]; at: number } | null = null;
  private inFlight: { key: string; done: Promise<void> } | null = null;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly deps: CodexPoolCatalogDeps) {
    this.ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
    this.now = deps.now ?? Date.now;
    this.fetchImpl = deps.fetch ?? fetch;
  }

  /** The pool account's models while Codex runs on the pool and the list has come; else null (the cache applies). */
  models(): readonly unknown[] | null {
    const gateway = this.deps.gateway();
    if (!gateway) return null;
    const key = keyOf(gateway);
    const current = this.list?.key === key ? this.list : null;
    if (!current || this.now() - current.at >= this.ttlMs) void this.refresh();
    return current?.models ?? null;
  }

  /** Ask the pool for its list now. One request per provider at a time; a failure keeps what was there. */
  refresh(): Promise<void> {
    const gateway = this.deps.gateway();
    if (!gateway) {
      this.list = null;
      return Promise.resolve();
    }
    const key = keyOf(gateway);
    if (this.inFlight?.key === key) return this.inFlight.done;
    const done = this.load(gateway, key).finally(() => {
      if (this.inFlight?.done === done) this.inFlight = null;
    });
    this.inFlight = { key, done };
    return done;
  }

  private async load(gateway: CodexGateway, key: string): Promise<void> {
    try {
      const version = await this.deps.clientVersion();
      const url = `${gateway.baseUrl.replace(/\/+$/, '')}/models${version ? `?client_version=${encodeURIComponent(version)}` : ''}`;
      const res = await this.fetchImpl(url, {
        headers: { authorization: `Bearer ${gateway.token}`, accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) {
        this.deps.log?.('warn', `Codex on the RunHQ pool: could not read the pool's models (${res.status}); the chip lists the workspace's cached ones`);
        return;
      }
      const body = (await res.json()) as { models?: unknown };
      if (!Array.isArray(body.models)) {
        this.deps.log?.('warn', 'Codex on the RunHQ pool: the pool\'s models reply has no list; the chip lists the workspace\'s cached ones');
        return;
      }
      // Codex moved on to another provider or token while this was asked: not this one's list.
      if (this.deps.gateway() === null || keyOf(this.deps.gateway()!) !== key) return;
      this.list = { key, models: body.models, at: this.now() };
    } catch (err) {
      this.deps.log?.('warn', `Codex on the RunHQ pool: could not read the pool's models: ${err instanceof Error ? err.message : err}`);
    }
  }
}

function keyOf(gateway: CodexGateway): string {
  return `${gateway.baseUrl}\n${gateway.token}`;
}

/** `codex-cli 0.174.0` → `0.174.0`. */
export function parseCodexVersion(output: string): string | null {
  return /(\d+\.\d+\.\d+(?:[-.+][0-9A-Za-z.-]+)?)/.exec(output)?.[1] ?? null;
}
