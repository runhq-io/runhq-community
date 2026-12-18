/**
 * The one table of refusal wording, keyed by code AND by whether a person is
 * at the keyboard — a scheduled run must never be told to reload a page
 * (standing-orders probe, 2026-09-24, scenario E).
 */
import type { ServerToolResult } from '../AssistantToolRegistry.js';
import type { Refusal, RefusalCode } from './types.js';

const SENTENCES: Record<RefusalCode, { attended: string; unattended: string }> = {
  forbidden: {
    attended: 'You do not have access to this.',
    unattended: 'The person who set up this automation does not have access to this.',
  },
  owner_required: {
    attended: 'Only the server owner can do this.',
    unattended: 'Only the server owner can do this, and this automation was not set up by the owner.',
  },
  admin_required: {
    attended: 'Only a server administrator can do this.',
    unattended: 'Only a server administrator can do this, and this automation was not set up by one.',
  },
  credit_exhausted: {
    attended: 'The AI credit for this server is used up.',
    unattended: 'The AI credit for this server is used up, so this run could not do it.',
  },
  feature_disabled: {
    attended: 'This feature is not enabled for this server.',
    unattended: 'This feature is not enabled for this server.',
  },
  not_connected: {
    attended: 'This is not connected yet.',
    unattended: 'This is not connected yet; someone has to connect it before an automation can use it.',
  },
  project_not_found: {
    attended: 'This project has no widget yet.',
    unattended: 'This project has no widget yet.',
  },
  not_found: {
    attended: 'That does not exist, or you cannot see it.',
    unattended: 'That does not exist, or the person who set up this automation cannot see it.',
  },
  invalid_input: {
    attended: 'The request was not valid.',
    unattended: 'The request was not valid.',
  },
  unavailable: {
    attended: 'This could not be read right now.',
    unattended: 'This could not be read during this run. Explain what happened in the chat.',
  },
};

export function refusalResult(label: string, refusal: Refusal, unattended: boolean): ServerToolResult {
  const error = refusal.message ?? SENTENCES[refusal.code][unattended ? 'unattended' : 'attended'];
  return { ok: false, result: { error, refusal: refusal.code }, summary: `${label} refused (${refusal.code})` };
}
