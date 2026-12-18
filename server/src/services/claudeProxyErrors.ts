/**
 * Shared error-handling for the `/api/claude/tools` cloud proxy.
 *
 * Every non-agent caller (title gen, summary, suggest-agent, activity monitor,
 * group chat coordinator) hits this endpoint and historically swallowed
 * failures by returning null / a degraded fallback. That made billing
 * problems — most importantly a workspace whose user is on the free plan
 * with no balance, where the BE returns 402 NO_SUBSCRIPTION — invisible:
 * the system kept "working" with degraded outputs (e.g. first-5-words
 * titles instead of AI-generated ones) and nobody got paged.
 *
 * Use `parseClaudeProxyError` + `logClaudeProxyError` at every callsite so
 * 402 / 401 / 403 are escalated to `console.error` with the full BE body,
 * making them surface in Fly logs and log dashboards. Lower-severity 4xx /
 * 5xx still log at warn so transient blips don't spam error channels.
 *
 * The agent path (ClaudeApiService) doesn't need this — it already throws
 * a typed `CreditLimitError` that the runtime surfaces to the UI.
 */

export interface ClaudeProxyErrorInfo {
  status: number;
  /** Machine-readable code from the BE error body (e.g. NO_SUBSCRIPTION). */
  code?: string;
  /** Human-readable error message extracted from the BE body. */
  message: string;
  /** Raw response body, truncated for safe logging. */
  rawBody: string;
  /** True for 402 — billing/credit/subscription failure. */
  isBilling: boolean;
  /** True for 401 / 403 — auth failure. */
  isAuth: boolean;
  /** True when `code` is one of the known credit-limit codes. */
  isSubscription: boolean;
}

const SUBSCRIPTION_CODES = new Set([
  'NO_SUBSCRIPTION',
  'INSUFFICIENT_CREDITS',
  'PAYMENT_PAST_DUE',
]);

/**
 * Read and parse an errored response from `/api/claude/tools`. Always
 * consumes the body so the caller doesn't need a second await. Safe to
 * call on any non-ok Response.
 */
export async function parseClaudeProxyError(resp: Response): Promise<ClaudeProxyErrorInfo> {
  const rawBody = await resp.text().catch(() => '');
  let code: string | undefined;
  let message = `HTTP ${resp.status}`;
  try {
    const data = JSON.parse(rawBody) as Record<string, unknown>;
    if (typeof data.code === 'string') code = data.code;
    if (typeof data.error === 'string') message = data.error;
    else if (typeof data.message === 'string') message = data.message;
  } catch {
    // Body wasn't JSON — leave message as the default HTTP status.
  }
  return {
    status: resp.status,
    code,
    message,
    rawBody: rawBody.slice(0, 500),
    isBilling: resp.status === 402,
    isAuth: resp.status === 401 || resp.status === 403,
    isSubscription: !!(code && SUBSCRIPTION_CODES.has(code)),
  };
}

/**
 * Log a `/api/claude/tools` failure. Billing/auth failures are escalated
 * to `console.error` (visible in Fly logs / log dashboards) with a
 * prominent tag so an operator can immediately tell *why* AI features
 * are silently degrading. Other failures stay at `console.warn`.
 *
 * `callsite` should identify the calling subsystem in brackets-and-tag
 * style — e.g. `'TitleGen'`, `'AgentSummary'`, `'ActivityMonitor'`.
 */
export function logClaudeProxyError(callsite: string, info: ClaudeProxyErrorInfo): void {
  const codeStr = info.code ? ` ${info.code}` : '';
  if (info.isSubscription) {
    console.error(
      `[${callsite}] SUBSCRIPTION REQUIRED (${info.status}${codeStr}): ${info.message} — ` +
      `the workspace's user has no active plan/balance, so the BE proxy is rejecting AI calls. ` +
      `Add a payment method or upgrade the plan. Body: ${info.rawBody}`,
    );
    return;
  }
  if (info.isBilling) {
    console.error(`[${callsite}] BILLING ERROR (${info.status}${codeStr}): ${info.message} — body: ${info.rawBody}`);
    return;
  }
  if (info.isAuth) {
    console.error(
      `[${callsite}] AUTH ERROR (${info.status}${codeStr}): ${info.message} — ` +
      `the bearer token sent to the BE proxy was missing, invalid, or expired. Body: ${info.rawBody}`,
    );
    return;
  }
  console.warn(`[${callsite}] Cloud API ${info.status}${codeStr}: ${info.message} — body: ${info.rawBody}`);
}
