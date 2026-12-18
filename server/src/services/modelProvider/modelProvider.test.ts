import { describe, expect, it, vi } from 'vitest';
import type { HeadlessCoderRun } from '../headlessCoder.js';
import { HeadlessCoderError } from '../headlessCoder.js';
import { CLI_STARTUP_ALLOWANCE_MS, CoderModelProvider, MAX_CONCURRENT_CLI_RUNS } from './CoderModelProvider.js';
import { ModelCallError, NoModelProviderError, type ModelCall, type ModelProvider, type StructuredModelCall } from './ModelProvider.js';
import { ModelRouter, type ConfiguredModelSource, type ModelRouterDeps } from './ModelRouter.js';

const call: ModelCall = { role: 'labeling', caller: 'Title', system: 'Name it.', user: 'fix the login bug', model: 'claude-haiku-4-5-20251001', maxTokens: 30, timeoutMs: 10_000 };
const tool = { name: 'submit', description: 'Answer.', input_schema: { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' }, why: { type: 'string' } } } };
const structuredCall: StructuredModelCall = { ...call, role: 'analysis', tool };

describe('CoderModelProvider', () => {
  it("runs a text call headless: no tools, isolated, its system prompt in place of the CLI's, and reads { text }", async () => {
    const run = vi.fn(async (_run: HeadlessCoderRun) => ({ text: ' Fix login ' }));
    const provider = new CoderModelProvider({ kind: 'claude', workDir: '/tmp/runhq-server-ai-test', run });
    await expect(provider.text(call)).resolves.toBe('Fix login');
    expect(provider.id).toBe('claude-code');
    expect(run.mock.calls[0]![0]).toMatchObject({
      kind: 'claude',
      callSource: 'server_feature',
      prompt: 'fix the login bug',
      systemPrompt: 'Name it.',
      model: 'claude-haiku-4-5-20251001',
      tools: 'none',
      isolated: true,
      cwd: '/tmp/runhq-server-ai-test',
      timeoutMs: 10_000 + CLI_STARTUP_ALLOWANCE_MS,
    });
    expect(run.mock.calls[0]![0].schema).toMatchObject({ required: ['text'], additionalProperties: false });
  });

  it("asks Codex without an Anthropic model id, in the tool's strict schema, and drops the nulls of optional fields", async () => {
    const run = vi.fn(async (_run: HeadlessCoderRun) => ({ ok: true, why: null }));
    const provider = new CoderModelProvider({ kind: 'codex', workDir: '/tmp/runhq-server-ai-test', run });
    await expect(provider.structured(structuredCall)).resolves.toEqual({ ok: true });
    const sent = run.mock.calls[0]![0];
    expect(provider.id).toBe('codex');
    expect(sent.model).toBeUndefined();
    expect(sent.schema).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['ok', 'why'],
      properties: { ok: { type: 'boolean' }, why: { type: ['string', 'null'] } },
    });
  });

  it('reports a failed run as a ModelCallError naming the provider', async () => {
    const provider = new CoderModelProvider({ kind: 'claude', workDir: '/tmp/runhq-server-ai-test', run: async () => { throw new HeadlessCoderError('claude timed out after 55s'); } });
    await expect(provider.text(call)).rejects.toMatchObject({ name: 'ModelCallError', failure: 'failed', provider: 'claude-code' });
    await expect(new CoderModelProvider({ kind: 'claude', workDir: '/tmp/runhq-server-ai-test', run: async () => ({ text: '  ' }) }).text(call))
      .rejects.toMatchObject({ failure: 'failed' });
  });

  it(`runs at most ${MAX_CONCURRENT_CLI_RUNS} CLIs at once and starts the rest as slots free`, async () => {
    let live = 0;
    let peak = 0;
    const finish: Array<() => void> = [];
    const run = async (): Promise<Record<string, unknown>> => {
      live++;
      peak = Math.max(peak, live);
      await new Promise<void>((resolve) => finish.push(resolve));
      live--;
      return { text: 'ok' };
    };
    const provider = new CoderModelProvider({ kind: 'claude', workDir: '/tmp/runhq-server-ai-test', run });
    const calls = Array.from({ length: 5 }, () => provider.text(call));
    for (let done = 0; done < 5; done++) {
      await vi.waitFor(() => expect(finish.length).toBeGreaterThan(0));
      expect(live).toBeLessThanOrEqual(MAX_CONCURRENT_CLI_RUNS);
      finish.shift()!();
    }
    await expect(Promise.all(calls)).resolves.toEqual(['ok', 'ok', 'ok', 'ok', 'ok']);
    expect(peak).toBe(MAX_CONCURRENT_CLI_RUNS);
  });

  it('gives up its place in the queue when cancelled while waiting', async () => {
    const finish: Array<() => void> = [];
    const run = vi.fn(async (): Promise<Record<string, unknown>> => { await new Promise<void>((r) => finish.push(r)); return { text: 'ok' }; });
    const provider = new CoderModelProvider({ kind: 'claude', workDir: '/tmp/runhq-server-ai-test', run });
    const busy = Array.from({ length: MAX_CONCURRENT_CLI_RUNS }, () => provider.text(call));
    const abort = new AbortController();
    const waiting = provider.text({ ...call, signal: abort.signal });
    abort.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'ModelCallError', failure: 'failed' });
    await vi.waitFor(() => expect(finish.length).toBe(MAX_CONCURRENT_CLI_RUNS));
    finish.forEach((f) => f());
    await Promise.all(busy);
    expect(run).toHaveBeenCalledTimes(MAX_CONCURRENT_CLI_RUNS);
  });
});

describe('ModelRouter', () => {
  const fake = (id: ModelProvider['id'], answer: string | Error = id): ModelProvider & { text: ReturnType<typeof vi.fn> } => ({
    id,
    text: vi.fn(async () => { if (answer instanceof Error) throw answer; return answer; }),
    structured: vi.fn(async () => ({ from: id })),
  });
  /**
   * The router as an edition with a hosted provider wires it: `plan` stands
   * for what the cloud last said of the owner's plan (`hostedAi`; null: not
   * yet), and a plan refusal noted through `noteRefusedForPlan` sets it false,
   * as the cloud edition's entitlement does.
   */
  const make = (over: { hosted?: ModelProvider | null; hostedAi?: boolean | null; signedIn?: Array<'claude' | 'codex'>; preferred?: 'claude' | 'codex'; onOwnComputer?: boolean } = {}) => {
    const plan: { hostedAi: boolean | null } = { hostedAi: over.hostedAi ?? null };
    const noteRefusedForPlan = vi.fn(() => { plan.hostedAi = false; });
    const hosted = over.hosted === undefined ? fake('runhq-hosted') : over.hosted;
    const coders = { claude: fake('claude-code'), codex: fake('codex') };
    const log = vi.fn();
    const router = new ModelRouter({
      hosted,
      coders,
      hostedAi: () => plan.hostedAi,
      noteRefusedForPlan,
      signedIn: (kind) => (over.signedIn ?? []).includes(kind),
      preferredCoder: () => over.preferred ?? 'claude',
      onOwnComputer: over.onOwnComputer ?? false,
      log,
    });
    return { router, hosted, coders, plan, noteRefusedForPlan, log };
  };

  describe("whose sign-in it is before the cloud has said what the owner's plan is", () => {
    it("on its owner's own computer the sign-in is the owner's until the cloud says the plan has RunHQ AI", () => {
      const { router, plan } = make({ onOwnComputer: true, signedIn: ['claude'] });
      expect(router.status()).toEqual({ provider: 'runhq-hosted', hostedAi: null, coderSignInOwnerOnly: true });
      plan.hostedAi = true;
      expect(router.status().coderSignInOwnerOnly).toBe(false);
      plan.hostedAi = false;
      expect(router.status().coderSignInOwnerOnly).toBe(true);
    });

    it('a plan still not said (an older cloud API, a failed plan read) leaves it the owner\'s there', () => {
      const { router } = make({ onOwnComputer: true, hostedAi: null });
      expect(router.status()).toEqual({ provider: 'runhq-hosted', hostedAi: null, coderSignInOwnerOnly: true });
    });

    it('a cloud workspace is as before: members sign in until the plan is said to lack RunHQ AI', () => {
      const { router } = make({ onOwnComputer: false });
      expect(router.status()).toEqual({ provider: 'runhq-hosted', hostedAi: null, coderSignInOwnerOnly: false });
    });

    it('where calls run is unchanged by it: an unknown plan still routes to RunHQ', async () => {
      const { router, coders } = make({ onOwnComputer: true, signedIn: ['claude'] });
      await expect(router.text(call)).resolves.toBe('runhq-hosted');
      expect(coders.claude.text).not.toHaveBeenCalled();
    });
  });

  it('a plan with RunHQ AI runs on runhq-hosted, whatever is signed in', async () => {
    const { router, coders } = make({ hostedAi: true, signedIn: ['claude', 'codex'] });
    await expect(router.text(call)).resolves.toBe('runhq-hosted');
    expect(coders.claude.text).not.toHaveBeenCalled();
    expect(router.status()).toEqual({ provider: 'runhq-hosted', hostedAi: true, coderSignInOwnerOnly: false });
  });

  it('a plan without RunHQ AI never reaches runhq-hosted: it runs on the signed-in coder', async () => {
    const { router, hosted } = make({ hostedAi: false, signedIn: ['codex'] });
    await expect(router.text(call)).resolves.toBe('codex');
    await expect(router.structured(structuredCall)).resolves.toEqual({ from: 'codex' });
    expect((hosted as ReturnType<typeof fake>).text).not.toHaveBeenCalled();
    expect(router.status()).toEqual({ provider: 'codex', hostedAi: false, coderSignInOwnerOnly: true });
  });

  it("prefers the coder the workspace's jobs run on when both are signed in", async () => {
    expect(make({ hostedAi: false, signedIn: ['claude', 'codex'] }).router.status().provider).toBe('claude-code');
    expect(make({ hostedAi: false, signedIn: ['claude', 'codex'], preferred: 'codex' }).router.status().provider).toBe('codex');
    expect(make({ hostedAi: false, signedIn: ['claude'], preferred: 'codex' }).router.status().provider).toBe('claude-code');
  });

  it('with no RunHQ AI and nobody signed in, the call is a named state and nothing is called', async () => {
    const { router, hosted, coders, log } = make({ hostedAi: false });
    const err = await router.text(call).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(NoModelProviderError);
    expect(err).toMatchObject({ failure: 'no_provider', code: 'ai_sign_in_required' });
    expect((hosted as ReturnType<typeof fake>).text).not.toHaveBeenCalled();
    expect(coders.claude.text).not.toHaveBeenCalled();
    expect(coders.codex.text).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
    expect(router.status()).toEqual({ provider: null, unavailableReason: 'coder_sign_in_required', hostedAi: false, coderSignInOwnerOnly: true });
  });

  it('before the cloud API has said, it tries runhq-hosted; a plan refusal moves that same call to the coder and stays there', async () => {
    const hosted = fake('runhq-hosted', new ModelCallError('A RunHQ plan is required', 'plan', 'runhq-hosted', { status: 402, code: 'NO_SUBSCRIPTION' }));
    const { router, coders, noteRefusedForPlan } = make({ hosted, signedIn: ['claude'] });
    expect(router.status().provider).toBe('runhq-hosted');
    await expect(router.text(call)).resolves.toBe('claude-code');
    expect(noteRefusedForPlan).toHaveBeenCalledTimes(1);
    expect(router.status()).toEqual({ provider: 'claude-code', hostedAi: false, coderSignInOwnerOnly: true });
    await expect(router.text(call)).resolves.toBe('claude-code');
    expect(hosted.text).toHaveBeenCalledTimes(1);
    expect(coders.claude.text).toHaveBeenCalledTimes(2);
    expect(noteRefusedForPlan).toHaveBeenCalledTimes(1);
  });

  it('moves a structured call over on a plan refusal the same way', async () => {
    const hosted = fake('runhq-hosted');
    hosted.structured = vi.fn(async () => { throw new ModelCallError('A RunHQ plan is required', 'plan', 'runhq-hosted', { status: 402, code: 'NO_SUBSCRIPTION' }); });
    const { router, noteRefusedForPlan } = make({ hosted, signedIn: ['codex'] });
    await expect(router.structured(structuredCall)).resolves.toEqual({ from: 'codex' });
    expect(noteRefusedForPlan).toHaveBeenCalledTimes(1);
  });

  it('a plan refusal is only read off the hosted provider: anything else saying `plan` is that call\'s failure', async () => {
    const coderSaysPlan = fake('claude-code', new ModelCallError('plan', 'plan', 'claude-code'));
    const { router, noteRefusedForPlan } = make({ hostedAi: false, signedIn: ['claude'] });
    const viaCoder = new ModelRouter({ ...(router as unknown as { deps: ModelRouterDeps }).deps, coders: { claude: coderSaysPlan, codex: fake('codex') } });
    await expect(viaCoder.text(call)).rejects.toMatchObject({ failure: 'plan', provider: 'claude-code' });
    expect(noteRefusedForPlan).not.toHaveBeenCalled();
  });

  it('a plan refusal with nobody signed in ends in the named state, not the 402', async () => {
    const hosted = fake('runhq-hosted', new ModelCallError('A RunHQ plan is required', 'plan', 'runhq-hosted', { status: 402, code: 'NO_SUBSCRIPTION' }));
    await expect(make({ hosted }).router.text(call)).rejects.toBeInstanceOf(NoModelProviderError);
  });

  it('an out-of-credit refusal is NOT rerouted to a coder: paid plans keep RunHQ AI', async () => {
    const hosted = fake('runhq-hosted', new ModelCallError('Out of credit', 'billing', 'runhq-hosted', { status: 402, code: 'INSUFFICIENT_CREDITS' }));
    const { router, coders, log, noteRefusedForPlan } = make({ hosted, hostedAi: true, signedIn: ['claude'] });
    await expect(router.text(call)).rejects.toMatchObject({ failure: 'billing' });
    expect(coders.claude.text).not.toHaveBeenCalled();
    expect(noteRefusedForPlan).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('error', expect.stringContaining('Title via runhq-hosted — billing (402 INSUFFICIENT_CREDITS)'));
  });

  it('a server with no cloud API runs on the signed-in coder', () => {
    expect(make({ hosted: null, signedIn: ['claude'] }).router.status()).toEqual({ provider: 'claude-code', hostedAi: null, coderSignInOwnerOnly: false });
    expect(make({ hosted: null }).router.status().unavailableReason).toBe('coder_sign_in_required');
  });

  it('a plan regained goes back to runhq-hosted on the next call', async () => {
    const { router, plan } = make({ hostedAi: false, signedIn: ['claude'] });
    await expect(router.text(call)).resolves.toBe('claude-code');
    plan.hostedAi = true;
    await expect(router.text(call)).resolves.toBe('runhq-hosted');
  });

  describe('configured providers (rule 0)', () => {
    const configuredSource = (byRole: Partial<Record<ModelCall['role'], ModelProvider>>, status: ReturnType<ConfiguredModelSource['status']> = {}): ConfiguredModelSource => ({
      forRole: (role) => byRole[role] ?? null,
      status: () => status,
    });

    it('a role mapped to a configured model answers there, ahead of RunHQ AI and the coders', async () => {
      const own = fake('anthropic-key');
      const { router, hosted, coders } = make({ hostedAi: true, signedIn: ['claude'] });
      const withByo = new ModelRouter({ ...(router as unknown as { deps: ModelRouterDeps }).deps, configured: configuredSource({ analysis: own }) });
      await expect(withByo.text({ ...call, role: 'analysis' })).resolves.toBe('anthropic-key');
      // A role not mapped keeps the rule it had.
      await expect(withByo.text(call)).resolves.toBe('runhq-hosted');
      expect((hosted as ReturnType<typeof fake>).text).toHaveBeenCalledTimes(1);
      expect(coders.claude.text).not.toHaveBeenCalled();
    });

    it("a configured model's failure is the call's failure: never retried on RunHQ AI or a coder", async () => {
      const own = fake('openai-compatible', new ModelCallError('x', 'unsupported', 'openai-compatible'));
      const { router, hosted, coders } = make({ hostedAi: true, signedIn: ['claude'] });
      const withByo = new ModelRouter({ ...(router as unknown as { deps: ModelRouterDeps }).deps, configured: configuredSource({ labeling: own }) });
      await expect(withByo.text(call)).rejects.toMatchObject({ failure: 'unsupported' });
      expect((hosted as ReturnType<typeof fake>).text).not.toHaveBeenCalled();
      expect(coders.claude.text).not.toHaveBeenCalled();
    });

    it('with nothing configured the status and the order are exactly as without the source', async () => {
      for (const over of [{ hostedAi: true }, { hostedAi: false, signedIn: ['codex' as const] }, { hosted: null }, { onOwnComputer: true }]) {
        const { router } = make(over);
        const withByo = new ModelRouter({ ...(router as unknown as { deps: ModelRouterDeps }).deps, configured: configuredSource({}) });
        expect(withByo.status()).toEqual(router.status());
      }
    });

    it('status: a configured default is what answers; its roles and issues are reported', () => {
      const issues = [{ role: 'analysis' as const, providerId: 'mp_1', model: 'small', issue: 'small_context' as const, message: 'm' }];
      const { router } = make({ hostedAi: false });
      const withByo = new ModelRouter({
        ...(router as unknown as { deps: ModelRouterDeps }).deps,
        configured: configuredSource({ labeling: fake('openai-compatible') }, {
          configured: { providerId: 'mp_1', model: 'small', kind: 'openai-compatible' },
          roles: { analysis: { providerId: 'mp_2', model: 'big', kind: 'gemini' } },
          capabilityIssues: issues,
        }),
      });
      expect(withByo.status()).toEqual({
        provider: 'openai-compatible',
        hostedAi: false,
        coderSignInOwnerOnly: true,
        configured: { providerId: 'mp_1', model: 'small', kind: 'openai-compatible' },
        roles: { analysis: { providerId: 'mp_2', model: 'big', kind: 'gemini' } },
        capabilityIssues: issues,
      });
    });
  });

  describe('an edition with no hosted provider at all', () => {
    const community = (configured: ConfiguredModelSource | null, signedIn: Array<'claude' | 'codex'> = []) => new ModelRouter({
      hosted: null,
      coders: { claude: fake('claude-code'), codex: fake('codex') },
      configured,
      signedIn: (kind) => signedIn.includes(kind),
      preferredCoder: () => 'claude',
      onOwnComputer: true,
    });

    it('needs no entitlement hooks: configured model, else coder, else the named state that says how to fix it', async () => {
      const own = fake('gemini');
      await expect(community({ forRole: () => own, status: () => ({ configured: { providerId: 'p', model: 'g', kind: 'gemini' } }) }).text(call)).resolves.toBe('gemini');
      await expect(community({ forRole: () => null, status: () => ({}) }, ['codex']).text(call)).resolves.toBe('codex');
      const err = await community({ forRole: () => null, status: () => ({}) }).text(call).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(NoModelProviderError);
      expect((err as Error).message).toContain('Add a model provider');
      expect(community(null).status()).toEqual({ provider: null, unavailableReason: 'coder_sign_in_required', hostedAi: null, coderSignInOwnerOnly: true });
    });
  });
});
