/**
 * initAgents — the agent list a workspace's `/api/init` describes.
 *
 * Every agent is an agent-feature channel (server ChannelService.channelToAgent),
 * and every job's chat is one, so a mature workspace carries ~1,000 of them.
 * A server answering `agents=ids` sends each only once — as its channel in
 * `unifiedChannels` — and names the agents this viewer may see in `agentIds`
 * (agent visibility is narrower than channel visibility). `agents` then holds
 * only the visible agents whose channel was not sent (a private channel the
 * viewer may not open), which still arrive whole.
 *
 * An older server sends no `agentIds` and every visible agent in `agents`.
 */
import { agentFromChannel } from '../stores/channelStore';
import type { Agent, Channel } from '@runhq/server-protocol';

export interface InitAgentsPayload {
  agents: Agent[];
  agentIds?: string[];
  unifiedChannels?: Channel[];
}

export function agentsFromInit(data: InitAgentsPayload): Agent[] {
  if (!Array.isArray(data.agentIds)) return data.agents;
  const channels = new Map((data.unifiedChannels ?? []).map((ch) => [ch.id, ch]));
  const sentWhole = new Map(data.agents.map((a) => [a.id, a]));
  const agents: Agent[] = [];
  for (const id of data.agentIds) {
    const whole = sentWhole.get(id);
    if (whole) {
      agents.push(whole);
      continue;
    }
    const channel = channels.get(id);
    // Named but neither sent whole nor as a channel: the server never does
    // this, and there is nothing to build the agent from.
    if (channel) agents.push(agentFromChannel(channel));
  }
  return agents;
}
