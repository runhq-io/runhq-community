import { describe, it, expect, vi } from 'vitest';
import { CodexPoolCatalog, parseCodexVersion } from './codexPoolCatalog.js';
import type { CodexGateway } from './codexGateway.js';

const GATEWAY: CodexGateway = { baseUrl: 'https://api.example/api/inference/openai/v1', token: 'tok-1' };
const POOL_MODELS = [{ slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', priority: 1 }];

function reply(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function setup(opts: { gateway?: () => CodexGateway | null; fetch?: ReturnType<typeof vi.fn>; now?: () => number } = {}) {
  const fetchMock = opts.fetch ?? vi.fn().mockResolvedValue(reply({ models: POOL_MODELS }));
  const catalog = new CodexPoolCatalog({
    gateway: opts.gateway ?? (() => GATEWAY),
    clientVersion: async () => '0.174.0',
    fetch: fetchMock as unknown as typeof fetch,
    ttlMs: 1_000,
    now: opts.now,
  });
  return { catalog, fetchMock };
}

describe('CodexPoolCatalog', () => {
  it('asks the pool for its models the way Codex asks ChatGPT, with the gateway token', async () => {
    const { catalog, fetchMock } = setup();
    expect(catalog.models()).toBeNull(); // nothing yet: the cache applies
    await catalog.refresh();
    expect(catalog.models()).toEqual(POOL_MODELS);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://api.example/api/inference/openai/v1/models?client_version=0.174.0');
    expect((init as RequestInit).headers).toMatchObject({ authorization: 'Bearer tok-1' });
  });

  it('off the pool there is no pool list, and nothing is asked', async () => {
    const { catalog, fetchMock } = setup({ gateway: () => null });
    await catalog.refresh();
    expect(catalog.models()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a new token is a new provider: the old list is not offered for it', async () => {
    let gateway = GATEWAY;
    const { catalog } = setup({ gateway: () => gateway });
    await catalog.refresh();
    gateway = { ...GATEWAY, token: 'tok-2' };
    expect(catalog.models()).toBeNull();
  });

  it('a refused or broken reply keeps the list it had; a stale list is asked again', async () => {
    let t = 0;
    const fetchMock = vi.fn().mockResolvedValueOnce(reply({ models: POOL_MODELS })).mockResolvedValueOnce(reply({ error: 'no' }, 503));
    const { catalog } = setup({ fetch: fetchMock, now: () => t });
    await catalog.refresh();
    t = 5_000;
    expect(catalog.models()).toEqual(POOL_MODELS); // stale: served, and asked again in the background
    await catalog.refresh();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(catalog.models()).toEqual(POOL_MODELS);
  });

  it('one request at a time per provider', async () => {
    const { catalog, fetchMock } = setup();
    await Promise.all([catalog.refresh(), catalog.refresh(), catalog.refresh()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('parseCodexVersion reads `codex --version`', () => {
    expect(parseCodexVersion('codex-cli 0.174.0\n')).toBe('0.174.0');
    expect(parseCodexVersion('nonsense')).toBeNull();
  });
});
