import { describe, it, expect } from 'vitest';
import type { AgentEntity } from '@runhq/server-protocol';
import { AgentOptions, NoChatAgentError, type AgentOptionsDeps, type ChatAgent } from './AgentOptions.js';
import { NoModelProviderError } from '../services/modelProvider/ModelProvider.js';
import type { AssistantEngine } from './engines/AssistantEngine.js';

function agent(over: Partial<AgentEntity> & { id: string; name: string }): AgentEntity {
  return {
    serverId: 's1',
    character: 'woman',
    systemPrompt: null,
    model: null,
    enabledTools: [],
    runtime: 'peonbot',
    autoStartTasks: false,
    undeletable: false,
    sortOrder: 0,
    starterTemplate: 'general',
    createdAt: 1,
    updatedAt: 1,
    ...over,
  } as AgentEntity;
}

const SUHA = agent({ id: 'ag_suha', name: 'Suha', systemPrompt: 'Be brief.', sortOrder: 0 });
const CLAUDE = agent({ id: 'ag_claude', name: 'Claude Code', starterTemplate: 'claude-code', model: 'claude-opus-5', sortOrder: 1 });
const CODEX = agent({ id: 'ag_codex', name: 'Codex', starterTemplate: 'codex', model: 'gpt-5.5', sortOrder: 2 });

function fakeEngine(kind: AssistantEngine['kind'], tag: string): AssistantEngine & { tag: string } {
  return { kind, tag, run: async () => ({ reply: '' }) };
}

interface Harness {
  options: AgentOptions;
  apiCalls: Array<{ authToken: string | null; agent: ChatAgent }>;
  coderCalls: Array<{ kind: 'claude' | 'codex'; agent: ChatAgent }>;
}

/** `noHostedAi`: the owner's plan has no RunHQ AI (RunHQ Free), so the API engine is not there to run on. */
function makeOptions(agents: AgentEntity[], loggedIn: Partial<Record<'claude' | 'codex', boolean>> = {}, noHostedAi = false): Harness {
  const apiCalls: Harness['apiCalls'] = [];
  const coderCalls: Harness['coderCalls'] = [];
  const deps: AgentOptionsDeps = {
    agents: () => agents,
    loggedIn: (kind) => loggedIn[kind] ?? false,
    api: (authToken, agent) => { apiCalls.push({ authToken, agent }); return fakeEngine('api', 'api'); },
    coder: (kind, agent) => { coderCalls.push({ kind, agent }); return fakeEngine(kind, `coder:${kind}`); },
    ...(noHostedAi ? {
      usesHostedAi: () => false,
      signedInCoder: () => (['claude', 'codex'] as const).find((kind) => loggedIn[kind]) ?? null,
    } : {}),
  };
  return { options: new AgentOptions(deps), apiCalls, coderCalls };
}

describe('AgentOptions.list', () => {
  it('lists every agent — the engine from its template, the first one the default', () => {
    const { options } = makeOptions([SUHA, CLAUDE, CODEX], { claude: true, codex: false });
    expect(options.list()).toEqual([
      { id: 'ag_suha', name: 'Suha', character: 'woman', engine: 'api', model: null, available: true, isDefault: true },
      { id: 'ag_claude', name: 'Claude Code', character: 'woman', engine: 'claude', model: 'claude-opus-5', available: true, isDefault: false },
      { id: 'ag_codex', name: 'Codex', character: 'woman', engine: 'codex', model: 'gpt-5.5', available: false, unavailableReason: 'not_logged_in', isDefault: false },
    ]);
  });

  it('orders by sortOrder, then name — whatever order the store handed them over in', () => {
    const b = agent({ id: 'b', name: 'Bea', sortOrder: 1 });
    const a = agent({ id: 'a', name: 'Al', sortOrder: 1 });
    const z = agent({ id: 'z', name: 'Zed', sortOrder: 0 });
    const { options } = makeOptions([b, a, z]);
    expect(options.list().map((o) => o.id)).toEqual(['z', 'a', 'b']);
    expect(options.list().map((o) => o.isDefault)).toEqual([true, false, false]);
  });

  it('every claude-code* template is the claude engine; anything else runs on the API', () => {
    const widget = agent({ id: 'w', name: 'Widget coder', starterTemplate: 'claude-code-widget' as AgentEntity['starterTemplate'] });
    const general = agent({ id: 'g', name: 'General', starterTemplate: 'general' });
    const none = agent({ id: 'n', name: 'Legacy', starterTemplate: null });
    const { options } = makeOptions([widget, general, none], { claude: true });
    const byId = Object.fromEntries(options.list().map((o) => [o.id, [o.engine, o.available]]));
    expect(byId).toEqual({ w: ['claude', true], g: ['api', true], n: ['api', true] });
  });

  it('is empty when the server has no agents', () => {
    expect(makeOptions([]).options.list()).toEqual([]);
  });
});

describe('AgentOptions.isSelectable', () => {
  it('accepts null and any listed agent — logged in or not', () => {
    const { options } = makeOptions([SUHA, CODEX]);
    expect(options.isSelectable(null)).toBe(true);
    expect(options.isSelectable('ag_suha')).toBe(true);
    expect(options.isSelectable('ag_codex')).toBe(true);
  });

  it('rejects an id that is not one of the server\'s agents', () => {
    const { options } = makeOptions([SUHA]);
    expect(options.isSelectable('bogus')).toBe(false);
    expect(options.isSelectable('')).toBe(false);
  });
});

describe('AgentOptions.resolve', () => {
  it('null runs the default agent on its engine with the requester\'s token, no note', () => {
    const { options, apiCalls } = makeOptions([SUHA, CLAUDE], { claude: true });
    const r = options.resolve(null, 'tok-a');
    expect(r.engine.kind).toBe('api');
    expect(r.note).toBeNull();
    expect(r.agent).toEqual({ id: 'ag_suha', name: 'Suha', character: 'woman', systemPrompt: 'Be brief.', model: null, starterTemplate: 'general' });
    expect(r.option).toMatchObject({ id: 'ag_suha', engine: 'api', isDefault: true });
    expect(apiCalls).toEqual([{ authToken: 'tok-a', agent: r.agent }]);
  });

  it('a logged-in coder runs its own engine as itself, no note', () => {
    const { options, coderCalls, apiCalls } = makeOptions([SUHA, CLAUDE], { claude: true });
    const r = options.resolve('ag_claude', 'tok');
    expect((r.engine as { tag?: string }).tag).toBe('coder:claude');
    expect(r.option).toMatchObject({ id: 'ag_claude', engine: 'claude', model: 'claude-opus-5', available: true, isDefault: false });
    expect(r.agent.id).toBe('ag_claude');
    expect(r.note).toBeNull();
    expect(coderCalls).toEqual([{ kind: 'claude', agent: r.agent }]);
    expect(apiCalls).toEqual([]);
  });

  it('a coder whose CLI is not logged in stays the SAME agent, on the API engine, and says so', () => {
    const { options, coderCalls, apiCalls } = makeOptions([SUHA, CODEX], { codex: false });
    const r = options.resolve('ag_codex', 'tok');
    expect(r.engine.kind).toBe('api');
    // Who answers does not change — only how. The persona, name and model are Codex's.
    expect(r.agent).toMatchObject({ id: 'ag_codex', name: 'Codex', model: 'gpt-5.5' });
    expect(r.option).toMatchObject({ id: 'ag_codex', engine: 'codex', available: false, unavailableReason: 'not_logged_in' });
    expect(r.note).toBe('Codex runs on Codex, which is not logged in on this workspace, so it answered through the API.');
    expect(coderCalls).toEqual([]);
    expect(apiCalls).toEqual([{ authToken: 'tok', agent: r.agent }]);
  });

  it('names the CLI, not the agent, in the not-logged-in note', () => {
    const rex = agent({ id: 'ag_rex', name: 'Rex', starterTemplate: 'claude-code-widget' as AgentEntity['starterTemplate'] });
    const { options } = makeOptions([rex], { claude: false });
    expect(options.resolve('ag_rex', null).note).toBe('Rex runs on Claude Code, which is not logged in on this workspace, so it answered through the API.');
  });

  it('an agent that no longer exists falls back to the default and says so', () => {
    const { options } = makeOptions([SUHA, CLAUDE], { claude: true });
    const r = options.resolve('missing', 'tok');
    expect(r.engine.kind).toBe('api');
    expect(r.agent.id).toBe('ag_suha');
    expect(r.option.isDefault).toBe(true);
    expect(r.note).toBe('The agent this chat used no longer exists, so Suha answered.');
  });

  it('the default is whoever sorts first — a coder default runs on its CLI', () => {
    const { options, coderCalls } = makeOptions([CODEX, CLAUDE], { claude: true, codex: true });
    const r = options.resolve(null, 'tok');
    expect(r.agent.id).toBe('ag_claude');
    expect(coderCalls).toEqual([{ kind: 'claude', agent: r.agent }]);
  });

  it('a server with no agents cannot answer a chat: NoChatAgentError, for any id', () => {
    const { options } = makeOptions([]);
    expect(() => options.resolve(null, 'tok')).toThrow(NoChatAgentError);
    expect(() => options.resolve('anything', 'tok')).toThrow('This server has no agents yet — add one under Server settings › Agents.');
  });
});

describe('AgentOptions.resolve — stacked fallbacks', () => {
  it('a deleted agent whose default is a logged-out coder reads both notes', () => {
    const { options } = makeOptions([CODEX], { codex: false });
    const r = options.resolve('missing', 'tok');
    expect(r.engine.kind).toBe('api');
    expect(r.agent.id).toBe('ag_codex');
    expect(r.note).toBe(
      'The agent this chat used no longer exists, so Codex answered. ' +
      'Codex runs on Codex, which is not logged in on this workspace, so it answered through the API.',
    );
  });
});

describe('the job agent as the default', () => {
  const claude = agent({ id: 'claude', name: 'Claude Coder', starterTemplate: 'claude-code', sortOrder: 1 });
  const support = agent({ id: 'support', name: 'Support', sortOrder: 0 });
  const optionsWith = (defaultAgentId: string | null) => new AgentOptions({
    agents: () => [support, claude],
    defaultAgentId: () => defaultAgentId,
    loggedIn: () => true,
    api: () => fakeEngine('api', 'api'),
    coder: () => fakeEngine('claude', 'coder'),
  });

  it('answers a chat with no agent of its own, whatever the sort order, and is the one flagged', () => {
    const options = optionsWith('claude');
    expect(options.resolve(null, null).agent.id).toBe('claude');
    expect(options.list().filter((o) => o.isDefault).map((o) => o.id)).toEqual(['claude']);
  });

  it('falls back to the first agent when it is gone', () => {
    expect(optionsWith('gone').resolve(null, null).agent.id).toBe('support');
  });
});

describe('AgentOptions on a plan without RunHQ AI', () => {
  it('an API agent answers on the signed-in coder, as itself, and the reply says so', () => {
    const { options, apiCalls, coderCalls } = makeOptions([SUHA, CLAUDE], { codex: true }, true);
    const resolved = options.resolve('ag_suha', 'tok');
    expect((resolved.engine as AssistantEngine & { tag: string }).tag).toBe('coder:codex');
    expect(apiCalls).toEqual([]);
    expect(coderCalls).toEqual([{ kind: 'codex', agent: expect.objectContaining({ id: 'ag_suha', name: 'Suha', systemPrompt: 'Be brief.' }) }]);
    expect(resolved.agent.name).toBe('Suha');
    expect(resolved.note).toBe("Suha answered on Codex: this workspace's plan has no RunHQ AI.");
  });

  it('a coder agent whose CLI is not signed in answers on the other coder, never through the API', () => {
    const { options, apiCalls, coderCalls } = makeOptions([CLAUDE, CODEX], { codex: true }, true);
    const resolved = options.resolve('ag_claude', 'tok');
    expect(apiCalls).toEqual([]);
    expect(coderCalls.map((c) => [c.kind, c.agent.id])).toEqual([['codex', 'ag_claude']]);
    expect(resolved.note).toBe('Claude Code runs on Claude Code, which is not logged in on this workspace, so it answered on Codex.');
  });

  it("keeps the agent's model on a coder of the same vendor and drops it across vendors", () => {
    const sonnet = agent({ id: 'ag_api', name: 'Ana', model: 'claude-sonnet-5-5' });
    const onClaude = makeOptions([sonnet], { claude: true }, true);
    onClaude.options.resolve('ag_api', null);
    expect(onClaude.coderCalls[0]!.agent.model).toBe('claude-sonnet-5-5');
    const onCodex = makeOptions([sonnet, CLAUDE], { codex: true }, true);
    expect(onCodex.options.resolve('ag_api', null).agent.model).toBe('claude-sonnet-5-5');
    onCodex.options.resolve('ag_claude', null);
    expect(onCodex.coderCalls.map((c) => [c.kind, c.agent.model])).toEqual([['codex', null], ['codex', null]]);
  });

  it('a coder agent whose own CLI is signed in runs there, with nothing to note', () => {
    const { options, coderCalls } = makeOptions([CLAUDE], { claude: true }, true);
    expect(options.resolve('ag_claude', null).note).toBeNull();
    expect(coderCalls.map((c) => c.kind)).toEqual(['claude']);
  });

  it('with no coder signed in nobody can answer: the named state, and no engine is built', () => {
    const { options, apiCalls, coderCalls } = makeOptions([SUHA, CLAUDE], {}, true);
    expect(() => options.resolve('ag_suha', 'tok')).toThrow(NoModelProviderError);
    expect(() => options.resolve('ag_claude', 'tok')).toThrow(NoModelProviderError);
    expect(apiCalls).toEqual([]);
    expect(coderCalls).toEqual([]);
  });

  it('the picker marks an API agent unavailable only while no coder is signed in', () => {
    const availability = (loggedIn: Partial<Record<'claude' | 'codex', boolean>>) =>
      makeOptions([SUHA], loggedIn, true).options.list().map((o) => [o.available, o.unavailableReason]);
    expect(availability({})).toEqual([[false, 'not_logged_in']]);
    expect(availability({ claude: true })).toEqual([[true, undefined]]);
  });
});
