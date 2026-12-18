import { describe, expect, it } from 'vitest';
import type { Agent, Channel } from '@runhq/server-protocol';
import { agentFromChannel } from '../stores/channelStore';
import { agentsFromInit } from './initAgents';

const channel = (id: string, over: Partial<Channel> = {}): Channel => ({
  id, serverId: 'srv', name: 'claude coder', description: null, type: 'chat', enabledFeatures: ['agent'],
  previewUrl: null, isPrivate: false, projectId: null, categoryId: null, sortOrder: 0, createdBy: null,
  createdByName: null, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-02T00:00:00.000Z',
  agentConfig: { model: 'opus', character: 'bot', runtime: 'peonbot' },
  agentRuntime: { channelId: id, status: 'working', objective: 'ship it' },
  ...over,
} as unknown as Channel);

describe('agentsFromInit', () => {
  it('an older server: the agents it sent, as sent', () => {
    const agents = [{ id: 'agent_1' }] as Agent[];
    expect(agentsFromInit({ agents, unifiedChannels: [channel('agent_1')] })).toBe(agents);
  });

  it('builds every named agent from the channel it already sent — the same Agent the server would have', () => {
    const ch = channel('agent_1');
    const [agent] = agentsFromInit({ agents: [], agentIds: ['agent_1'], unifiedChannels: [ch, channel('agent_2')] });
    expect(agent).toEqual(agentFromChannel(ch));
    expect(agent).toMatchObject({ id: 'agent_1', name: 'claude coder', model: 'opus', status: 'working', objective: 'ship it' });
  });

  it('names only what the viewer may see: a channel it was sent is no agent unless named', () => {
    const agents = agentsFromInit({ agents: [], agentIds: ['agent_1'], unifiedChannels: [channel('agent_1'), channel('agent_2')] });
    expect(agents.map((a) => a.id)).toEqual(['agent_1']);
  });

  it('keeps an agent sent whole because its channel was not (a private channel)', () => {
    const whole = { id: 'agent_private', name: 'secret' } as Agent;
    const agents = agentsFromInit({ agents: [whole], agentIds: ['agent_1', 'agent_private'], unifiedChannels: [channel('agent_1')] });
    expect(agents.map((a) => a.id)).toEqual(['agent_1', 'agent_private']);
    expect(agents[1]).toBe(whole);
  });
});
