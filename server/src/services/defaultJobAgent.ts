/**
 * The workspace's job agent: the agent row a ticket is assigned to when it is
 * handed to the coder. It names the job; it does not define what the job runs
 * (WorkflowService.forkForJob builds every coding job from the templates).
 *
 * Nobody picks it. `ensureBuiltInAgents` records one on boot, and this resolver
 * is the one place that turns the record into an agent. The setting stores an
 * agent_entities id with no foreign key, so deleting that agent leaves a dangling
 * id; jobs then fall to the workspace's coder rather than failing to start.
 */
import type { AgentEntity } from '@runhq/server-protocol';
import type { AgentEntityService } from './AgentEntityService.js';
import type { ServerSettingsService } from './ServerSettingsService.js';
import { pickCoderAgent } from './builtInAgents.js';

export function resolveDefaultJobAgent(
  serverSettings: Pick<ServerSettingsService, 'getDefaultJobAgentId'>,
  agentEntities: Pick<AgentEntityService, 'get' | 'list'>,
  serverId: string,
): AgentEntity | null {
  const id = serverSettings.getDefaultJobAgentId(serverId);
  return (id ? agentEntities.get(id) : null) ?? pickCoderAgent(agentEntities.list(serverId));
}
