/**
 * The configured providers end to end below HTTP: the tables (db/index.ts),
 * keys in the secrets store and nowhere else, the key-follows-URL rule, a
 * test's measurements kept and used, the role mapping, and the state the
 * router reports.
 */
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, initDb } from '../../../db/index.js';
import { EnvSecretsStore } from '../../secrets/EnvSecretsStore.js';
import { ModelCallError, type ModelCall, type StructuredModelCall } from '../ModelProvider.js';
import { AI_KEYS_FILE, AiKeyVault } from './AiKeyVault.js';
import { ConfiguredModels, ModelProviderConfigError, effectiveCapabilities } from './ConfiguredModels.js';
import { ModelProviderConfigStore, providerKeyRef } from './ModelProviderConfigStore.js';
import type { ByoModelProvider, ByoProviderOptions, ModelProbe } from './types.js';

const fakeKey = (): string => `test-${randomBytes(12).toString('hex')}`;

const call: ModelCall = { role: 'labeling', caller: 'Title', system: 's', user: 'u', model: 'claude-haiku', maxTokens: 30, timeoutMs: 5_000 };
const structuredCall: StructuredModelCall = { ...call, role: 'analysis', tool: { name: 'submit', description: 'x', input_schema: { type: 'object' } } };

/** A provider adapter that records what it was built with and answers as told. */
class FakeAdapter implements ByoModelProvider {
  calls: Array<{ kind: 'text' | 'structured'; model?: string }> = [];
  constructor(readonly id: ByoModelProvider['id'], readonly options: ByoProviderOptions, private readonly behaviour: Behaviour) {}
  async text(c: ModelCall): Promise<string> {
    this.calls.push({ kind: 'text', model: c.model });
    if (this.behaviour.fail) throw this.behaviour.fail(this.options);
    return 'answer';
  }
  async structured(c: StructuredModelCall): Promise<Record<string, unknown>> {
    this.calls.push({ kind: 'structured', model: c.model });
    return { ok: true };
  }
  async probe(): Promise<ModelProbe> {
    if (this.behaviour.fail) throw this.behaviour.fail(this.options);
    return this.behaviour.probe ?? { capabilities: { toolCalling: true, structuredOutput: ['json_schema', 'tool'], contextTokens: 128_000 }, wire: { tokenLimitParam: 'max_tokens' } };
  }
}
interface Behaviour {
  probe?: ModelProbe;
  fail?: (options: ByoProviderOptions) => Error;
}

let dir: string;
let sqlite: Database.Database;
let behaviour: Behaviour;
let built: FakeAdapter[];
let models: ConfiguredModels;
let keys: AiKeyVault;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'byo-'));
  const db = initDb({ path: join(dir, 'runhq.db') });
  sqlite = (db as unknown as { $client: Database.Database }).$client;
  behaviour = {};
  built = [];
  keys = new AiKeyVault(dir, new EnvSecretsStore());
  models = new ConfiguredModels({
    store: new ModelProviderConfigStore(sqlite, 's1'),
    keys,
    createProvider: (kind, options) => {
      const a = new FakeAdapter(kind, options, behaviour);
      built.push(a);
      return a;
    },
    now: () => new Date('2026-12-16T12:00:00Z'),
  });
});

afterEach(() => {
  closeDb();
  rmSync(dir, { recursive: true, force: true });
});

describe('the tables', () => {
  it('are created by the schema migration, and again harmlessly on the next boot', () => {
    const tables = (sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>).map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(['model_providers', 'model_role_routes', 'project_coder_gateways']));
    models.add({ kind: 'openai-compatible', name: 'Local', baseUrl: 'http://localhost:11434/v1', models: [{ id: 'qwen' }] });
    closeDb();
    const again = initDb({ path: join(dir, 'runhq.db') });
    const reopened = (again as unknown as { $client: Database.Database }).$client;
    expect(new ModelProviderConfigStore(reopened, 's1').list().map((p) => p.name)).toEqual(['Local']);
  });
});

describe('keys', () => {
  it('go to the secrets store file (0600), never into a row or a view', () => {
    const key = fakeKey();
    const view = models.add({ kind: 'anthropic-key', name: 'Mine', apiKey: key, models: [{ id: 'claude-x' }] });
    expect(view.hasApiKey).toBe(true);
    expect(JSON.stringify(models.list())).not.toContain(key);
    const rows = JSON.stringify(sqlite.prepare('SELECT * FROM model_providers').all());
    expect(rows).not.toContain(key);
    const file = join(dir, AI_KEYS_FILE);
    expect(readFileSync(file, 'utf8')).toContain(key);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(keys.get(providerKeyRef(view.id))).toBe(key);
  });

  it("are required by a kind's public API, optional for an endpoint the owner names", () => {
    expect(() => models.add({ kind: 'gemini', name: 'G', models: [{ id: 'g' }] })).toThrow(ModelProviderConfigError);
    expect(() => models.add({ kind: 'anthropic-key', name: 'A', models: [{ id: 'a' }] })).toThrow(/needs an API key/);
    expect(models.add({ kind: 'anthropic-key', name: 'Gateway', baseUrl: 'http://litellm.local:4000', models: [{ id: 'a' }] }).hasApiKey).toBe(false);
    expect(models.add({ kind: 'openai-compatible', name: 'Ollama', baseUrl: 'http://localhost:11434/v1', models: [{ id: 'q' }] }).hasApiKey).toBe(false);
  });

  it('never follow an edited URL: another endpoint takes the key again (or clears it)', () => {
    const p = models.add({ kind: 'openai-compatible', name: 'Router', baseUrl: 'https://router.test/v1', apiKey: fakeKey(), models: [{ id: 'm' }] });
    expect(() => models.update(p.id, { baseUrl: 'https://evil.test/v1' })).toThrow(expect.objectContaining({ status: 409 }));
    const fresh = fakeKey();
    const moved = models.update(p.id, { baseUrl: 'https://other.test/v1', apiKey: fresh });
    expect(moved.baseUrl).toBe('https://other.test/v1');
    expect(keys.get(providerKeyRef(p.id))).toBe(fresh);
    expect(models.update(p.id, { baseUrl: 'http://localhost:8000/v1', apiKey: null }).hasApiKey).toBe(false);
    // Same URL, other fields: the key stays.
    const again = models.update(p.id, { apiKey: fakeKey() });
    expect(models.update(again.id, { name: 'Renamed' }).hasApiKey).toBe(true);
  });

  it('refuses endpoints that would carry a secret in the URL, or are not http(s)', () => {
    expect(() => models.add({ kind: 'openai-compatible', name: 'x', baseUrl: 'https://user:pw@host.test/v1', models: [{ id: 'm' }] })).toThrow(/user name or password/);
    expect(() => models.add({ kind: 'openai-compatible', name: 'x', baseUrl: 'https://host.test/v1?key=abc', models: [{ id: 'm' }] })).toThrow(/query/);
    expect(() => models.add({ kind: 'openai-compatible', name: 'x', baseUrl: 'file:///etc/passwd', models: [{ id: 'm' }] })).toThrow(/http/);
  });

  it('go with the provider when it is removed, and so do the roles mapped to it', () => {
    const p = models.add({ kind: 'anthropic-key', name: 'A', apiKey: fakeKey(), models: [{ id: 'a' }] });
    models.setMapping({ default: { providerId: p.id, model: 'a' }, roles: { analysis: { providerId: p.id, model: 'a' } } });
    models.remove(p.id);
    expect(keys.has(providerKeyRef(p.id))).toBe(false);
    expect(models.mapping()).toEqual({ default: null, roles: {} });
    expect(models.forRole('analysis')).toBeNull();
  });

  it('are masked out of a refusal that quotes them', async () => {
    const key = fakeKey();
    behaviour.fail = (o) => new ModelCallError(`Title: openai-compatible refused (HTTP 401): Incorrect API key provided: ${o.apiKey}`, 'sign_in', 'openai-compatible');
    const p = models.add({ kind: 'openai-compatible', name: 'O', apiKey: key, models: [{ id: 'm', declared: { structuredOutput: ['tool'] } }] });
    const result = await models.test(p.id);
    expect(result).toMatchObject({ ok: false, failure: 'sign_in' });
    expect(result.message).not.toContain(key);
    expect(result.message).toContain('[key]');
    models.setMapping({ default: { providerId: p.id, model: 'm' }, roles: {} });
    const err = await models.forRole('labeling')!.text(call).catch((e: Error) => e);
    expect((err as ModelCallError).failure).toBe('sign_in');
    expect((err as Error).message).not.toContain(key);
  });
});

describe('capabilities', () => {
  it('declared beats probed beats what the API guarantees; an OpenAI-compatible model is unknown until one says', () => {
    expect(effectiveCapabilities('openai-compatible', { declared: {}, probed: null })).toEqual({ toolCalling: null, structuredOutput: null, contextTokens: null });
    expect(effectiveCapabilities('anthropic-key', { declared: {}, probed: null }).structuredOutput).toEqual(['tool']);
    expect(effectiveCapabilities('gemini', { declared: {}, probed: null }).structuredOutput).toEqual(['json_schema']);
    const probed = { toolCalling: false, structuredOutput: ['json_mode' as const], contextTokens: 4096, testedAt: 't' };
    expect(effectiveCapabilities('openai-compatible', { declared: { contextTokens: 32_768 }, probed })).toEqual({ toolCalling: false, structuredOutput: ['json_mode'], contextTokens: 32_768 });
  });

  it("a test keeps what it measured, and the provider's calls use it at once", async () => {
    const p = models.add({ kind: 'openai-compatible', name: 'Local', baseUrl: 'http://localhost:11434/v1', models: [{ id: 'qwen' }, { id: 'llama' }] });
    const result = await models.test(p.id, 'llama');
    expect(result).toMatchObject({ ok: true, model: 'llama', capabilities: { structuredOutput: ['json_schema', 'tool'], contextTokens: 128_000 } });
    const view = models.get(p.id);
    expect(view.lastTest).toMatchObject({ ok: true, model: 'llama' });
    expect(view.models.find((m) => m.id === 'llama')!.probed).toMatchObject({ structuredOutput: ['json_schema', 'tool'], testedAt: '2026-12-16T12:00:00.000Z' });
    expect(view.models.find((m) => m.id === 'qwen')!.probed).toBeNull();
    expect(built.at(-1)!.options.settingsOf!('llama')).toEqual({
      capabilities: { toolCalling: true, structuredOutput: ['json_schema', 'tool'], contextTokens: 128_000 },
      wire: { tokenLimitParam: 'max_tokens' },
    });
  });

  it('another endpoint or key clears what was measured: it was about another server', async () => {
    const p = models.add({ kind: 'openai-compatible', name: 'L', baseUrl: 'http://localhost:11434/v1', models: [{ id: 'q' }] });
    await models.test(p.id);
    expect(models.update(p.id, { name: 'Renamed' }).models[0]!.probed).not.toBeNull();
    const moved = models.update(p.id, { baseUrl: 'http://localhost:1234/v1' });
    expect(moved.models[0]!.probed).toBeNull();
    expect(moved.lastTest).toBeNull();
  });
});

describe('roles', () => {
  it('a mapping names an existing provider and one of its models', () => {
    const p = models.add({ kind: 'anthropic-key', name: 'A', apiKey: fakeKey(), models: [{ id: 'a' }] });
    expect(() => models.setMapping({ default: { providerId: 'mp_nope', model: 'a' }, roles: {} })).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => models.setMapping({ default: { providerId: p.id, model: 'b' }, roles: {} })).toThrow(/no model "b"/);
    expect(() => models.setMapping({ default: null, roles: { nonsense: { providerId: p.id, model: 'a' } } as never })).toThrow(/Unknown role/);
  });

  it('a role answers on its own model, the rest on the default, each call bound to the mapped model', async () => {
    const big = models.add({ kind: 'anthropic-key', name: 'Big', apiKey: fakeKey(), models: [{ id: 'frontier' }] });
    const small = models.add({ kind: 'openai-compatible', name: 'Small', baseUrl: 'http://localhost:11434/v1', models: [{ id: 'tiny', declared: { structuredOutput: ['json_mode'] } }] });
    models.setMapping({ default: { providerId: small.id, model: 'tiny' }, roles: { analysis: { providerId: big.id, model: 'frontier' } } });
    await models.forRole('labeling')!.text(call);
    await models.forRole('analysis')!.structured(structuredCall);
    const calls = built.flatMap((a) => a.calls.map((c) => ({ provider: a.id, ...c })));
    expect(calls).toEqual([
      { provider: 'openai-compatible', kind: 'text', model: 'tiny' },
      { provider: 'anthropic-key', kind: 'structured', model: 'frontier' },
    ]);
    expect(models.forRole('analysis')!.id).toBe('anthropic-key');
  });

  it('nothing mapped: no configured model answers any role', () => {
    models.add({ kind: 'anthropic-key', name: 'A', apiKey: fakeKey(), models: [{ id: 'a' }] });
    expect(models.forRole('summary')).toBeNull();
    expect(models.hasAny()).toBe(false);
  });

  it("a model measured unable to answer in a shape refuses a structured call as unsupported, before any request", async () => {
    behaviour.probe = { capabilities: { toolCalling: false, structuredOutput: [], contextTokens: 2048 }, wire: {} };
    const p = models.add({ kind: 'openai-compatible', name: 'Weak', baseUrl: 'http://localhost:11434/v1', models: [{ id: 'w' }] });
    await models.test(p.id);
    models.setMapping({ default: { providerId: p.id, model: 'w' }, roles: {} });
    await expect(models.forRole('screen')!.structured(structuredCall)).rejects.toMatchObject({ failure: 'unsupported' });
    expect(built.flatMap((a) => a.calls)).toEqual([]);
    await expect(models.forRole('reply')!.text(call)).resolves.toBe('answer');
  });
});

describe('status', () => {
  it('names the default and the roles with their kinds, and what each mapped model cannot do', async () => {
    behaviour.probe = { capabilities: { toolCalling: false, structuredOutput: [], contextTokens: 16_000 }, wire: {} };
    const local = models.add({ kind: 'openai-compatible', name: 'Local', baseUrl: 'http://localhost:11434/v1', models: [{ id: 'small' }, { id: 'untested' }] });
    await models.test(local.id, 'small');
    const gem = models.add({ kind: 'gemini', name: 'G', apiKey: fakeKey(), models: [{ id: 'g' }] });
    keys.delete(providerKeyRef(gem.id));
    models.setMapping({
      default: { providerId: local.id, model: 'small' },
      roles: { routing: { providerId: local.id, model: 'untested' }, summary: { providerId: gem.id, model: 'g' } },
    });
    const status = models.status();
    expect(status.configured).toEqual({ providerId: local.id, model: 'small', kind: 'openai-compatible' });
    expect(status.roles).toEqual({
      routing: { providerId: local.id, model: 'untested', kind: 'openai-compatible' },
      summary: { providerId: gem.id, model: 'g', kind: 'gemini' },
    });
    const issues = status.capabilityIssues!.map((i) => [i.role, i.model, i.issue]);
    expect(issues).toEqual([
      ['default', 'small', 'no_structured_output'],
      ['default', 'small', 'no_tool_calling'],
      ['analysis', 'small', 'small_context'],
      ['summary', 'g', 'missing_key'],
      ['routing', 'untested', 'untested'],
    ]);
    // A model with no key behind it refuses its calls as a sign-in failure, saying what to do.
    await expect(models.forRole('summary')!.text(call)).rejects.toMatchObject({ failure: 'sign_in', message: expect.stringContaining('has no API key') });
  });
});

describe('status with nothing configured', () => {
  it('adds nothing, so the router reads exactly as without configured providers', () => {
    models.add({ kind: 'openai-compatible', name: 'Unmapped', baseUrl: 'http://localhost:11434/v1', models: [{ id: 'q' }] });
    expect(models.status()).toEqual({});
  });
});
