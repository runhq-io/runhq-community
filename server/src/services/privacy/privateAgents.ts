/**
 * A private browser job's agent is no room's member (services/privacy/JobPrivacy.ts): in a room, group chat would run it
 * on teammates' messages and put its status, task, result and memory in the coordinator's prompt. Wired once at boot:
 * every link path asks the predicate from then on, and links made before the rule existed are removed.
 */
import type { ChannelService } from '../ChannelService.js';
import type { JobPrivacy } from './JobPrivacy.js';

export function keepPrivateAgentsOutOfRooms(
  channelService: Pick<ChannelService, 'setPrivateAgents' | 'removeAgentFromAllRooms'>,
  privacy: Pick<JobPrivacy, 'privateJobOf' | 'privateJobIds'>,
  channelOf: (jobId: string) => string | null | undefined,
  log: (msg: string) => void = () => {},
): void {
  channelService.setPrivateAgents((agentChannelId) => privacy.privateJobOf(agentChannelId) !== null);
  for (const jobId of privacy.privateJobIds()) {
    const agentChannelId = channelOf(jobId);
    if (!agentChannelId) continue;
    const rooms = channelService.removeAgentFromAllRooms(agentChannelId);
    if (rooms.length > 0) log(`[privacy] Removed private job ${jobId}'s agent from ${rooms.length} room(s)`);
  }
}
