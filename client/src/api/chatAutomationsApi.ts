import type {
  ChatAutomation,
  ChatAutomationKind,
  ChatScheduleSpec,
  ChatTriggerSpec,
} from '@runhq/server-protocol';
import { githubCall } from './githubApi';

/**
 * REST surface for a chat's automations — what an agent chat is WAITING FOR.
 *
 * An automation is one of two kinds (`packages/protocol/src/chatAutomation.ts`):
 * a TRIGGER (an event: a job finishing, a task reaching a status, a PR
 * merging, a deploy landing) or a SCHEDULE (an instant, or a cron inside an
 * optional window). They live on the workspace server beside the chat they
 * belong to, so these are workspace routes, reached with `githubCall` — the
 * generic authed-JSON helper (despite the name) that every per-project API
 * module uses, carrying the machine-routing pin and unwrapping the standard
 * `{ success, data }` envelope.
 *
 * `null` from any of these means the caller is NOT CONNECTED to a workspace
 * server (no session, no bridge) — not "no automations". The panel says so
 * rather than drawing an empty list that would be a lie.
 */

const channelPath = (channelId: string) =>
  `/api/chat/channels/${encodeURIComponent(channelId)}/automations`;
const automationPath = (automationId: string) =>
  `/api/chat/automations/${encodeURIComponent(automationId)}`;

/** Everything armed on one chat, as the server orders it. */
export const listChatAutomations = (channelId: string) =>
  githubCall<ChatAutomation[]>('GET', channelPath(channelId));

/**
 * What arming one takes. The server fills identity, timestamps and the
 * bookkeeping; `trigger` is partial because `once` has a default there.
 */
export interface CreateChatAutomationBody {
  kind: ChatAutomationKind;
  /** What the agent is told when it fires. */
  instruction: string;
  trigger?: Partial<ChatTriggerSpec>;
  schedule?: ChatScheduleSpec;
}

export const createChatAutomation = (channelId: string, body: CreateChatAutomationBody) =>
  githubCall<ChatAutomation>('POST', channelPath(channelId), body);

/**
 * What may be changed after the fact. Deliberately narrow: an automation's
 * KIND and what a trigger waits for are how it was armed — re-arm instead of
 * rewriting one into something else.
 */
export interface UpdateChatAutomationBody {
  enabled?: boolean;
  instruction?: string;
  schedule?: ChatScheduleSpec;
}

export const updateChatAutomation = (automationId: string, body: UpdateChatAutomationBody) =>
  githubCall<ChatAutomation>('PATCH', automationPath(automationId), body);

/**
 * Take an automation away.
 *
 * The route answers `{ success: true }` with no `data`, so the envelope
 * unwraps to `null` on a successful delete just as it does with no connection:
 * a RESOLVED call is the deletion, a refusal throws. The shape below is only
 * what a server that does answer with a payload would carry — nothing reads
 * it, and the list is re-read afterwards either way.
 */
export const deleteChatAutomation = (automationId: string) =>
  githubCall<{ deleted?: boolean }>('DELETE', automationPath(automationId));
