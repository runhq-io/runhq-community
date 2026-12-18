/**
 * ModelProvider — what the server's OWN model calls run on.
 *
 * The server asks a model small questions on its own account: name this job,
 * summarize this agent, is this status message safe to post, what went wrong
 * in this deploy log, what are this repo's preview commands. Each is one
 * question and one answer — free text ({@link ModelProvider.text}) or an
 * object shaped by a schema ({@link ModelProvider.structured}).
 *
 * Who answers is a provider:
 *
 *   runhq-hosted   RunHQ's metered proxy (`/api/claude/tools`), billed to the
 *                  workspace owner's RunHQ credit. Plans with `hostedAi`.
 *   claude-code    the Claude Code CLI on this computer, headless, on the
 *   codex          sign-in its owner made there (same for Codex). RunHQ Free:
 *                  nothing on RunHQ's keys.
 *
 * Call sites never choose: they hand the call to the router
 * (`ModelRouter`), which picks the provider for the owner's plan and what is
 * signed in. A call nobody can answer is {@link NoModelProviderError} — a
 * named state the client shows (`InfoResponse.serverAi`), never a silent 402.
 *
 * A multi-round tool loop (an agent that calls tools and reads their results)
 * is not this interface: the coder CLIs run their own loop. The room
 * assistant picks between the API loop and a coder engine in
 * `assistant/AgentOptions.ts`, reading the same router.
 */
import type { ClaudeCallContext } from '@runhq/server-runtime';
import type { ModelCallFailureKind, ServerAiProviderId } from '@runhq/server-protocol';

export type ModelProviderId = ServerAiProviderId;

/** A tool the model must answer by calling; its `input_schema` is the answer's shape. */
export interface AnswerTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/**
 * What a call is for — the key the router routes on. Every role follows the
 * owner's plan today (hosted, else the signed-in coder); a deployment that
 * maps roles to different models (a small local one for `labeling`, a
 * frontier one for `analysis`) routes here.
 *
 *   labeling   a name or title: a few words, latency-sensitive
 *   summary    a short digest of text the server already holds
 *   reply      a short conversational answer in an agent's voice (no tools)
 *   routing    choosing among known options (which agent, which todo)
 *   screen     a safety verdict on outgoing text; no verdict means not sent
 *   analysis   reading a repo, a diff or a log and proposing structured results
 */
export type ModelRole = 'labeling' | 'summary' | 'reply' | 'routing' | 'screen' | 'analysis';

export interface ModelCall {
  role: ModelRole;
  /** The feature asking, for logs and the usage ledger (`Title`, `PR Audit`). */
  caller: string;
  system: string;
  user: string;
  /**
   * The Anthropic model the question is sized for. Providers that speak
   * Anthropic's models (hosted, Claude Code) use it; Codex answers on its own
   * default, which has no equivalent id.
   */
  model?: string;
  maxTokens: number;
  /** How long the answer may take over HTTP. A CLI provider adds its own start-up allowance. */
  timeoutMs: number;
  /** Mark the system prompt cacheable (hosted only): worth it for a prompt repeated across many calls. */
  cacheSystem?: boolean;
  /** Usage attribution on the hosted ledger: which agent, channel, job the spend was for. */
  context?: ClaudeCallContext;
  /** The requesting person's bearer, when the call is made for one; else the provider's own identity. */
  authToken?: string | null;
  signal?: AbortSignal;
}

export interface StructuredModelCall extends ModelCall {
  tool: AnswerTool;
}

export interface ModelProvider {
  readonly id: ModelProviderId;
  /** The model's answer as text. Throws {@link ModelCallError}; never resolves empty. */
  text(call: ModelCall): Promise<string>;
  /** The model's answer as `call.tool`'s input. It is model output: callers sanitize it. Throws {@link ModelCallError}. */
  structured(call: StructuredModelCall): Promise<Record<string, unknown>>;
}

/**
 * Why a call got no answer:
 *
 *   no_provider    nothing can answer on this workspace right now
 *                  ({@link NoModelProviderError})
 *   plan           RunHQ refused: the owner's plan has no RunHQ AI
 *   billing        RunHQ refused: out of credit, payment past due, spend cap
 *   sign_in        the coder CLI is not signed in (or its sign-in expired); a
 *                  configured provider refused its key (401/403)
 *   rate_limited   a configured provider said slow down (429)
 *   bad_request    a configured provider refused the request as made (a
 *                  model it does not serve, a prompt over its window)
 *   unsupported    the configured model cannot do what the call needs
 *                  (`ServerAiCapabilityIssue` names it ahead of the call)
 *   network        a configured provider could not be reached
 *   timeout        a configured provider did not answer in the call's time
 *   failed         anything else: an outage, an unusable reply
 */
export type ModelCallFailure = ModelCallFailureKind;

export class ModelCallError extends Error {
  constructor(
    message: string,
    readonly failure: ModelCallFailure,
    /** The provider that failed; null when none was chosen. */
    readonly provider: ModelProviderId | null,
    /** The hosted proxy's HTTP status and error code, when it answered. */
    readonly upstream?: { status: number; code?: string },
  ) {
    super(message);
    this.name = 'ModelCallError';
  }
}

/** The wire code of an `unsupported` failure: the configured model cannot do what the call needs. */
export const MODEL_CAPABILITY_CODE = 'model_capability' as const;

/** The wire code of {@link NoModelProviderError}, on every route that reports it. */
export const AI_SIGN_IN_REQUIRED_CODE = 'ai_sign_in_required' as const;

/**
 * No provider can answer: the owner's plan has no RunHQ AI, no model provider
 * is configured for the call, and neither coder is signed in on this
 * computer. The fix is the owner signing in to one (or configuring a provider,
 * where the server offers that: `message`).
 */
export class NoModelProviderError extends ModelCallError {
  readonly code = AI_SIGN_IN_REQUIRED_CODE;
  constructor(message = 'Sign in to Claude Code or Codex on this computer: AI here runs on its owner\'s own sign-in.') {
    super(message, 'no_provider', null);
    this.name = 'NoModelProviderError';
  }
}

/**
 * How a route that made the call for a person answers its failure: the
 * refusal for money stays a 402 (the client's billing handling keys on it), a
 * missing provider is a 409 the client keys on `code`, anything else is the
 * upstream's fault.
 */
export function httpFailureOf(err: ModelCallError): { status: 402 | 409 | 502; code?: string } {
  if (err instanceof NoModelProviderError) return { status: 409, code: err.code };
  if (err.failure === 'unsupported') return { status: 409, code: MODEL_CAPABILITY_CODE };
  // RunHQ's own refusal for money. A configured provider's billing (the owner's own Anthropic or OpenAI account) is not
  // RunHQ billing: the client's 402 handling would offer RunHQ credit for it.
  if ((err.failure === 'plan' || err.failure === 'billing') && err.provider === 'runhq-hosted') return { status: 402, ...(err.upstream?.code ? { code: err.upstream.code } : {}) };
  return { status: 502 };
}

/** The one model seam a server feature depends on (`ModelRouter` in the real server). */
export type ServerModel = Pick<ModelProvider, 'text' | 'structured'>;
