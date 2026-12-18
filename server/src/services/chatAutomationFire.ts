/**
 * A scheduled fire, arriving from the cloud.
 *
 * `/api/internal/cron-fire` answers ACCEPTANCE, not an outcome: /be's dispatch
 * times out in ten seconds and an unattended turn can take minutes. So
 * everything that makes a fire impossible is decided HERE, synchronously,
 * before the turn is let go behind the answer:
 *
 *  - the chat is gone on this workspace, or the automation is not this chat's
 *    (a row the cloud kept after a delete, or one synced by another
 *    workspace) — a 404, so /be sees a hard failure rather than counting a
 *    fire that went nowhere;
 *  - the automation is disarmed — a skip;
 *  - the chat is already running a turn — a SKIP, never a queue. An
 *    every-minute schedule with a five-minute turn must not build a backlog;
 *    the next fire gets a fresh chance. This is the same rule the job owner's
 *    `active_run` branch applies.
 *
 * Extracted from the wiring so the contract can be tested without a booted
 * server: `server.ts` builds it from the real services, the wiring test builds
 * it from the same shape.
 */

import { CHAT_FIRE_UNKNOWN_CHANNEL } from '../workflow/cronFire.js';
import type { ChatAutomation } from '@runhq/server-protocol';

export interface ChatAutomationFireDeps {
  /** Does this chat exist on this workspace? `ChannelService.get`, as a boolean. */
  channelExists: (channelId: string) => boolean;
  /** The automation the cloud's `triggerNodeId` names. */
  getAutomation: (automationId: string) => ChatAutomation | null;
  /** Is a turn already running in this chat? `AssistantService.isChannelBusy`. */
  isChannelBusy: (channelId: string) => boolean;
  /** Start the turn. NOT awaited — the answer must not wait for it. */
  fire: (automationId: string) => Promise<unknown>;
  log?: (message: string, err?: unknown) => void;
}

export type ChatAutomationFireResponse = { accepted: boolean; reason?: string };

export function makeFireChatAutomation(deps: ChatAutomationFireDeps) {
  const log = deps.log ?? ((message: string, err?: unknown) => console.error(`[ChatAutomations] ${message}`, err ?? ''));

  return async function fireChatAutomation(
    input: { channelId: string; automationId: string; fireTime: string },
  ): Promise<ChatAutomationFireResponse> {
    const { channelId, automationId } = input;
    if (!deps.channelExists(channelId)) return { accepted: false, reason: CHAT_FIRE_UNKNOWN_CHANNEL };

    const automation = deps.getAutomation(automationId);
    // An automation that is gone, or that belongs to another chat, cannot be
    // served here either — same hard failure, for the same reason.
    if (!automation || automation.channelId !== channelId) {
      return { accepted: false, reason: CHAT_FIRE_UNKNOWN_CHANNEL };
    }
    if (!automation.enabled) return { accepted: false, reason: 'disabled' };
    if (deps.isChannelBusy(channelId)) return { accepted: false, reason: 'busy' };

    void deps.fire(automationId).catch((err) => log(`scheduled fire of ${automationId} threw`, err));
    return { accepted: true };
  };
}
