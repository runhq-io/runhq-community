/**
 * Tool approvals: a `can_use_tool` ask for anything but the question tool,
 * held for a person to answer in the chat instead of refused on the spot.
 *
 * ## What the CLI sends (verified against claude 2.1.337)
 *
 * With `--permission-prompt-tool stdio`, every call the permission mode does
 * not allow by itself arrives as
 *
 *   { type:'control_request', request_id, request:{ subtype:'can_use_tool',
 *       tool_name:'Bash', display_name:'Bash',
 *       input:{ command:'echo hi > b.txt', description:'Write hi into b.txt' },
 *       description:'Write hi into b.txt',
 *       permission_suggestions:[
 *         { type:'addRules', rules:[{ toolName:'Bash', ruleContent:'echo hi *' }], behavior:'allow', destination:'localSettings' },
 *         { type:'addDirectories', directories:['/w'], destination:'session' } ],
 *       blocked_path:'/w/b.txt', tool_use_id:'toolu_…' } }
 *
 * and an Edit in `default` mode offers `{ type:'setMode', mode:'acceptEdits',
 * destination:'session' }`. ExitPlanMode arrives with
 * `requires_user_interaction: true` (its card is the plan itself).
 *
 * The answer is a `control_response` carrying a `PermissionResult`:
 *
 *   allow  { behavior:'allow', updatedInput, updatedPermissions? }
 *   deny   { behavior:'deny', message, interrupt? }
 *
 * `updatedPermissions` is how "Always allow" works: the CLI applies the
 * suggestions it offered (a rule written to `.claude/settings.local.json`, a
 * mode switch for the session) exactly as its own dialog's "don't ask again"
 * row does. Only the suggestions the CLI made are ever sent back — the chat
 * says "always", never which rule.
 *
 * ## The flags the card honours
 *
 * - `requires_user_interaction`: no one-tap approve. The chat card shows the
 *   whole request (it is the interaction surface the flag asks for), offers no
 *   "Always allow", and nothing outside the card (a push, the job list) may
 *   approve it.
 * - `suppress_always_allow_rule`: no persistent "don't ask again" row.
 * - `default_to_no`: approve is never the pre-selected choice.
 */

import type { ClaudeToolAsk } from './questionAsk.js';
import { isQuestionAsk } from './questionAsk.js';

/** How a person answered an approval. */
export type ClaudeApprovalDecision = 'allow' | 'allowAlways' | 'deny';

export function isClaudeApprovalDecision(value: unknown): value is ClaudeApprovalDecision {
  return value === 'allow' || value === 'allowAlways' || value === 'deny';
}

/** An ask this surface answers as an approval (everything but the question tool). */
export function isApprovalAsk(ask: ClaudeToolAsk): boolean {
  return !isQuestionAsk(ask);
}

/** Whether "Always allow" may be offered for this ask, and what it would send. */
export function alwaysAllowSuggestions(ask: ClaudeToolAsk): Record<string, unknown>[] | null {
  if (ask.requiresUserInteraction || ask.details.suppressAlwaysAllowRule) return null;
  const suggestions = ask.details.permissionSuggestions ?? [];
  return suggestions.length > 0 ? suggestions : null;
}

/** The longest string an approval card is sent; a Write of a whole file is shown in part. */
const MAX_INPUT_STRING = 16_000;
const MAX_INPUT_DEPTH = 6;
const MAX_INPUT_ENTRIES = 200;

/**
 * The tool input as the card needs it: bounded, because it rides the replay
 * buffer every viewer reads, and a Write's `content` can be a whole file.
 * What is cut says so (`truncated`), so a card never presents part of a file
 * as the whole of it. The CLI still runs the ORIGINAL input — this copy is
 * for display only.
 */
export function boundApprovalInput(input: Record<string, unknown>): { input: Record<string, unknown>; truncated: boolean } {
  let truncated = false;
  const bound = (value: unknown, depth: number): unknown => {
    if (typeof value === 'string') {
      if (value.length <= MAX_INPUT_STRING) return value;
      truncated = true;
      return value.slice(0, MAX_INPUT_STRING);
    }
    if (!value || typeof value !== 'object') return value;
    if (depth >= MAX_INPUT_DEPTH) {
      truncated = true;
      return Array.isArray(value) ? [] : {};
    }
    if (Array.isArray(value)) {
      if (value.length > MAX_INPUT_ENTRIES) truncated = true;
      return value.slice(0, MAX_INPUT_ENTRIES).map((v) => bound(v, depth + 1));
    }
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > MAX_INPUT_ENTRIES) truncated = true;
    for (const [key, v] of entries.slice(0, MAX_INPUT_ENTRIES)) out[key] = bound(v, depth + 1);
    return out;
  };
  return { input: bound(input, 0) as Record<string, unknown>, truncated };
}

/**
 * What the chat is told about a held approval — the `approval` of a
 * `runhq:ask` event. Unlike a question, whose content is already on the
 * stream in its `tool_use` block, an approval's context (the reason, the
 * suggestions, the flags) exists only on the control request, and a
 * subagent's call is not drawn in the main thread at all — so the card is
 * built from this alone.
 */
export interface ClaudeApprovalAnnouncement {
  toolName: string;
  input: Record<string, unknown>;
  /** `input` was cut to fit (see boundApprovalInput). */
  inputTruncated: boolean;
  /** The CLI's short label for the call, when it gave one. */
  description: string | null;
  title: string | null;
  /** Why it asked, as the CLI worded it. */
  reason: string | null;
  reasonType: string | null;
  blockedPath: string | null;
  /** What "Always allow" would apply, or null when it must not be offered. */
  alwaysAllow: Record<string, unknown>[] | null;
  /** False when approve must not be a single tap from anywhere but the full card. */
  oneTap: boolean;
  /** Approve must not be the pre-selected choice. */
  defaultToNo: boolean;
  /** A subagent's call: its id. */
  agentId: string | null;
}

export function approvalAnnouncement(ask: ClaudeToolAsk): ClaudeApprovalAnnouncement {
  const { input, truncated } = boundApprovalInput(ask.input);
  const d = ask.details;
  return {
    toolName: ask.toolName,
    input,
    inputTruncated: truncated,
    description: d.description ?? null,
    title: d.title ?? null,
    reason: d.decisionReason ?? null,
    reasonType: d.decisionReasonType ?? null,
    blockedPath: d.blockedPath ?? null,
    alwaysAllow: alwaysAllowSuggestions(ask),
    oneTap: !ask.requiresUserInteraction,
    defaultToNo: d.defaultToNo === true || ask.requiresUserInteraction,
    agentId: d.agentId ?? null,
  };
}

/**
 * What the model reads when the person presses Deny — the CLI's own words for
 * a rejected call in its terminal dialog, and like that dialog it stops the
 * turn (`interrupt`) so the next move is the person's.
 */
export const APPROVAL_DENIED_MESSAGE =
  "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.";

/** What the model reads when the person denied the call and said what to do instead; the turn carries on with it. */
export function deniedWithFeedbackMessage(feedback: string): string {
  return `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). The user said:\n${feedback}`;
}

/**
 * The control_response that answers an approval. `feedback` is what the
 * person typed instead of pressing a button: a refusal that tells the model
 * what to do instead, which — as in the terminal's "No, and tell Claude what
 * to do differently" — lets the turn continue with it.
 *
 * Throws when "Always allow" was asked for an ask that did not offer it: the
 * caller validates first, and the CLI must never be handed a rule it did not
 * suggest.
 */
export function buildApprovalResponse(ask: ClaudeToolAsk, decision: ClaudeApprovalDecision, feedback?: string): Record<string, unknown> {
  let result: Record<string, unknown>;
  if (decision === 'deny') {
    const said = feedback?.trim();
    result = said
      ? { behavior: 'deny', message: deniedWithFeedbackMessage(said) }
      : { behavior: 'deny', message: APPROVAL_DENIED_MESSAGE, interrupt: true };
  } else {
    result = { behavior: 'allow', updatedInput: ask.input };
    if (decision === 'allowAlways') {
      const suggestions = alwaysAllowSuggestions(ask);
      if (!suggestions) throw new Error(`${ask.toolName} offers no "always allow"`);
      result.updatedPermissions = suggestions;
    }
  }
  return {
    type: 'control_response',
    response: { subtype: 'success', request_id: ask.requestId, response: result },
  };
}

/** The one-line subject of a call: the command, the file, the URL, the pattern. */
function callSubject(ask: ClaudeToolAsk): string | null {
  const input = ask.input;
  for (const key of ['command', 'file_path', 'notebook_path', 'url', 'pattern', 'path', 'query', 'plan']) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value.trim().split('\n')[0];
  }
  return ask.details.description ?? null;
}

/**
 * The approval as a question to the person — what the job list and its
 * notification say the coder is waiting on ("Allow Bash: npm test?"). Text
 * only: nothing outside the chat card may approve it.
 */
export function approvalPrompt(ask: ClaudeToolAsk): string {
  const subject = callSubject(ask);
  const name = ask.details.displayName ?? ask.toolName;
  return subject ? `Allow ${name}: ${subject.length > 120 ? `${subject.slice(0, 117)}…` : subject}?` : `Allow ${name}?`;
}
