/**
 * The CLI's interactive-question tool, on the stream-json wire.
 *
 * ## What the CLI actually does (verified against claude 2.1.267)
 *
 * `AskUserQuestion` is a normal tool, but it is **not offered at all** in
 * `--print` mode unless the host declares that it can answer a permission
 * prompt. The gate is `--permission-prompt-tool`: with nothing passed, the
 * tool's `isEnabled()` is false in a non-interactive session and the model is
 * told, truthfully, that it has no way to ask. That is why the chat surface
 * showed nothing when a user asked to see the question UI — there was no tool
 * call to render.
 *
 * Passing the literal `stdio` (what the Agent SDK's `canUseTool` host passes)
 * turns the tool on AND routes every permission decision to us as an inbound
 * `control_request`:
 *
 *   { type:'control_request', request_id:'<uuid>', request:{
 *       subtype:'can_use_tool', tool_name:'AskUserQuestion',
 *       input:{ questions:[ { question, header, multiSelect, options:[{label,description}] } ] },
 *       tool_use_id:'toolu_…', requires_user_interaction:true } }
 *
 * The answer is a `control_response` carrying `behavior:'allow'` and an
 * `updatedInput` — the tool's own input with the user's answers merged in.
 * The CLI then runs the tool with that input and files the ordinary
 * `tool_result` back into the conversation. Answers are keyed by the question
 * TEXT; a multi-select question takes an array.
 *
 * Two consequences the rest of the session manager has to honour:
 *
 * 1. **An unanswered request blocks the turn forever.** `askUserQuestionTimeout`
 *    defaults to `never`, so nothing times out on the CLI side. Interrupting
 *    the turn is the escape hatch and the CLI handles it cleanly (it files
 *    "The user doesn't want to proceed with this tool use" and ends the turn).
 * 2. **Every other permission ask now comes here too.** Before this flag the
 *    CLI denied them itself ("this session is non-interactive"); now silence
 *    would hang the turn. A session a person watches holds the ask as an
 *    approval the chat answers (see toolApproval.ts); a headless one refuses
 *    it immediately, which reproduces the CLI's own non-interactive answer.
 */

/** The literal `--permission-prompt-tool` value that routes asks over stdio. */
export const STDIO_PERMISSION_PROMPT_TOOL = 'stdio';

/** The CLI's interactive-question tool. */
export const CLAUDE_QUESTION_TOOL = 'AskUserQuestion';

/** A `can_use_tool` control request, as the CLI sends it. */
export interface ClaudeToolAsk {
  /** The CLI's own request id — what a `control_response` must echo. */
  requestId: string;
  toolName: string;
  /** The `tool_use` block this ask belongs to; the handle the UI renders against. */
  toolUseId: string;
  /** The tool's input, verbatim — the base an answer's `updatedInput` extends. */
  input: Record<string, unknown>;
  /**
   * True when one-tap Approve must not be offered: the tool's own card IS the
   * interaction (the question tool, ExitPlanMode), or the consent the CLI
   * would show cannot ride this wire. See toolApproval.ts.
   */
  requiresUserInteraction: boolean;
  /**
   * The rest of the request, kept as the CLI sent it — what an approval card
   * shows and what "Always allow" sends back. Absent fields are absent; see
   * `SDKControlPermissionRequest` in the Agent SDK typings.
   */
  details: ClaudeToolAskDetails;
}

/** The optional context of a `can_use_tool` request (verified on 2.1.337). */
export interface ClaudeToolAskDetails {
  /**
   * The CLI's own offers for "don't ask again" — `PermissionUpdate`s such as
   * `{ type:'addRules', rules:[{ toolName:'Bash', ruleContent:'npm test *' }],
   * behavior:'allow', destination:'localSettings' }` or `{ type:'setMode',
   * mode:'acceptEdits', destination:'session' }`. Sent back verbatim as
   * `updatedPermissions` when the person picks Always allow.
   */
  permissionSuggestions?: Record<string, unknown>[];
  /** The path outside the allowed directories that made a file or shell call ask. */
  blockedPath?: string;
  /** Why the call escalated to a person, as the CLI words it (ANSI stripped). */
  decisionReason?: string;
  decisionReasonType?: string;
  /** The CLI's short label for the call (`a.txt`, the Bash description). */
  description?: string;
  displayName?: string;
  title?: string;
  /** The dialog must not offer a persistent "don't ask again" row. */
  suppressAlwaysAllowRule?: boolean;
  /** Approve must not be the default choice. */
  defaultToNo?: boolean;
  /** Set when a subagent made the call. */
  agentId?: string;
}

/** Strip terminal escapes — the CLI says `decision_reason` may carry them. */
function plainText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\u001b[@-_]/g, '').trim();
  return text || undefined;
}

function askDetails(request: Record<string, unknown>): ClaudeToolAskDetails {
  const details: ClaudeToolAskDetails = {};
  if (Array.isArray(request.permission_suggestions)) {
    const suggestions = request.permission_suggestions.filter(
      (s): s is Record<string, unknown> => !!s && typeof s === 'object' && !Array.isArray(s) && typeof (s as { type?: unknown }).type === 'string',
    );
    if (suggestions.length > 0) details.permissionSuggestions = suggestions;
  }
  const blockedPath = plainText(request.blocked_path);
  if (blockedPath) details.blockedPath = blockedPath;
  const reason = plainText(request.decision_reason);
  if (reason) details.decisionReason = reason;
  if (typeof request.decision_reason_type === 'string') details.decisionReasonType = request.decision_reason_type;
  const description = plainText(request.description);
  if (description) details.description = description;
  const displayName = plainText(request.display_name);
  if (displayName) details.displayName = displayName;
  const title = plainText(request.title);
  if (title) details.title = title;
  if (request.suppress_always_allow_rule === true) details.suppressAlwaysAllowRule = true;
  if (request.default_to_no === true) details.defaultToNo = true;
  if (typeof request.agent_id === 'string' && request.agent_id) details.agentId = request.agent_id;
  return details;
}

/**
 * Read an inbound `can_use_tool` control request, or null when the event is
 * anything else. Total: a malformed request is not an ask.
 */
export function parseToolAsk(event: Record<string, unknown>): ClaudeToolAsk | null {
  if (event.type !== 'control_request') return null;
  const requestId = event.request_id;
  const request = event.request as Record<string, unknown> | undefined;
  if (typeof requestId !== 'string' || !requestId || !request || typeof request !== 'object') return null;
  if (request.subtype !== 'can_use_tool') return null;
  const toolName = typeof request.tool_name === 'string' ? request.tool_name : '';
  const toolUseId = typeof request.tool_use_id === 'string' ? request.tool_use_id : '';
  if (!toolName || !toolUseId) return null;
  const input = request.input && typeof request.input === 'object' && !Array.isArray(request.input)
    ? (request.input as Record<string, unknown>)
    : {};
  return {
    requestId,
    toolName,
    toolUseId,
    input,
    requiresUserInteraction: request.requires_user_interaction === true,
    details: askDetails(request),
  };
}

/** Is this the interactive-question tool — the one this surface can answer? */
export function isQuestionAsk(ask: ClaudeToolAsk): boolean {
  return ask.toolName === CLAUDE_QUESTION_TOOL && Array.isArray(ask.input.questions);
}

/** The questions a held ask is blocked on, as the CLI worded them; none for an ask that is not a question. */
export function questionTexts(ask: ClaudeToolAsk): string[] {
  if (!isQuestionAsk(ask)) return [];
  return (ask.input.questions as unknown[]).flatMap((q) => {
    const question = q && typeof q === 'object' ? (q as { question?: unknown }).question : undefined;
    return typeof question === 'string' && question ? [question] : [];
  });
}

/**
 * What the user chose. `answers` is keyed by question text and holds a label
 * (single-select) or labels (multi-select); `response` is what they typed
 * instead of, or as well as, picking. Both may be empty — the CLI treats that
 * as "did not answer", which is a legitimate outcome the user can choose.
 */
export interface ClaudeQuestionAnswer {
  answers?: Record<string, string | string[]>;
  response?: string;
}

/** The control_response that carries an answer back to the CLI. */
export function buildAnswerResponse(ask: ClaudeToolAsk, answer: ClaudeQuestionAnswer): Record<string, unknown> {
  const response = typeof answer.response === 'string' ? answer.response.trim() : '';
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: ask.requestId,
      response: {
        behavior: 'allow',
        updatedInput: {
          ...ask.input,
          answers: answer.answers ?? {},
          ...(response ? { response } : {}),
        },
      },
    },
  };
}

/**
 * The control_response that refuses an ask.
 *
 * Used for two things: a tool whose approval this surface has no way to grant
 * (everything but the question tool), and a question the user dismissed. The
 * message is what the model reads as the tool's error, so it says what
 * happened and what to do instead rather than just "denied".
 */
export function buildRefusalResponse(ask: ClaudeToolAsk, message: string): Record<string, unknown> {
  return {
    type: 'control_response',
    response: {
      subtype: 'success',
      request_id: ask.requestId,
      response: { behavior: 'deny', message },
    },
  };
}

/**
 * What the model is told when a tool needs approval this chat cannot give.
 * Deliberately generic: the surface has no permission UI for ANY tool, and a
 * per-tool script would be a table of guesses about tools we do not render.
 */
export function noApprovalSurfaceMessage(toolName: string): string {
  return `${toolName} needs the user's approval, and this chat has no way to grant it. Do not retry it — say what you needed approved and carry on without it.`;
}

/** What the model is told when the user closed a question without answering. */
export const QUESTION_DISMISSED_MESSAGE =
  'The user dismissed the question without answering. Do not ask it again — continue with your best judgement, or say what you still need.';

/** Bounds on a client-supplied answer, so a bad client cannot post a novel. */
const MAX_ANSWER_QUESTIONS = 8;
const MAX_ANSWER_CHARS = 2_000;

/**
 * Validate the answers a client sent: an object of question text → one label
 * or a list of labels. Anything else is dropped rather than forwarded — the
 * CLI runs its tool with whatever `updatedInput` says, so this is the boundary
 * where a malformed answer stops.
 *
 * Note it is NOT checked against the tool's options: the CLI accepts an answer
 * that is not one of them (it says so in the tool result), and the user can
 * legitimately type their own.
 */
export function sanitizeQuestionAnswers(raw: unknown): Record<string, string | string[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string | string[]> = {};
  for (const [question, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_ANSWER_QUESTIONS) break;
    if (!question || question.length > MAX_ANSWER_CHARS) continue;
    if (typeof value === 'string') {
      if (value.length <= MAX_ANSWER_CHARS) out[question] = value;
    } else if (Array.isArray(value)) {
      const labels = value.filter((v): v is string => typeof v === 'string' && v.length <= MAX_ANSWER_CHARS);
      if (labels.length > 0) out[question] = labels;
    }
  }
  return out;
}
