import { describe, expect, it } from 'vitest';
import type { AgentEntity } from '@runhq/server-protocol';
import { ensureBuiltInAgents, pickCoderAgent, pickSupportAgent } from './builtInAgents.js';
import { resolveDefaultJobAgent } from './defaultJobAgent.js';

const agent = (id: string, starterTemplate: string | null, sortOrder = 0) =>
  ({ id, name: id, starterTemplate, sortOrder }) as unknown as AgentEntity;

function workspace(initial: AgentEntity[], jobAgentId: string | null = null) {
  const agents = [...initial];
  const settings = { jobAgentId };
  const deps = {
    serverId: 'srv',
    agentEntityService: {
      list: () => agents,
      get: (id: string) => agents.find((a) => a.id === id) ?? null,
      create: (input: { name: string; template?: string; sortOrder?: number }) => {
        const made = agent(input.name, input.template ?? null, input.sortOrder ?? 0);
        agents.push(made);
        return made;
      },
    },
    serverSettingsService: {
      getDefaultJobAgentId: () => settings.jobAgentId,
      update: (_: string, input: { defaultJobAgentId?: string | null }) => {
        settings.jobAgentId = input.defaultJobAgentId ?? null;
        return {};
      },
    },
  };
  return { agents, settings, deps: deps as unknown as Parameters<typeof ensureBuiltInAgents>[0] };
}

describe('pickCoderAgent', () => {
  it('prefers Claude Code over its variant and over Codex, whatever the order', () => {
    const agents = [agent('codex', 'codex', 0), agent('auto-pr', 'claude-code-widget', 1), agent('claude', 'claude-code', 2)];
    expect(pickCoderAgent(agents)?.id).toBe('claude');
    expect(pickCoderAgent(agents.slice(0, 2))?.id).toBe('auto-pr');
    expect(pickCoderAgent(agents.slice(0, 1))?.id).toBe('codex');
  });

  it('never offers a non-coder', () => {
    expect(pickCoderAgent([agent('support', 'support'), agent('general', 'general')])).toBeNull();
  });
});

describe('pickSupportAgent', () => {
  it('goes by the template, not the name, first by sort order', () => {
    expect(pickSupportAgent([agent('second', 'support', 2), agent('first', 'support', 1), agent('Support', 'general', 0)])?.id).toBe('first');
  });
});

describe('ensureBuiltInAgents', () => {
  it('makes both for a workspace with neither, after what it has, and records the coder', () => {
    const { agents, settings, deps } = workspace([agent('mine', 'general', 4)]);
    const { created, changed } = ensureBuiltInAgents(deps);
    expect(changed).toBe(true);
    expect(created.map((a) => [a.name, a.starterTemplate, a.sortOrder])).toEqual([
      ['Claude Coder', 'claude-code', 5],
      ['Support', 'support', 6],
    ]);
    expect(settings.jobAgentId).toBe(agents.find((a) => a.name === 'Claude Coder')?.id);
  });

  it('adopts the coder and support agent a workspace already has', () => {
    const { settings, deps } = workspace([agent('jev', 'claude-code'), agent('suha', 'support')]);
    expect(ensureBuiltInAgents(deps)).toEqual({ created: [], changed: true });
    expect(settings.jobAgentId).toBe('jev');
  });

  it('keeps the job agent a workspace settled on, even a non-coder', () => {
    const { settings, deps } = workspace([agent('claude', 'claude-code'), agent('custom', 'general'), agent('s', 'support')], 'custom');
    expect(ensureBuiltInAgents(deps)).toEqual({ created: [], changed: false });
    expect(settings.jobAgentId).toBe('custom');
  });

  it('replaces a job agent that was deleted', () => {
    const { settings, deps } = workspace([agent('claude', 'claude-code'), agent('s', 'support')], 'gone');
    expect(ensureBuiltInAgents(deps).changed).toBe(true);
    expect(settings.jobAgentId).toBe('claude');
  });

  it('changes nothing on the next boot', () => {
    const { deps } = workspace([]);
    ensureBuiltInAgents(deps);
    expect(ensureBuiltInAgents(deps)).toEqual({ created: [], changed: false });
  });
});

describe('resolveDefaultJobAgent', () => {
  it('falls to the coder when the recorded agent is gone or none is recorded', () => {
    for (const stored of ['gone', null]) {
      const { deps } = workspace([agent('s', 'support'), agent('claude', 'claude-code')], stored);
      expect(resolveDefaultJobAgent(deps.serverSettingsService, deps.agentEntityService, 'srv')?.id).toBe('claude');
    }
  });
});
