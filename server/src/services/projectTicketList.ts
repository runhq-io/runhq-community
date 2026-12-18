/**
 * projectTicketList — the list a project's tickets are filed in.
 *
 * Tickets are filed by PROJECT: the client names the project and the workspace
 * picks the list, because only the workspace knows it for certain (a client's
 * channel store can be missing it — a project created a moment ago, a snapshot
 * that came without it — and a ticket button must not depend on that).
 *
 * Every project is created with its ticket list (`DEFAULT_PROJECT_CHANNELS`,
 * `POST /tanks`). A project left without one (an older project, a list
 * deleted by hand) gets it back here, the same way it was first made, rather
 * than filing a ticket that would show on no list.
 */
import { DEFAULT_PROJECT_CHANNELS, type Channel } from '@runhq/server-protocol';
import type { ChannelService } from './ChannelService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';

export interface ProjectTicketListDeps {
  serverId: string;
  channelService: Pick<ChannelService, 'list' | 'create'>;
  /** Whether the project exists on this workspace: a list is never made for an unknown id. */
  projectExists: (projectId: string) => boolean;
  eventBus?: Pick<ServerEventBus, 'emit'> | null;
}

const TICKET_LIST = DEFAULT_PROJECT_CHANNELS.find((def) => def.type === 'todo')!;

/** The project's ticket list, made when it has none. Null only for a project this workspace does not have. */
export function projectTicketList(deps: ProjectTicketListDeps, projectId: string): Channel | null {
  const existing = deps.channelService.list(deps.serverId, { projectId, type: 'todo' })[0];
  if (existing) return existing;
  if (!deps.projectExists(projectId)) return null;
  const created = deps.channelService.create({
    serverId: deps.serverId,
    name: TICKET_LIST.name,
    type: TICKET_LIST.type,
    projectId,
    enabledFeatures: [...TICKET_LIST.enabledFeatures],
  }, 'system', 'System');
  console.log(`[Tickets] Project ${projectId} had no ticket list; created ${created.id}`);
  deps.eventBus?.emit('channel:change', created, 'created');
  return created;
}
