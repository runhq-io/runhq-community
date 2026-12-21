import { describe, expect, it, vi } from 'vitest';
import { ClaudeModelList, LAST_NEW_JOB_CODER_KEY, NewJobCoders } from './newJobCoders.js';
import type { ClaudeModelOption } from '../claudeSessions/sessionSettings.js';

const model = (value: string, displayName = value): ClaudeModelOption => ({ value, resolvedModel: value, displayName, description: '' });

function harness(opts: { claude?: ClaudeModelOption[]; codex?: ClaudeModelOption[]; stored?: Record<string, string> } = {}) {
  const store = new Map<string, string>(Object.entries(opts.stored ?? {}).map(([k, v]) => [`u1:${k}`, v]));
  const coders = new NewJobCoders({
    coderKinds: () => [
      { kind: 'claude', label: 'Claude Code', loggedIn: true },
      { kind: 'codex', label: 'Codex', loggedIn: false },
    ],
    claudeModels: async () => opts.claude ?? [model('default', 'Default'), model('opus', 'Opus'), model('sonnet', 'Sonnet')],
    codexModels: () => opts.codex ?? [model('default', 'Default'), model('gpt-6-astra', 'GPT-6-Astra')],
    preferences: {
      get: (userId, key) => store.get(`${userId}:${key}`) ?? null,
      set: (userId, key, value) => { store.set(`${userId}:${key}`, value); },
    },
  });
  return { coders, store };
}

describe('NewJobCoders', () => {
  it('offers both coders with their sign-in state and their CLI model lists', async () => {
    const { coders } = harness();
    const options = await coders.options('u1');
    expect(options.coders.map((c) => [c.kind, c.loggedIn, c.models.map((m) => m.value)])).toEqual([
      ['claude', true, ['default', 'opus', 'sonnet']],
      ['codex', false, ['default', 'gpt-6-astra']],
    ]);
    expect(options.last).toBeNull();
  });

  it('remembers the pick a job was started on, per person', async () => {
    const { coders } = harness();
    coders.remember('u1', { kind: 'codex', model: 'gpt-6-astra' });
    expect((await coders.options('u1')).last).toEqual({ kind: 'codex', model: 'gpt-6-astra' });
    expect((await coders.options('u2')).last).toBeNull();
  });

  it('a remembered model the CLI no longer lists opens on that coder’s default', async () => {
    const { coders } = harness({ stored: { [LAST_NEW_JOB_CODER_KEY]: JSON.stringify({ kind: 'claude', model: 'opus-old' }) } });
    expect((await coders.options('u1')).last).toEqual({ kind: 'claude', model: null });
  });

  it('ignores a stored pick it cannot read', async () => {
    const { coders } = harness({ stored: { [LAST_NEW_JOB_CODER_KEY]: '{nope' } });
    expect((await coders.options('u1')).last).toBeNull();
  });

  describe('parse', () => {
    it('no pick is no pick', async () => {
      const { coders } = harness();
      expect(await coders.parse(undefined)).toEqual({ ok: true, choice: null });
    });

    it('accepts a listed model, and reads "default" as the coder’s default', async () => {
      const { coders } = harness();
      expect(await coders.parse({ kind: 'codex', model: 'gpt-6-astra' })).toEqual({ ok: true, choice: { kind: 'codex', model: 'gpt-6-astra' } });
      expect(await coders.parse({ kind: 'claude', model: 'default' })).toEqual({ ok: true, choice: { kind: 'claude', model: null } });
      expect(await coders.parse({ kind: 'claude', model: null })).toEqual({ ok: true, choice: { kind: 'claude', model: null } });
    });

    it('refuses a model the coder does not list — an unknown --model kills claude at startup', async () => {
      const { coders } = harness();
      expect(await coders.parse({ kind: 'claude', model: 'gpt-6-astra' })).toMatchObject({ ok: false });
      expect(await coders.parse({ kind: 'claude', model: '--dangerous' })).toMatchObject({ ok: false });
    });

    it('refuses an unknown coder or a malformed pick', async () => {
      const { coders } = harness();
      expect(await coders.parse({ kind: 'gemini', model: null })).toMatchObject({ ok: false });
      expect(await coders.parse('claude')).toMatchObject({ ok: false });
      expect(await coders.parse({ kind: 'claude', model: 5 })).toMatchObject({ ok: false });
    });
  });
});

describe('ClaudeModelList', () => {
  it('probes once for concurrent first uses, then answers from what it holds', async () => {
    const probe = vi.fn(async () => ({ models: [model('opus')] }));
    const list = new ClaudeModelList(probe);
    const [a, b] = await Promise.all([list.list(), list.list()]);
    expect(a).toEqual([model('opus')]);
    expect(b).toEqual([model('opus')]);
    await list.list();
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('a failed probe is tried again next time, not remembered', async () => {
    const probe = vi.fn()
      .mockResolvedValueOnce({ error: 'no claude' })
      .mockResolvedValueOnce({ models: [model('sonnet')] });
    const list = new ClaudeModelList(probe);
    expect(await list.list()).toEqual([]);
    expect(await list.list()).toEqual([model('sonnet')]);
  });

  it('a list the server is told of replaces the probed one', async () => {
    const list = new ClaudeModelList(async () => ({ models: [model('opus')] }));
    await list.list();
    list.set([model('opus-6')]);
    expect(await list.list()).toEqual([model('opus-6')]);
  });
});
