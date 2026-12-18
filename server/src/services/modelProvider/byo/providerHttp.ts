/**
 * The HTTP leg every configured provider shares: one JSON request to the
 * provider's own endpoint, bounded by the call's time, and its refusal read
 * into a typed {@link ModelCallError}.
 *
 * A refusal is classified by what the provider SAYS in structured form — the
 * HTTP status and the error object's machine fields (`type`, `code`,
 * `status`, a `reason` in Google's error details) — never by matching words in
 * its message. The message is kept for the person reading the error.
 *
 *   401, 403, an auth-typed error           sign_in      (the key is wrong, revoked, or lacks access)
 *   402, a billing-typed error              billing      (the owner's own account with that provider)
 *   429                                     rate_limited
 *   400, 404, 413, 422                      bad_request  (a model it does not serve, a prompt over its window)
 *   the request never completed             network
 *   the call's time ran out                 timeout
 *   anything else (5xx, 529 overloaded)     failed
 */
import type { ModelProviderKind } from '@runhq/server-protocol';
import { ModelCallError, type ModelCallFailure } from '../ModelProvider.js';

/** What a provider's error body says in machine-readable fields. */
export interface ProviderErrorFields {
  /** `error.type` (Anthropic, OpenAI), `error.status` (Google). */
  type?: string;
  /** `error.code` (OpenAI and most compatible servers). */
  code?: string;
  /** `error.param` (OpenAI): the request field the refusal is about. */
  param?: string;
  /** `error.details[].reason` (Google): API_KEY_INVALID and friends. */
  reasons: string[];
  message?: string;
}

const AUTH_TYPES = new Set(['authentication_error', 'permission_error', 'invalid_api_key', 'UNAUTHENTICATED', 'PERMISSION_DENIED']);
const AUTH_REASONS = new Set(['API_KEY_INVALID', 'API_KEY_SERVICE_BLOCKED', 'API_KEY_HTTP_REFERRER_BLOCKED', 'ACCESS_TOKEN_EXPIRED']);
const BILLING_TYPES = new Set(['billing_error', 'insufficient_quota', 'billing_not_active']);

const asString = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** The machine fields of a provider's error body (any of the three shapes, or none). */
export function readProviderError(body: unknown): ProviderErrorFields {
  const root = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  // `{ error: {...} }` (all three); a few compatible servers answer `{ error: "text" }` or a bare `{ message }`.
  const err = root.error && typeof root.error === 'object' ? (root.error as Record<string, unknown>) : root;
  const details = Array.isArray(err.details) ? err.details : [];
  const reasons = details
    .map((d) => (d && typeof d === 'object' ? asString((d as Record<string, unknown>).reason) : undefined))
    .filter((r): r is string => !!r);
  return {
    type: asString(err.type) ?? asString(err.status),
    code: typeof err.code === 'number' ? undefined : asString(err.code),
    param: asString(err.param),
    reasons,
    message: asString(err.message) ?? asString(root.error) ?? asString(root.message),
  };
}

/** The failure a provider's refusal is. */
export function failureOfResponse(status: number, fields: ProviderErrorFields): ModelCallFailure {
  if (fields.reasons.some((r) => AUTH_REASONS.has(r))) return 'sign_in';
  if (status === 401 || status === 403 || (fields.type && AUTH_TYPES.has(fields.type)) || (fields.code && AUTH_TYPES.has(fields.code))) return 'sign_in';
  if (status === 402 || (fields.type && BILLING_TYPES.has(fields.type)) || (fields.code && BILLING_TYPES.has(fields.code))) return 'billing';
  if (status === 429) return 'rate_limited';
  if (status === 400 || status === 404 || status === 413 || status === 422) return 'bad_request';
  if (status === 408) return 'timeout';
  return 'failed';
}

/** A refusal read off a response: a {@link ModelCallError} carrying the provider's status, code and message. */
export class ProviderRefusal extends ModelCallError {
  constructor(
    caller: string,
    provider: ModelProviderKind,
    status: number,
    readonly fields: ProviderErrorFields,
  ) {
    const said = fields.message ? `: ${fields.message.slice(0, 300)}` : '';
    super(
      `${caller}: ${provider} refused (HTTP ${status}${fields.code || fields.type ? ` ${fields.code ?? fields.type}` : ''})${said}`,
      failureOfResponse(status, fields),
      provider,
      { status, ...(fields.code ?? fields.type ? { code: fields.code ?? fields.type } : {}) },
    );
    this.name = 'ModelCallError';
  }
}

export interface JsonRequest {
  caller: string;
  provider: ModelProviderKind;
  url: string;
  method?: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}

/**
 * Send one JSON request and return the parsed JSON answer. Throws a
 * {@link ModelCallError}: a {@link ProviderRefusal} for a non-2xx answer,
 * `timeout` / `network` when no answer came, `failed` for an unreadable one.
 */
export async function requestJson(req: JsonRequest): Promise<unknown> {
  const timeout = AbortSignal.timeout(req.timeoutMs);
  let response: Response;
  try {
    response = await (req.fetch ?? fetch)(req.url, {
      method: req.method ?? 'POST',
      headers: { ...(req.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...req.headers },
      ...(req.body !== undefined ? { body: JSON.stringify(req.body) } : {}),
      signal: req.signal ? AbortSignal.any([req.signal, timeout]) : timeout,
      // The key is for this URL only: a redirect elsewhere must not carry it.
      redirect: 'error',
    });
  } catch (err) {
    if (timeout.aborted && !req.signal?.aborted) {
      throw new ModelCallError(`${req.caller}: ${req.provider} did not answer within ${Math.round(req.timeoutMs / 1000)}s`, 'timeout', req.provider);
    }
    if (req.signal?.aborted) throw new ModelCallError(`${req.caller}: cancelled`, 'failed', req.provider);
    throw new ModelCallError(`${req.caller}: could not reach ${req.provider} at ${originOf(req.url)}: ${describeNetworkError(err)}`, 'network', req.provider);
  }
  const raw = await response.text().catch(() => '');
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    const fields = readProviderError(parsed);
    if (!fields.message && raw && raw.length < 200) fields.message = raw.trim();
    throw new ProviderRefusal(req.caller, req.provider, response.status, fields);
  }
  if (parsed === null) {
    throw new ModelCallError(`${req.caller}: ${req.provider} answered with something unreadable (HTTP ${response.status})`, 'failed', req.provider);
  }
  return parsed;
}

/** `scheme://host[:port]` of a URL, for messages: never its path or query (a key can ride in either). */
export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'the configured endpoint';
  }
}

function describeNetworkError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const cause = (err as Error & { cause?: unknown }).cause;
  const code = cause && typeof cause === 'object' ? (cause as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : err.message;
}

/** `base` with `path` appended, one slash between them. */
export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/** The first JSON object in a model's text answer (a fenced block or bare), or null. */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1]! : trimmed;
  try {
    const value = JSON.parse(candidate) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
