/**
 * The automations module — what this chat is waiting for.
 *
 * This is the module that lets a conversation continue without a person in
 * it. The agent starts a job, arms a trigger on that job's id, and the chat
 * picks itself back up when the job lands: merge it, then deploy it, because
 * that is what the person asked for before they walked away.
 *
 * Everything here is scoped to the ROOM the turn is running in
 * (`ctx.channelId`), because an automation fires as a turn in the chat that
 * armed it — that chat is the log. A turn with no room (the dock's direct
 * surface, an internal read) can arm nothing and says so rather than guessing
 * a channel.
 *
 * The permission gates are the chat's own, applied here exactly as the HTTP
 * routes apply them: arming is messaging (`send_messages`), reading is seeing
 * the room (`view_channel`), and cancelling is the person who armed it or
 * whoever manages the channel. A server tool runs with the caller's identity,
 * so it must not be a way around a route's gate.
 */

import {
  ACTION_TOOL,
  CHAT_TRIGGER_EVENTS,
  READ_TOOL,
  describeChatAutomation,
  type ChatAutomation,
  type ChatAutomationInput,
  type ChatTriggerEvent,
} from '@runhq/server-protocol';
import { ChatAutomationError } from '../../services/ChatAutomationService.js';
import type { ModuleDeps } from './index.js';
import { unavailable, type AssistantModule, type ServerTool, type ToolContext } from './types.js';

/**
 * The room this turn is running in — a room turn's channel, and null for a
 * dock turn or a tool run outside a turn, which can arm nothing.
 */
function channelOf(ctx: ToolContext): string | null {
  return typeof ctx.channelId === 'string' && ctx.channelId.length > 0 ? ctx.channelId : null;
}

/** The one sentence a turn with nowhere to arm an automation gets back. */
const NO_CHANNEL =
  'Automations belong to a chat, and this turn is not running in one. Ask the person to say this in an agent chat, or pass `channelId`.';

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * An instant the model may write either way round: epoch milliseconds, or an
 * ISO-8601 string (`2026-09-21T09:00:00Z`). Anything else is a refusal, not a
 * guess — a schedule that silently landed on the wrong day would be worse
 * than one that was not armed.
 */
export function parseInstant(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new ChatAutomationError(`${field} is not a time`);
    return Math.floor(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
    const parsed = Date.parse(trimmed);
    if (Number.isNaN(parsed)) {
      throw new ChatAutomationError(`${field} must be epoch milliseconds or an ISO-8601 time, not "${trimmed}"`);
    }
    return parsed;
  }
  throw new ChatAutomationError(`${field} must be epoch milliseconds or an ISO-8601 time`);
}

/** One automation, as the model reads it back. */
function row(automation: ChatAutomation, now: number): Record<string, unknown> {
  return {
    id: automation.id,
    kind: automation.kind,
    waitingFor: describeChatAutomation(automation, now),
    instruction: automation.instruction,
    enabled: automation.enabled,
    armedBy: automation.createdByName ?? automation.createdBy ?? null,
    fireCount: automation.fireCount,
    lastFiredAt: automation.lastFiredAt,
    lastError: automation.lastError,
  };
}

export function buildAutomationsModule(deps: Pick<ModuleDeps, 'chatAutomationService'>): AssistantModule {
  const service = deps.chatAutomationService;
  if (!service) throw new Error('buildAutomationsModule requires chatAutomationService');

  /** The room a tool acts on: the one it was given, else the one the turn is in. */
  const resolveChannel = (input: Record<string, unknown>, ctx: ToolContext): string | null =>
    str(input.channelId) ?? channelOf(ctx);

  const createTrigger: ServerTool = {
    definition: {
      name: 'create_chat_trigger',
      label: 'Arming a trigger',
      annotations: ACTION_TOOL,
      description:
        'Arm this chat to wake up when something happens, and carry on by itself. ' +
        'THIS is how a conversation continues without the person: start a job with create_job, then arm ' +
        "`job.finished` on the id it returns with the instruction for what comes next (\"merge it, then deploy to staging\"). " +
        'When the event happens, your instruction runs as a turn in this chat, so the whole chain reads back as one conversation. ' +
        `Events: ${CHAT_TRIGGER_EVENTS.join(', ')}. ` +
        'Name exactly what it is about — a jobId, taskId, prNumber or projectId; a trigger that names nothing is refused. ' +
        'A projectId alone is the standing form ("whenever anything here fails"), and needs `once: false`. ' +
        'A fired trigger runs UNATTENDED — nobody is at the keyboard and dialogs cannot open — so only arm work that can be ' +
        'finished without a person. If the next step needs a decision, say so in the chat instead of arming it.',
      input_schema: {
        type: 'object',
        properties: {
          event: { type: 'string', description: CHAT_TRIGGER_EVENTS.join(' | ') },
          jobId: { type: 'string', description: 'The job this is about — the usual case, straight from create_job.' },
          taskId: { type: 'string' },
          prNumber: { type: 'number', description: 'A pull request number, for pr.merged.' },
          projectId: { type: 'string', description: 'On its own: anything in this project. Use with once: false.' },
          instruction: { type: 'string', description: 'What you should do when it fires, written to yourself. Be specific; you will have no other context.' },
          once: { type: 'boolean', description: 'Default true — disarm after the first fire. false is a standing trigger.' },
          statuses: { type: 'array', items: { type: 'string' }, description: 'task.status only: the statuses that count (e.g. ["merged"]).' },
          failedOnly: { type: 'boolean', description: 'job.finished / deploy.finished: only a failure counts.' },
          channelId: { type: 'string', description: 'Defaults to this chat. Rarely needed.' },
        },
        required: ['event', 'instruction'],
      },
    },
    run: async (input, ctx) => {
      const channelId = resolveChannel(input, ctx);
      if (!channelId) return { ok: false, result: { error: NO_CHANNEL }, summary: 'No chat to arm' };
      if (!ctx.reads.hasChannelPermission(ctx.caller, channelId, 'send_messages')) {
        return { ok: false, result: { error: 'You cannot arm an automation in this chat.' }, summary: 'Permission denied' };
      }
      const request: ChatAutomationInput = {
        channelId,
        kind: 'trigger',
        instruction: String(input.instruction ?? ''),
        trigger: {
          event: str(input.event) as ChatTriggerEvent,
          scope: {
            ...(str(input.jobId) ? { jobId: str(input.jobId)! } : {}),
            ...(str(input.taskId) ? { taskId: str(input.taskId)! } : {}),
            ...(str(input.projectId) ? { projectId: str(input.projectId)! } : {}),
            ...(typeof input.prNumber === 'number' ? { prNumber: input.prNumber } : {}),
          },
          match: {
            ...(Array.isArray(input.statuses) ? { statuses: input.statuses as string[] } : {}),
            ...(input.failedOnly === true ? { failedOnly: true } : {}),
          },
          once: input.once !== false,
        },
      };
      return armed(() => service.create(request, { userId: ctx.caller.userId, userName: ctx.caller.userName }));
    },
  };

  const createSchedule: ServerTool = {
    definition: {
      name: 'create_chat_schedule',
      label: 'Arming a schedule',
      annotations: ACTION_TOOL,
      description:
        'Arm this chat to wake up at a time. Exactly one of `cron` (repeating, five fields) or `runAt` (a single instant) — ' +
        'not both. "in 30 minutes" and "at 6pm tomorrow" are `runAt`; "every weekday at 9" is `cron` "0 9 * * 1-5". ' +
        'Times are epoch milliseconds OR ISO-8601 strings. Give `timezone` (IANA, e.g. Europe/London) whenever the person named ' +
        'a wall-clock time, or the cron is read in the server\'s zone. `startsAt`/`endsAt` bound a repeating schedule; past `endsAt` it disables itself. ' +
        'When it fires, your instruction runs as a turn in this chat, UNATTENDED — nobody is at the keyboard, so arm only work that ' +
        'finishes on its own, and write the instruction as if you will have no other context, because you will not.',
      input_schema: {
        type: 'object',
        properties: {
          instruction: { type: 'string', description: 'What you should do each time it fires.' },
          cron: { type: 'string', description: 'Five-field cron, e.g. "0 9 * * 1-5". Repeats.' },
          runAt: { type: ['number', 'string'], description: 'Epoch ms or ISO-8601. Fires once, then disarms.' },
          timezone: { type: 'string', description: 'IANA zone the cron is read in.' },
          startsAt: { type: ['number', 'string'], description: 'The cron does not fire before this.' },
          endsAt: { type: ['number', 'string'], description: 'The automation disables itself after this.' },
          channelId: { type: 'string', description: 'Defaults to this chat. Rarely needed.' },
        },
        required: ['instruction'],
      },
    },
    run: async (input, ctx) => {
      const channelId = resolveChannel(input, ctx);
      if (!channelId) return { ok: false, result: { error: NO_CHANNEL }, summary: 'No chat to arm' };
      if (!ctx.reads.hasChannelPermission(ctx.caller, channelId, 'send_messages')) {
        return { ok: false, result: { error: 'You cannot arm an automation in this chat.' }, summary: 'Permission denied' };
      }
      return armed(() => {
        // Parsed inside `armed` so a badly written time is the same kind of
        // answer as a badly written cron: a refusal the model can correct.
        const runAt = parseInstant(input.runAt, 'runAt');
        const startsAt = parseInstant(input.startsAt, 'startsAt');
        const endsAt = parseInstant(input.endsAt, 'endsAt');
        const request: ChatAutomationInput = {
          channelId,
          kind: 'schedule',
          instruction: String(input.instruction ?? ''),
          schedule: {
            ...(str(input.cron) ? { cron: str(input.cron)! } : {}),
            ...(str(input.timezone) ? { timezone: str(input.timezone)! } : {}),
            ...(runAt !== undefined ? { runAt } : {}),
            ...(startsAt !== undefined ? { startsAt } : {}),
            ...(endsAt !== undefined ? { endsAt } : {}),
          },
        };
        return service.create(request, { userId: ctx.caller.userId, userName: ctx.caller.userName });
      });
    },
  };

  const listAutomations: ServerTool = {
    definition: {
      name: 'list_chat_automations',
      label: 'Reading what this chat is waiting for',
      annotations: READ_TOOL,
      description:
        'Everything armed on this chat: what each one waits for, its instruction, whether it is still armed, how often it has ' +
        'fired and why the last run did not work when it did not. Check this before arming a second copy of something, and ' +
        'when the person asks what you are waiting for.',
      input_schema: { type: 'object', properties: { channelId: { type: 'string' } } },
    },
    run: async (input, ctx) => {
      const channelId = resolveChannel(input, ctx);
      if (!channelId) return { ok: false, result: { error: NO_CHANNEL }, summary: 'No chat to read' };
      if (!ctx.reads.hasChannelPermission(ctx.caller, channelId, 'view_channel')) {
        return { ok: false, result: { error: 'You cannot see this chat.' }, summary: 'Permission denied' };
      }
      const now = Date.now();
      const automations = service.list(channelId).map((a) => row(a, now));
      const armedCount = automations.filter((a) => a.enabled === true).length;
      return {
        ok: true,
        result: { automations },
        summary: armedCount === 0 ? 'Nothing armed on this chat' : `${armedCount} armed on this chat`,
      };
    },
  };

  const cancelAutomation: ServerTool = {
    definition: {
      name: 'cancel_chat_automation',
      label: 'Cancelling an automation',
      annotations: ACTION_TOOL,
      description:
        'Take one automation away for good, by the id list_chat_automations gives. Use it when the person says to stop ' +
        'waiting for something, or when what it was waiting for can no longer happen. It cannot be undone — arm a new one instead.',
      input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    },
    run: async (input, ctx) => {
      const id = str(input.id);
      if (!id) return { ok: false, result: { error: 'id is required' }, summary: 'Missing id' };
      const automation = service.get(id);
      if (!automation) return { ok: false, result: { error: 'No such automation' }, summary: 'Unknown automation' };
      const isCreator = automation.createdBy !== null && automation.createdBy === ctx.caller.userId;
      if (!isCreator && !ctx.reads.hasChannelPermission(ctx.caller, automation.channelId, 'manage_channel')) {
        return { ok: false, result: { error: 'Only whoever armed it, or someone who manages the chat, can cancel it.' }, summary: 'Permission denied' };
      }
      service.delete(id);
      return {
        ok: true,
        result: { id, cancelled: true, was: describeChatAutomation(automation) },
        summary: `Cancelled ${describeChatAutomation(automation)}`,
      };
    },
  };

  return {
    id: 'automations',
    describe:
      'Automations are what a chat is WAITING for: a trigger (a job finishing, a task reaching a status, a PR merging, a deploy ' +
      'finishing) or a schedule (a time, once or on a cron). When one fires, its instruction runs as an unattended turn in the chat ' +
      'that armed it — which is how a conversation carries on after the person has gone: start a job, arm job.finished on it, and ' +
      'finish the work when it lands. Reads: list_chat_automations. Actions: create_chat_trigger, create_chat_schedule, cancel_chat_automation.',
    readiness: async (ctx) => {
      const channelId = channelOf(ctx);
      if (!channelId) {
        return unavailable('This turn is not in a chat, so it has nothing armed and can arm nothing.');
      }
      if (!ctx.reads.hasChannelPermission(ctx.caller, channelId, 'view_channel')) {
        return unavailable('You cannot see this chat.');
      }
      const automations = service.list(channelId);
      const armedRows = automations.filter((a) => a.enabled);
      const triggers = armedRows.filter((a) => a.kind === 'trigger').length;
      const schedules = armedRows.filter((a) => a.kind === 'schedule').length;
      const facts = { armed: armedRows.length, triggers, schedules, total: automations.length };
      if (armedRows.length === 0) {
        return {
          state: 'not_configured',
          summary: 'Nothing is armed on this chat — nothing scheduled here, and nothing being waited for.',
          missing: [],
          facts,
        };
      }
      const parts = [
        triggers > 0 ? `${triggers} trigger${triggers === 1 ? '' : 's'}` : null,
        schedules > 0 ? `${schedules} schedule${schedules === 1 ? '' : 's'}` : null,
      ].filter(Boolean);
      return {
        state: 'ready',
        summary: `This chat is waiting on ${parts.join(' and ')}: ${armedRows.map((a) => describeChatAutomation(a)).join('; ')}.`,
        missing: [],
        facts,
      };
    },
    tools: [createTrigger, createSchedule, listAutomations, cancelAutomation],
  };
}

/** A service refusal is the model's answer, not an exception — it can fix the input and retry. */
function armed(create: () => ChatAutomation): { ok: boolean; result: unknown; summary: string } {
  try {
    const automation = create();
    const waitingFor = describeChatAutomation(automation);
    return {
      ok: true,
      result: { id: automation.id, kind: automation.kind, waitingFor, instruction: automation.instruction },
      summary: `Armed: ${waitingFor}`,
    };
  } catch (err) {
    if (err instanceof ChatAutomationError) {
      return { ok: false, result: { error: err.message }, summary: 'Could not arm it' };
    }
    throw err;
  }
}
