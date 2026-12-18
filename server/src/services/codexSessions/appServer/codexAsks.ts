/**
 * What Codex asks the person mid-turn, and how each ask is answered.
 *
 * `codex app-server` blocks a turn on a server → client REQUEST when it needs
 * a decision, and resumes on the answer:
 *
 *   item/commandExecution/requestApproval  may this command run?
 *   item/fileChange/requestApproval        may this patch be applied?
 *   item/tool/requestUserInput             a question, with options (plan mode)
 *
 * Each becomes a {@link CodexPendingAsk}, announced on the stream by the SAME
 * synthetic event the Claude backend uses for a held ask — `runhq:ask
 * { toolUseId, toolName }` — and settled by `runhq:ask_resolved` or the
 * card's own `tool_result`. `toolUseId` is the id of the card the ask is
 * about: for a command or a patch the item codex already announced
 * (`item/started` precedes the request — read from 0.174.0), for a question a
 * card this module opens in the shape of Claude's `AskUserQuestion`, so the
 * view's question UI renders and answers it unchanged.
 *
 * Two requests have no surface here and are refused in their own terms, at
 * once, so the turn carries on rather than hanging: a request for extra
 * permissions (granted nothing) and an MCP server's elicitation (declined).
 * Anything else is answered with a JSON-RPC "not supported" error.
 */
import type { ClaudeStreamEvent } from '../../ClaudeCodeSessionManager.js';
import { CLAUDE_QUESTION_TOOL, type ClaudeQuestionAnswer } from '../../claudeSessions/questionAsk.js';
import { CodexUnsupportedRequestError } from './CodexRpcClient.js';
import type { CodexCommandApprovalDecision, CodexCommandApprovalParams, CodexFileChangeApprovalParams, CodexUserInputParams, CodexUserInputQuestion } from './protocol.js';

export type CodexAskKind = 'command' | 'fileChange' | 'question';

/**
 * What a person may answer an approval with.
 *  - `accept`            this once
 *  - `acceptForSession`  and the same again for the rest of this session
 *  - `acceptAlways`      and never ask again for commands like it — codex
 *                        saves the rule it proposed (`proposedRule`), so this
 *                        outlives the session
 *  - `decline`           no; the turn continues and codex is told
 *  - `cancel`            no, and stop the turn
 */
export type CodexApprovalDecision = 'accept' | 'acceptForSession' | 'acceptAlways' | 'decline' | 'cancel';

export const CODEX_APPROVAL_DECISIONS: readonly CodexApprovalDecision[] = ['accept', 'acceptForSession', 'acceptAlways', 'decline', 'cancel'];

export function isCodexApprovalDecision(value: unknown): value is CodexApprovalDecision {
  return typeof value === 'string' && (CODEX_APPROVAL_DECISIONS as readonly string[]).includes(value);
}

export interface CodexPendingAsk {
  /** The card the ask is about — the handle every answer names. */
  toolUseId: string;
  kind: CodexAskKind;
  /** The card's tool name: `Bash`, `file_change` or `AskUserQuestion`. */
  toolName: string;
  turnId: string;
  requestedAt: number;
  /** Why codex is asking, when it says (e.g. "needs network access"). */
  reason: string | null;
  /** The answers this ask takes. Empty for a question. */
  decisions: CodexApprovalDecision[];
  command?: { command: string; cwd: string | null; /** The rule `acceptAlways` would save. */ proposedRule: string[] | null };
  fileChange?: { /** A folder codex asks to write under for the rest of the session. */ grantRoot: string | null };
  questions?: CodexUserInputQuestion[];
}

const COMMAND_APPROVAL = 'item/commandExecution/requestApproval';
const FILE_CHANGE_APPROVAL = 'item/fileChange/requestApproval';
const USER_INPUT = 'item/tool/requestUserInput';
const PERMISSIONS_APPROVAL = 'item/permissions/requestApproval';
const MCP_ELICITATION = 'mcpServer/elicitation/request';

export interface CodexAskRequest {
  ask: CodexPendingAsk;
  /** Events to file before the ask is announced — a question's own card. */
  open: ClaudeStreamEvent[];
}

/**
 * Read a server request as an ask a person can answer, or null when it is one
 * of the others ({@link refusalFor}). Total: a malformed request is not an ask.
 */
export function askFromRequest(method: string, params: unknown, now: number): CodexAskRequest | null {
  if (!params || typeof params !== 'object') return null;
  switch (method) {
    case COMMAND_APPROVAL: {
      const p = params as CodexCommandApprovalParams;
      if (typeof p.itemId !== 'string' || !p.itemId) return null;
      const proposedRule = Array.isArray(p.proposedExecpolicyAmendment) && p.proposedExecpolicyAmendment.length > 0 ? p.proposedExecpolicyAmendment : null;
      return {
        ask: {
          // One item can ask more than once (a subcommand, input to its terminal): each has its own approval id.
          toolUseId: p.approvalId ? `${p.itemId}:${p.approvalId}` : p.itemId,
          kind: 'command',
          toolName: 'Bash',
          turnId: String(p.turnId ?? ''),
          requestedAt: now,
          reason: typeof p.reason === 'string' && p.reason ? p.reason : null,
          decisions: commandDecisions(p.availableDecisions, proposedRule),
          command: { command: typeof p.command === 'string' ? p.command : '', cwd: typeof p.cwd === 'string' ? p.cwd : null, proposedRule },
        },
        open: [],
      };
    }
    case FILE_CHANGE_APPROVAL: {
      const p = params as CodexFileChangeApprovalParams;
      if (typeof p.itemId !== 'string' || !p.itemId) return null;
      return {
        ask: {
          toolUseId: p.itemId,
          kind: 'fileChange',
          toolName: 'file_change',
          turnId: String(p.turnId ?? ''),
          requestedAt: now,
          reason: typeof p.reason === 'string' && p.reason ? p.reason : null,
          decisions: ['accept', 'acceptForSession', 'decline', 'cancel'],
          fileChange: { grantRoot: typeof p.grantRoot === 'string' && p.grantRoot ? p.grantRoot : null },
        },
        open: [],
      };
    }
    case USER_INPUT: {
      const p = params as CodexUserInputParams;
      if (typeof p.itemId !== 'string' || !p.itemId || !Array.isArray(p.questions)) return null;
      const questions = p.questions.filter((q) => q && typeof q.id === 'string' && typeof q.question === 'string');
      if (questions.length === 0) return null;
      return {
        ask: { toolUseId: p.itemId, kind: 'question', toolName: CLAUDE_QUESTION_TOOL, turnId: String(p.turnId ?? ''), requestedAt: now, reason: null, decisions: [], questions },
        open: [{
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [{
              type: 'tool_use',
              id: p.itemId,
              name: CLAUDE_QUESTION_TOOL,
              input: {
                questions: questions.map((q) => ({
                  question: q.question,
                  header: q.header,
                  multiSelect: false,
                  options: (q.options ?? []).map((o) => ({ label: o.label, description: o.description })),
                })),
              },
            }],
          },
        }],
      };
    }
    default:
      return null;
  }
}

/**
 * The decisions a command approval takes. A server that lists them
 * (`availableDecisions`) is believed; one that does not (older) takes the
 * protocol's standing set. `decline` is always taken (read from 0.174.0,
 * which omits it from the list and honours it).
 */
function commandDecisions(available: CodexCommandApprovalDecision[] | null | undefined, proposedRule: string[] | null): CodexApprovalDecision[] {
  if (!Array.isArray(available)) return ['accept', 'acceptForSession', ...(proposedRule ? (['acceptAlways'] as const) : []), 'decline', 'cancel'];
  const out: CodexApprovalDecision[] = [];
  for (const d of available) {
    if (d === 'accept' || d === 'acceptForSession' || d === 'cancel') out.push(d);
    else if (d && typeof d === 'object' && 'acceptWithExecpolicyAmendment' in d && proposedRule) out.push('acceptAlways');
  }
  if (!out.includes('decline')) out.splice(out.includes('cancel') ? out.indexOf('cancel') : out.length, 0, 'decline');
  return out;
}

/** The response body for an approval. Null when the ask does not take that decision. */
export function approvalResponse(ask: CodexPendingAsk, decision: CodexApprovalDecision): { decision: CodexCommandApprovalDecision } | null {
  if (ask.kind === 'question' || !ask.decisions.includes(decision)) return null;
  if (decision === 'acceptAlways') {
    const rule = ask.command?.proposedRule;
    return rule ? { decision: { acceptWithExecpolicyAmendment: { execpolicy_amendment: rule } } } : null;
  }
  return { decision };
}

/**
 * The response body for a question. The view answers in Claude's shape —
 * keyed by the question's TEXT, a label or labels, plus free text — and codex
 * wants answers keyed by question id, each a list. Free text answers the
 * questions nothing was picked for.
 */
export function questionResponse(ask: CodexPendingAsk, answer: ClaudeQuestionAnswer): { answers: Record<string, { answers: string[] }> } {
  const typed = typeof answer.response === 'string' ? answer.response.trim() : '';
  const answers: Record<string, { answers: string[] }> = {};
  for (const q of ask.questions ?? []) {
    const picked = answer.answers?.[q.question];
    const labels = Array.isArray(picked) ? picked : typeof picked === 'string' && picked ? [picked] : [];
    if (labels.length > 0) answers[q.id] = { answers: labels };
    else if (typed) answers[q.id] = { answers: [typed] };
  }
  return { answers };
}

/** What a question's card shows once answered: each question with what was chosen. */
export function questionResultText(ask: CodexPendingAsk, response: { answers: Record<string, { answers: string[] }> }): string {
  return (ask.questions ?? [])
    .map((q) => {
      const given = response.answers[q.id]?.answers ?? [];
      // A secret (a token, a password) goes to codex alone: this text is recorded and sent to every viewer.
      if (q.isSecret) return `${q.question} → ${given.length > 0 ? '(secret answer given)' : '(no answer)'}`;
      return `${q.question} → ${given.join(', ') || '(no answer)'}`;
    })
    .join('\n');
}

/** A dismissed question: no answers — codex carries on with its own judgement. */
export const DISMISSED_QUESTION_RESPONSE = { answers: {} } as const;

/**
 * The answer to a request this surface cannot put to a person: nothing
 * granted, nothing supplied — each in the request's own vocabulary.
 * @throws CodexUnsupportedRequestError for a request with no such answer.
 */
export function refusalFor(method: string): unknown {
  switch (method) {
    case COMMAND_APPROVAL:
    case FILE_CHANGE_APPROVAL:
      return { decision: 'decline' };
    case USER_INPUT:
      return DISMISSED_QUESTION_RESPONSE;
    case PERMISSIONS_APPROVAL:
      return { permissions: {}, scope: 'turn' };
    case MCP_ELICITATION:
      return { action: 'decline', content: null, _meta: null };
    default:
      throw new CodexUnsupportedRequestError(method);
  }
}
