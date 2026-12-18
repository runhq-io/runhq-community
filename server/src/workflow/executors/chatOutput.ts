const RESERVED_CHAT_OUTPUT_KEYS = new Set([
  'message',
  'output',
  'tokensConsumed',
  'takenEdgeId',
  'routeReason',
  'fallback',
  'terminalFailure',
]);

export interface ChatNodeOutputOptions {
  message: string;
  tokensConsumed: number;
  takenEdgeId?: string | null;
  /** The agent's `route()` rationale, surfaced for the engine's transition line. */
  routeReason?: string | null;
  fallback?: string;
  terminalFailure?: unknown;
  /**
   * Structured output the agent supplied via the `provide_output` tool. Tool
   * inputs are validated as JSON by the API, so this is always well-formed —
   * it takes precedence over best-effort parsing of the prose `message`, which
   * is fragile when the model emits long string values with unescaped quotes.
   */
  structured?: unknown;
}

export function buildChatNodeOutput(opts: ChatNodeOutputOptions): Record<string, unknown> {
  // Prefer the structured output from provide_output (guaranteed valid);
  // otherwise fall back to best-effort parsing of the prose message.
  const parsed = opts.structured !== undefined
    ? { ok: true as const, value: opts.structured }
    : parseChatJsonOutput(opts.message);
  const out: Record<string, unknown> = {};

  if (parsed.ok) {
    out.output = parsed.value;
    if (isPlainObject(parsed.value)) {
      for (const [key, value] of Object.entries(parsed.value)) {
        if (!RESERVED_CHAT_OUTPUT_KEYS.has(key)) out[key] = value;
      }
    }
  }

  out.message = opts.message;
  out.tokensConsumed = opts.tokensConsumed;
  if (opts.takenEdgeId !== undefined) out.takenEdgeId = opts.takenEdgeId;
  if (opts.routeReason != null) out.routeReason = opts.routeReason;
  if (opts.fallback !== undefined) out.fallback = opts.fallback;
  if (opts.terminalFailure !== undefined) out.terminalFailure = opts.terminalFailure;
  return out;
}

export function parseChatJsonOutput(message: string): { ok: true; value: unknown } | { ok: false } {
  const candidates = jsonCandidates(message);
  for (const candidate of candidates) {
    try {
      return { ok: true, value: JSON.parse(candidate) as unknown };
    } catch {
      // Try the next candidate.
    }
  }
  return { ok: false };
}

function jsonCandidates(message: string): string[] {
  const trimmed = stripOuterEmphasis(message.trim());
  if (!trimmed) return [];

  const candidates: string[] = [];
  const fenceOnly = trimmed.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i);
  if (fenceOnly) candidates.push(fenceOnly[1].trim());

  const fencedBlocks = trimmed.matchAll(/```(?:json)?\s*\n?([\s\S]*?)\n?```/gi);
  for (const match of fencedBlocks) candidates.push(match[1].trim());

  candidates.push(trimmed);
  return [...new Set(candidates)].filter(Boolean);
}

function stripOuterEmphasis(value: string): string {
  if (value.length >= 2 && value.startsWith('_') && value.endsWith('_')) {
    return value.slice(1, -1).trim();
  }
  if (value.length >= 2 && value.startsWith('*') && value.endsWith('*')) {
    return value.slice(1, -1).trim();
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
