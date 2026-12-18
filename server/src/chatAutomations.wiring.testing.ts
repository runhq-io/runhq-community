/**
 * The chat-automation subsystem composed as `server.ts` composes it, over an
 * in-memory database: what the wiring tests (server.chatAutomations.wiring.test.ts,
 * and the cloud's cron-fire wiring in ee/) drive. `dispose()` stops the watcher
 * and closes the database.
 */
import { initDb, closeDb, getDb } from './db/index.js';
import { ServerEventBus } from './events/ServerEventBus.js';
import { ChannelService } from './services/ChannelService.js';
import { ChatChannelService } from './services/ChatChannelService.js';
import { ChatAutomationService } from './services/ChatAutomationService.js';
import { ChatAutomationRunner } from './services/ChatAutomationRunner.js';
import { ChatTriggerWatcher } from './services/ChatTriggerWatcher.js';
import { ChatActivityHub } from './assistant/ChatActivityHub.js';
import { chatCronSchedules } from './services/chatScheduleMirror.js';
import type { ChatActivity } from '@runhq/server-protocol';

export const WIRING_SERVER_ID = 'ws_wiring';
export const WIRING_OWNER = 'alice';

export interface ChatAutomationWiring {
  db: ReturnType<typeof getDb>;
  eventBus: ServerEventBus;
  channelService: ChannelService;
  chatChannelService: ChatChannelService;
  automations: ChatAutomationService;
  /** The agent chat the tests arm automations in. */
  channelId: string;
  /** The chat's posted messages, as the real `postSystemMessage` would write them. */
  posted: Array<{ channelId: string; content: string }>;
  /** Every unattended turn the runner asked for. */
  turns: Array<{ channelId: string; text: string; actor: { userId: string; userName: string } }>;
  /** Chats that answer "busy" to a turn. */
  busyChannels: Set<string>;
  runner: ChatAutomationRunner;
  watcher: ChatTriggerWatcher;
  /** What the cloud cron mirror was handed, in order. */
  synced: Array<{ owner: unknown; workflowVersion: number; schedules: unknown[] }>;
  chatActivity: ChatActivityHub;
  /** What the hub handed the socket layer (`chat:activity`), in order. */
  announced: Array<[string, ChatActivity]>;
  dispose(): void;
}

export function wireChatAutomations(): ChatAutomationWiring {
  initDb({ path: ':memory:' });
  const db = getDb();
  const eventBus = new ServerEventBus();
  const channelService = new ChannelService(db);
  const chatChannelService = new ChatChannelService(db);
  const channelId = chatChannelService.createChannel(WIRING_SERVER_ID, 'agent-chat').id;

  const synced: ChatAutomationWiring['synced'] = [];
  const cronSync = {
    scheduleSync: (owner: unknown, workflowVersion: number, schedules: unknown[]) =>
      synced.push({ owner, workflowVersion, schedules }),
  };

  // --- the composition server.ts performs, verbatim in shape ---------------
  const pushChatSchedules = (id: string): void => {
    cronSync.scheduleSync({ kind: 'chat', channelId: id }, 0, chatCronSchedules(automations.list(id)));
  };
  const announced: ChatAutomationWiring['announced'] = [];
  const chatActivity = new ChatActivityHub({
    armedCount: (id) => automations.armedCount(id),
    armedCounts: () => automations.armedCounts(),
    publish: (id, activity) => { announced.push([id, activity]); },
  });
  const automations: ChatAutomationService = new ChatAutomationService(db, WIRING_SERVER_ID, {
    onScheduleChanged: ({ channelId: id }) => pushChatSchedules(id),
    onArmedChanged: (id) => chatActivity.armedChanged(id),
  });

  const posted: ChatAutomationWiring['posted'] = [];
  const turns: ChatAutomationWiring['turns'] = [];
  const busyChannels = new Set<string>();
  const runner = new ChatAutomationRunner({
    automations,
    postSystemMessage: (id, content) => { posted.push({ channelId: id, content }); },
    runUnattendedTurn: async (req) => {
      turns.push(req);
      if (busyChannels.has(req.channelId)) return { status: 'busy', reply: null };
      return { status: 'done', reply: 'ok' };
    },
  });

  const watcher = new ChatTriggerWatcher({
    bus: eventBus,
    serverId: WIRING_SERVER_ID,
    automations,
    runner,
    projectOfChannel: (id) => channelService.get(id)?.projectId ?? null,
  });
  watcher.start();

  return {
    db, eventBus, channelService, chatChannelService, automations, channelId,
    posted, turns, busyChannels, runner, watcher, synced, chatActivity, announced,
    dispose() {
      watcher.stop();
      closeDb();
    },
  };
}
