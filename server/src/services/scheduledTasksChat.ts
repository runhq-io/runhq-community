/**
 * The agent chat a carried-over task schedule lands in.
 *
 * When task scheduling was retired (see `db/migrateScheduledTodos.ts`), every
 * still-armed scheduled/delayed task had to keep firing. Its schedule became a
 * chat automation, and an automation belongs to a chat — so each project gets
 * ONE chat for them, named "Scheduled tasks", plus one server-wide chat for
 * tasks that belong to no project.
 *
 * It is an ordinary agent chat: the same shape `POST /chat/agent-chats` makes
 * (a public chat room with the `assistant` feature), so the person who opens it
 * can read what fired, ask why, and change or cancel the schedule by talking to
 * the agent — which is the whole point of moving scheduling here.
 *
 * Idempotent by NAME within a scope: the migration runs on every boot, and a
 * second run must find the chat it made the first time rather than pile up a
 * `scheduled-tasks-2`.
 */

import { AGENT_CHAT_FEATURES, isAgentChatRoom, type Channel } from '@runhq/server-protocol';

/** What the chat is called. `ChannelService.create` slugs it to `scheduled-tasks`. */
export const SCHEDULED_TASKS_CHAT_NAME = 'Scheduled tasks';
/** The slug that name becomes — what an existing chat is recognised by. */
export const SCHEDULED_TASKS_CHAT_SLUG = 'scheduled-tasks';

export interface ScheduledTasksChatDeps {
  serverId: string;
  /**
   * Every chat room of the server (`ChannelService.list(serverId, { type: 'chat' })`,
   * which already leaves out archived rooms — so a chat somebody archived is
   * not reused, it is replaced).
   */
  listChannels: () => Channel[];
  /** `ChannelService.create` — the same call the agent-chat route makes. */
  createChannel: (input: {
    name: string;
    serverId: string;
    type: 'chat';
    enabledFeatures: string[];
    isPrivate: boolean;
    projectId?: string;
  }) => Channel;
  /** Announce the new room to connected clients, as the route does. */
  onCreated?: (channel: Channel) => void;
}

/**
 * The id of the "Scheduled tasks" agent chat for a project (null = server-wide),
 * creating it the first time. Throws only if the channel service refuses to
 * create — the caller treats that as "leave this task alone".
 */
export function findOrCreateScheduledTasksChat(deps: ScheduledTasksChatDeps, projectId: string | null): string {
  const existing = deps.listChannels().find(
    (ch) => ch.name === SCHEDULED_TASKS_CHAT_SLUG
      && (ch.projectId ?? null) === projectId
      && isAgentChatRoom(ch),
  );
  if (existing) return existing.id;

  const channel = deps.createChannel({
    name: SCHEDULED_TASKS_CHAT_NAME,
    serverId: deps.serverId,
    type: 'chat',
    enabledFeatures: [...AGENT_CHAT_FEATURES],
    isPrivate: false,
    ...(projectId ? { projectId } : {}),
  });
  deps.onCreated?.(channel);
  return channel.id;
}
