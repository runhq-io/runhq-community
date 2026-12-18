import Anthropic from '@anthropic-ai/sdk';

/**
 * Cached Anthropic SDK client. The SDK is otherwise stateless — keeping a
 * single instance per `apiKey` lets us reuse the underlying HTTP/2 connection
 * pool and avoid the constructor cost on every Operator turn.
 *
 * The cached key is matched exactly: a key rotation produces a fresh client
 * automatically. Callers should never close the returned instance; the SDK
 * has no `dispose` and the connection pool is process-scoped.
 */
const cache = new Map<string, Anthropic>();

export function getAnthropicClient(apiKey: string): Anthropic {
  const existing = cache.get(apiKey);
  if (existing) return existing;
  const client = new Anthropic({ apiKey });
  cache.set(apiKey, client);
  return client;
}

/** Test helper — reset the cached clients between specs. */
export function resetAnthropicClientCacheForTests(): void {
  cache.clear();
}

export type { Anthropic };
