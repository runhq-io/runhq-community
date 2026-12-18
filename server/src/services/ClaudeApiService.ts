/**
 * Claude API Service
 *
 * HTTP client for calling the Claude API via the cloud proxy.
 * Implements the ClaudeService interface from @runhq/server-runtime.
 */

import {
  AGENT_TOOLS,
  CreditLimitError,
  type Message,
  type ClaudeService,
  type ClaudeCallContext,
  type ClaudeResponse,
  type CreditLimitCode,
  type CreditLimitDetails,
} from '@runhq/server-runtime';
import { buildProxyHeaders } from './claudeProxyHeaders.js';

// Re-export so existing imports from './ClaudeApiService' keep working.
export type { ClaudeCallContext };

// Timeout for Claude API calls (2 minutes - generous for complex reasoning)
export const CLAUDE_API_TIMEOUT_MS = 120_000;

// Transient-failure retry policy. Mirrors the Anthropic SDK's own behavior
// (which the cloud proxy strips by re-throwing as plain HTTP errors): 429s
// and 5xx/overloaded responses are retried with exponential backoff +
// jitter, honoring `Retry-After` when the server provides one. Without this,
// a single rate-limited minute window kills every in-flight agent loop at
// turn 0 — workflow nodes die before doing any work.
export const CLAUDE_API_MAX_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 2_000;
const RETRY_MAX_DELAY_MS = 30_000;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 529]);

function retryDelayMs(attempt: number, retryAfterHeader: string | null): number {
  if (retryAfterHeader) {
    const seconds = Number(retryAfterHeader);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, RETRY_MAX_DELAY_MS);
    }
  }
  const exp = RETRY_BASE_DELAY_MS * 2 ** attempt;
  const jitter = Math.random() * 0.25 * exp;
  return Math.min(exp + jitter, RETRY_MAX_DELAY_MS);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(() => { cleanup(); resolve(); }, ms);
    const onAbort = (): void => { cleanup(); reject(signal?.reason ?? new Error('aborted')); };
    const cleanup = (): void => { clearTimeout(t); signal?.removeEventListener('abort', onAbort); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// Cost per token in cents (Anthropic pricing as of 2025)
// Prices are per 1M tokens, converted to per-token cents
const MODEL_PRICING: Record<string, { inputCentsPerToken: number; outputCentsPerToken: number }> = {
  // Sonnet 4.6 — $3/MTok input, $15/MTok output
  'sonnet': { inputCentsPerToken: 3 / 10_000, outputCentsPerToken: 15 / 10_000 },
  // Haiku 4.5 — $1/MTok input, $5/MTok output
  'haiku': { inputCentsPerToken: 1 / 10_000, outputCentsPerToken: 5 / 10_000 },
  // Opus 4.6 — $5/MTok input, $25/MTok output
  'opus': { inputCentsPerToken: 5 / 10_000, outputCentsPerToken: 25 / 10_000 },
};

function calculateCostCents(inputTokens: number, outputTokens: number, model?: string): number {
  // Match model string to pricing tier
  let pricing = MODEL_PRICING['sonnet']; // default to sonnet (most common)
  if (model) {
    const m = model.toLowerCase();
    if (m.includes('haiku')) pricing = MODEL_PRICING['haiku'];
    else if (m.includes('opus')) pricing = MODEL_PRICING['opus'];
  }
  return inputTokens * pricing.inputCentsPerToken + outputTokens * pricing.outputCentsPerToken;
}

export class ClaudeApiService implements ClaudeService {
  constructor(
    private apiUrl: string,
    private authToken?: string,
    private abortSignal?: AbortSignal
  ) {}

  async callWithTools(
    params: {
      system: string;
      messages: Message[];
      tools: typeof AGENT_TOOLS;
      maxTokens?: number;
      model?: string;
      toolChoice?: 'auto' | 'any' | { type: 'tool'; name: string };
    },
    context?: ClaudeCallContext,
  ): Promise<ClaudeResponse> {
    // In production, require auth token. In dev, allow without token.
    const isDev = process.env.NODE_ENV !== 'production';
    if (!this.authToken && !isDev) {
      throw new Error('Not authenticated. Please reconnect to the server to get a valid session token.');
    }
    if (!this.authToken && isDev) {
      console.log('[ClaudeApiService] Dev mode: proceeding without auth token');
    }

    // Format tool_choice for the API:
    // - 'auto' or 'any' strings become { type: 'auto' } or { type: 'any' }
    // - Object like { type: 'tool', name: 'X' } is passed through directly
    // - undefined defaults to { type: 'auto' }
    let toolChoice: { type: string; name?: string } = { type: 'auto' };
    if (params.toolChoice) {
      if (typeof params.toolChoice === 'string') {
        toolChoice = { type: params.toolChoice };
      } else {
        toolChoice = params.toolChoice;
      }
    }

    // Debug: Log what we're sending to Claude
    console.log(`[ClaudeApiService] Calling Claude with ${params.tools.length} tools, ${params.messages.length} messages`);
    console.log(`[ClaudeApiService] Tool names:`, params.tools.map(t => t.name).join(', '));
    console.log(`[ClaudeApiService] tool_choice:`, JSON.stringify(toolChoice));

    const requestBody = JSON.stringify({
      system: [{ type: 'text', text: params.system, cache_control: { type: 'ephemeral' } }],
      messages: params.messages.map(m => ({
        role: m.role,
        content: m.content,
      })),
      tools: params.tools,
      max_tokens: params.maxTokens || 4096,
      tool_choice: toolChoice,
      ...(params.model ? { model: params.model } : {}),
    });

    // Attempt loop: transient failures (429 / 5xx / network errors) are
    // retried with backoff; everything else throws immediately. The
    // per-attempt timeout is fresh on each attempt so a retry isn't charged
    // for time the previous attempt consumed. User aborts are never retried.
    let response!: Response;
    for (let attempt = 0; ; attempt++) {
      const timeoutSignal = AbortSignal.timeout(CLAUDE_API_TIMEOUT_MS);
      const combinedSignal = this.abortSignal
        ? AbortSignal.any([this.abortSignal, timeoutSignal])
        : timeoutSignal;

      try {
        const proxyUrl = `${this.apiUrl}/api/claude/tools`;
        response = await fetch(proxyUrl, {
          method: 'POST',
          headers: buildProxyHeaders(proxyUrl, this.authToken, context),
          body: requestBody,
          signal: combinedSignal,
        });
      } catch (error) {
        // Extract the underlying cause for better diagnostics (DNS, ECONNRESET, etc.)
        const cause = (error instanceof Error && (error as any).cause)
          ? ` (cause: ${(error as any).cause?.message || (error as any).cause?.code || String((error as any).cause)})`
          : '';
        console.error(`[ClaudeApiService] Fetch failed (attempt ${attempt + 1}/${CLAUDE_API_MAX_ATTEMPTS})${cause}:`, error);

        // An abort triggered by the CALLER (loop teardown, user stop) must
        // propagate untouched — but only when it really came from the
        // caller's signal, not from this attempt's timeout.
        if (error instanceof Error && error.name === 'AbortError' && this.abortSignal?.aborted) {
          throw error;
        }

        if (attempt + 1 < CLAUDE_API_MAX_ATTEMPTS) {
          const delay = retryDelayMs(attempt, null);
          console.log(`[ClaudeApiService] Retrying in ${Math.round(delay / 1000)}s…`);
          await sleep(delay, this.abortSignal);
          continue;
        }

        if (error instanceof Error && error.name === 'TimeoutError') {
          throw new Error(`Claude API request timed out after ${CLAUDE_API_TIMEOUT_MS / 1000} seconds. The service may be overloaded.`);
        }
        throw new Error(`Failed to reach Claude API at ${this.apiUrl}${cause}. This is usually a transient network issue — please try again.`);
      }

      if (RETRYABLE_STATUS.has(response.status) && attempt + 1 < CLAUDE_API_MAX_ATTEMPTS) {
        // Drain the body once so the socket can be reused — and peek it: some
        // otherwise-retryable statuses carry a non-transient signal. Platform
        // AI-credit exhaustion comes back as a 503 with code
        // PLATFORM_CREDITS_EXHAUSTED; credits will not reappear on a retry
        // timescale, so fail fast with the clear message instead of burning
        // the backoff window. Re-wrap the consumed body so the !response.ok
        // handler below can read it again.
        const peekText = await response.text().catch(() => '');
        if (peekText.includes('PLATFORM_CREDITS_EXHAUSTED')) {
          response = new Response(peekText, { status: response.status, headers: response.headers });
          break;
        }
        const retryAfter = response.headers.get('retry-after');
        const delay = retryDelayMs(attempt, retryAfter);
        console.warn(
          `[ClaudeApiService] HTTP ${response.status} (attempt ${attempt + 1}/${CLAUDE_API_MAX_ATTEMPTS}) — retrying in ${Math.round(delay / 1000)}s`,
        );
        await sleep(delay, this.abortSignal);
        continue;
      }

      break;
    }

    if (!response.ok) {
      const errorText = await response.text();
      let errorMsg = `API error: ${response.status}`;
      let errorData: Record<string, unknown> | null = null;
      try {
        errorData = JSON.parse(errorText) as Record<string, unknown>;
        errorMsg = (errorData.error as string) || errorMsg;
        // The upstream request id, when the proxy names one: the one handle
        // a failure can be looked up by, so it rides in the message the
        // reader ends up seeing.
        if (typeof errorData.requestId === 'string' && errorData.requestId) {
          errorMsg = `${errorMsg} (request ${errorData.requestId})`;
        }
      } catch {
        if (errorText.length < 200) errorMsg = errorText;
      }

      // Platform-level credit exhaustion (the PLATFORM Anthropic account is
      // out of prepaid credits — not this workspace's balance). Matched by
      // code alone, not status: current BEs send 402 (the only 5xx-free shape
      // that survives DO's edge, which rewrites an app 503 into a bodyless
      // 504); older BEs sent 503, rescued above by the
      // body peek. Typed so the runtime emits state:usage_limit and callers
      // render a stable, user-safe message instead of a raw proxy error.
      if (errorData?.code === 'PLATFORM_CREDITS_EXHAUSTED') {
        throw new CreditLimitError({
          code: 'PLATFORM_CREDITS_EXHAUSTED',
          message: errorMsg,
          balanceCents: 0,
          plan: 'platform',
          hasPaymentMethod: false,
          periodEnd: new Date().toISOString(),
        });
      }

      // 402 = credit-limit error. Throw a typed error so the agent runtime
      // can surface a rich message (balance, plan, reset date) to the client.
      if (response.status === 402 && errorData && typeof errorData.code === 'string') {
        const code = errorData.code as CreditLimitCode;
        if (code === 'INSUFFICIENT_CREDITS' || code === 'PAYMENT_PAST_DUE' || code === 'NO_SUBSCRIPTION') {
          throw new CreditLimitError({
            code,
            message: errorMsg,
            balanceCents: typeof errorData.balanceCents === 'number' ? errorData.balanceCents : 0,
            plan: typeof errorData.plan === 'string' ? errorData.plan : 'free',
            hasPaymentMethod: errorData.hasPaymentMethod === true,
            periodEnd: typeof errorData.periodEnd === 'string' ? errorData.periodEnd : new Date().toISOString(),
            graceEndsAt: typeof errorData.graceEndsAt === 'string' ? errorData.graceEndsAt : null,
            fix: isCreditFix(errorData.fix) ? errorData.fix : null,
          });
        }
      }

      throw new Error(errorMsg);
    }

    const claudeResponse = await response.json() as ClaudeResponse & { model?: string };

    // Calculate costCents from usage tokens if not already provided by the API
    if (claudeResponse.costCents === undefined && claudeResponse.usage) {
      const { input_tokens, output_tokens } = claudeResponse.usage;
      claudeResponse.costCents = calculateCostCents(input_tokens, output_tokens, claudeResponse.model);
    }

    // Debug: Log what Claude returned
    const toolUseBlocks = claudeResponse.content.filter(b => b.type === 'tool_use');
    const textBlocks = claudeResponse.content.filter(b => b.type === 'text');
    const serverToolBlocks = claudeResponse.content.filter(b => b.type === 'server_tool_use');
    console.log(`[ClaudeApiService] Claude response: stop_reason=${claudeResponse.stop_reason}, ${textBlocks.length} text, ${toolUseBlocks.length} tool_use, ${serverToolBlocks.length} server_tool_use, cost=${claudeResponse.costCents?.toFixed(4) ?? 'n/a'}¢, usage=${claudeResponse.usage ? `in=${claudeResponse.usage.input_tokens} out=${claudeResponse.usage.output_tokens}` : 'n/a'}`);
    if (toolUseBlocks.length > 0) {
      console.log(`[ClaudeApiService] Tool calls:`, toolUseBlocks.map((b: any) => b.name).join(', '));
    }

    // CRITICAL: If we sent tool_choice='any' but got no tool calls, something is wrong
    if (params.toolChoice === 'any' && toolUseBlocks.length === 0 && serverToolBlocks.length === 0) {
      console.error(`[ClaudeApiService] BUG: tool_choice was 'any' but Claude returned NO tool calls!`);
      console.error(`[ClaudeApiService] This means either: (1) cloud API is not passing tool_choice, or (2) Anthropic API bug`);
      console.error(`[ClaudeApiService] Text returned:`, textBlocks.map((b: any) => b.text?.substring(0, 100)).join(' | '));
    }

    return claudeResponse;
  }
}

const CREDIT_FIXES: ReadonlySet<string> = new Set(['add_credit', 'update_card', 'add_card', 'raise_limit', 'wait_for_refill']);

/** The cloud API's `fix`, when it is one this server knows. */
function isCreditFix(v: unknown): v is NonNullable<CreditLimitDetails['fix']> {
  return typeof v === 'string' && CREDIT_FIXES.has(v);
}
