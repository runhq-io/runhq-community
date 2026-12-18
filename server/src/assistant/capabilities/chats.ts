/**
 * Chats as capabilities (spec, "Chats are capabilities"): which chats the
 * caller can see, and one chat's messages — by default the chat the turn is
 * running in. Unattended, only live lines members wrote survive (R94), as the
 * turn's own transcript does — and a chat that backs an untrusted job (a
 * coder working a visitor's ticket, named after the visitor's title) keeps
 * its name and its messages away from the turn, as `read_job_chat` does.
 */
import { z } from 'zod/v4';
import { renderMentionsAsText, type Channel, type ChatChannelMessage } from '@runhq/server-protocol';
import { describeUploadMarkers } from '../chatUploads.js';
import { defineCapability } from './defineCapability.js';
import { chatAccess, chatIdOf } from './guards.js';
import type { Capability, CapabilityGroup } from './types.js';

const MAX_CHATS = 100;
const MAX_MESSAGES = 50;

export interface ChatsDeps {
  /** Every chat channel on this server (ChannelService.list). Visibility is filtered here, per caller. */
  listChannels: () => Channel[];
  /**
   * The last message time per channel id (ChannelService.getLastChatMessageTimes),
   * batched over the ids `list_chats` is about to show. `Channel.updatedAt` only
   * moves on metadata edits (never on a new message), so it is only the
   * fallback for a chat with no messages yet.
   */
  lastMessageTimes: (channelIds: string[]) => Record<string, string>;
  /**
   * Whether the chat backs a job whose `untrusted` flag is set (one started
   * from a visitor's ticket): its name carries the visitor's words, and its
   * messages answer them.
   */
  untrustedChat: (channelId: string) => boolean;
}

const UNTRUSTED_CHAT_REFUSAL = "This chat works a visitor's ticket; reading it needs a person at the keyboard.";

export const CHATS_GROUP: CapabilityGroup = {
  id: 'chats',
  describe:
    'Chats are the rooms of this server: agent chats, team rooms and job chats. Reads: list_chats (the chats you can see, newest ' +
    'activity first), read_chat (one chat\'s recent messages — the chat this turn is in unless you pass channelId).',
};

const ChatRow = z.object({
  id: z.string(),
  name: z.string(),
  projectId: z.string().nullable(),
  type: z.string(),
  agentChat: z.boolean(),
  lastActivityAt: z.string(),
  /** Set, with `name` blanked, when an unattended turn may not read the name (a visitor wrote it). */
  withheld: z.literal('unattended').optional(),
});

const Message = z.object({
  author: z.string(),
  authorKind: z.enum(['member', 'agent', 'automation', 'other']),
  at: z.string(),
  deleted: z.boolean(),
  text: z.string(),
});

const ReadChatOutput = z.object({ chat: z.object({ id: z.string(), name: z.string() }), messages: z.array(Message) });

function authorKind(m: ChatChannelMessage, memberName: (id: string) => string | undefined): z.infer<typeof Message>['authorKind'] {
  if (m.agentChannelId) return 'agent';
  if ((m.metadata as { chatAutomation?: unknown } | null | undefined)?.chatAutomation === true) return 'automation';
  return memberName(m.userId) !== undefined ? 'member' : 'other';
}

export function buildChatCapabilities(deps: ChatsDeps): Capability[] {
  const listChats = defineCapability({
    name: 'list_chats',
    group: 'chats',
    kind: 'read',
    label: 'Listing chats',
    description:
      `The chats you can see on this server, newest activity first (at most ${MAX_CHATS}): id, name, project, type, whether it is an ` +
      'agent chat, last activity. Pass projectId to narrow to one project. Use the id with read_chat.',
    input: z.object({ projectId: z.string().optional() }),
    output: z.object({ chats: z.array(ChatRow), truncated: z.boolean() }),
    guards: { none: 'visibility is per chat: the list keeps only chats the caller holds view_channel on' },
    // Unattended: a chat backing an untrusted job is named after a visitor's
    // ticket — keep the row (and its id, so a person can be pointed at it),
    // blank the name.
    withhold: (result) => ({
      ...result,
      chats: result.chats.map((c) => (deps.untrustedChat(c.id) ? { ...c, name: '', withheld: 'unattended' as const } : c)),
    }),
    run: async ({ projectId }, ctx) => {
      const visible = deps.listChannels()
        .filter((c) => (projectId ? c.projectId === projectId : true))
        .filter((c) => ctx.reads.hasChannelPermission(ctx.caller, c.id, 'view_channel'));
      // Channel.updatedAt only moves on metadata edits, never on a new
      // message — one batched read over just the visible ids gives the real
      // last-message time, falling back to updatedAt for a chat with none.
      const lastMessageAt = deps.lastMessageTimes(visible.map((c) => c.id));
      const activityAt = (c: Channel) => lastMessageAt[c.id] ?? c.updatedAt;
      const ordered = [...visible].sort((a, b) => Date.parse(activityAt(b)) - Date.parse(activityAt(a)));
      const chats = ordered.slice(0, MAX_CHATS).map((c) => ({
        id: c.id, name: c.name, projectId: c.projectId ?? null, type: c.type, agentChat: c.assistantAgentId != null, lastActivityAt: activityAt(c),
      }));
      return { ok: true, result: { chats, truncated: ordered.length > MAX_CHATS }, summary: `Listed ${chats.length} chat${chats.length === 1 ? '' : 's'}` };
    },
  });

  const readChat = defineCapability({
    name: 'read_chat',
    group: 'chats',
    kind: 'read',
    label: 'Reading a chat',
    description:
      `The most recent messages of one chat, oldest first (at most ${MAX_MESSAGES}), each with its author and whether that author is a ` +
      'member, an agent, an automation, or someone else (e.g. a visitor). Reads the chat this turn is running in unless you pass channelId (from list_chats).',
    input: z.object({ channelId: z.string().optional(), limit: z.number().optional() }),
    output: ReadChatOutput,
    guards: [chatAccess('view_channel')],
    // R94: with nobody at the keyboard, only live lines members wrote.
    withhold: (result) => ({ ...result, messages: result.messages.filter((m) => m.authorKind === 'member' && !m.deleted) }),
    // The guard already resolved the chat and checked it exists and is visible;
    // run resolves the same id from the same parsed input.
    run: async (input, ctx) => {
      const channelId = chatIdOf(input, ctx)!;             // chatAccess refused every call without one
      if (ctx.unattended && deps.untrustedChat(channelId)) return { ok: false, refusal: { code: 'forbidden', message: UNTRUSTED_CHAT_REFUSAL } };
      const channel = ctx.reads.getChannel(channelId)!;    // …and every call for a chat that does not exist
      const n = Math.max(1, Math.min(MAX_MESSAGES, Math.floor(input.limit ?? MAX_MESSAGES)));
      const messages = ctx.reads.roomMessages(channelId, n).map((m) => ({
        author: m.userName,
        authorKind: authorKind(m, ctx.reads.memberName),
        at: m.createdAt,
        deleted: m.deleted === true,
        text: m.deleted ? '(deleted)' : describeUploadMarkers(renderMentionsAsText(m.content, ctx.reads.memberName)),
      }));
      return { ok: true, result: { chat: { id: channel.id, name: channel.name }, messages }, summary: `Read ${messages.length} message${messages.length === 1 ? '' : 's'} from #${channel.name}` };
    },
  });

  return [listChats, readChat];
}
