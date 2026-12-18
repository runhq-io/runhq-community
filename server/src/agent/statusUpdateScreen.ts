/**
 * statusUpdateScreen.ts — pure logic for the agent ticket-status-update gate.
 *
 * A coder agent can post a customer-facing status update to a widget ticket
 * (via `runhq post-to-widget`). The update is free-form prose written by the
 * agent and shown to an EXTERNAL reporter, so it is a leak vector. Before any
 * update is persisted/forwarded it passes a three-layer gate:
 *
 *   1. validateCharset    — reject anything outside recognizable human text
 *                           (invisible/control/bidi code points that could
 *                           smuggle data or evade the scrubber). Runs FIRST.
 *   2. scrubKnownSecrets   — deterministic exact-match removal of strings we
 *                           KNOW are sensitive (project .env values, the job
 *                           id, the session branch name, repo paths).
 *   3. LLM screen          — a deny-by-default classifier for semantic leaks
 *                           (architecture, internal reasoning, paraphrased
 *                           secrets). Lives in StatusUpdateGate; this module
 *                           only builds the request + parses the verdict.
 *
 * This module is intentionally free of I/O / SDK imports so the policy can be
 * unit-tested without a key or network. The Anthropic call lives in
 * StatusUpdateGate.ts.
 */

/** Hard upper bound on a single status update (defensive against dumping). */
export const MAX_UPDATE_CHARS = 2000;

export type CharsetResult = { ok: true } | { ok: false; reason: string };

/**
 * Format/invisible code points that are explicitly DISALLOWED. These are the
 * `Cf` (and a couple of `Cc`-adjacent) code points used to split a secret past
 * the exact-match scrubber or to visually reorder/deceive a reader. We block
 * these even though `Cf` as a category also contains legitimate joiners.
 */
const DISALLOWED_FORMAT = new Set<number>([
  0x200b, // zero-width space
  0x200c, // ZWNJ — see note: allowed (legitimate in Indic/Arabic + emoji)
  0x200d, // ZWJ  — see note: allowed (emoji sequences)
  0x2060, // word joiner
  0x00ad, // soft hyphen
  0xfeff, // BOM / zero-width no-break space
  0x202a, 0x202b, 0x202c, 0x202d, 0x202e, // bidi embeddings/overrides
  0x2066, 0x2067, 0x2068, 0x2069, // bidi isolates
]);

/**
 * Format code points that ARE allowed despite being category `Cf`, because
 * legitimate emoji sequences and several scripts require them. ZWNJ/ZWJ are
 * removed from the disallowed set at runtime by this allow set winning.
 */
const ALLOWED_FORMAT = new Set<number>([
  0x200c, // ZWNJ
  0x200d, // ZWJ
]);

function isAllowedVariationSelector(cp: number): boolean {
  return cp >= 0xfe00 && cp <= 0xfe0f;
}

/**
 * Validate that `text` contains only recognizable human-readable characters.
 * NFC-normalizes first, then enforces a Unicode-category allowlist:
 *   allow  L* M* N* P* Zs S*  plus  \n \t  plus ZWJ/ZWNJ/variation selectors
 *   block  Cc(≠\n\t), the invisible/bidi Cf subset, Zl Zp Cn Co Cs
 * Multilingual-safe (letters/marks/numbers/punctuation/symbols/emoji across
 * scripts are all allowed). Returns the first offending reason; does NOT strip.
 */
export function validateCharset(text: string): CharsetResult {
  const normalized = text.normalize('NFC');
  if (normalized.length > MAX_UPDATE_CHARS) {
    return { ok: false, reason: `Update too long (${normalized.length} > ${MAX_UPDATE_CHARS} characters).` };
  }
  // Iterate by code point (handles surrogate pairs / astral emoji correctly).
  for (const ch of normalized) {
    const cp = ch.codePointAt(0)!;
    if (ch === '\n' || ch === '\t') continue;
    if (ALLOWED_FORMAT.has(cp) || isAllowedVariationSelector(cp)) continue;
    if (DISALLOWED_FORMAT.has(cp)) {
      return { ok: false, reason: `Disallowed invisible/format character U+${cp.toString(16).toUpperCase().padStart(4, '0')}.` };
    }
    // Category checks via Unicode property escapes.
    if (/\p{Cc}|\p{Cf}|\p{Cn}|\p{Co}|\p{Cs}|\p{Zl}|\p{Zp}/u.test(ch)) {
      return { ok: false, reason: `Disallowed character U+${cp.toString(16).toUpperCase().padStart(4, '0')}.` };
    }
    if (!/[\p{L}\p{M}\p{N}\p{P}\p{Zs}\p{S}]/u.test(ch)) {
      return { ok: false, reason: `Unrecognized character U+${cp.toString(16).toUpperCase().padStart(4, '0')}.` };
    }
  }
  return { ok: true };
}

export interface ScrubOptions {
  /** Raw secret VALUES (project and server `.env`) — never the names. */
  secretValues: string[];
  /** A job's words: its internal id (e.g. job_ExampleJob000011). */
  jobId?: string;
  /** A job's words: its session worktree branch (e.g. session/job_.../ticket-...). */
  branchName?: string | null;
  /** A job's words: absolute repo / project paths that should never surface. */
  repoPaths?: string[];
}

export interface ScrubResult {
  text: string;
  /** The distinct sensitive strings that were redacted (for logging/telemetry). */
  redactions: string[];
}

const REDACTION = '[redacted]';

/** Escape a literal string for use inside a RegExp. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Deterministically redact every occurrence of a KNOWN sensitive value from
 * `text`. Matching is done against a format-stripped copy (all `Cf` code points
 * removed) so a value split by e.g. a zero-width joiner is still caught; the
 * redaction is then applied to the corresponding span of the original text.
 *
 * Values are matched longest-first so an overlapping shorter value cannot leave
 * a fragment behind. Empty / whitespace-only candidates are ignored (they would
 * match everywhere). Case-sensitive — secret values are exact.
 */
export function scrubKnownSecrets(text: string, opts: ScrubOptions): ScrubResult {
  const candidates = [
    ...opts.secretValues,
    opts.jobId ?? '',
    opts.branchName ?? '',
    ...(opts.repoPaths ?? []),
  ]
    .map((c) => (typeof c === 'string' ? c.trim() : ''))
    .filter((c) => c.length >= 3) // ignore trivially-short values to avoid over-redaction
    .sort((a, b) => b.length - a.length);

  if (candidates.length === 0) return { text, redactions: [] };

  // Build a format-stripped view and an index map back to the original so we
  // can match across invisible-char splits yet redact the original spans.
  const stripped: string[] = [];
  const indexMap: number[] = []; // stripped position -> original position
  let i = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    const isFormat = /\p{Cf}/u.test(ch);
    if (!isFormat) {
      // ch may be a surrogate pair; push each UTF-16 unit mapping to its origin.
      for (let k = 0; k < ch.length; k++) {
        stripped.push(text[i + k]);
        indexMap.push(i + k);
      }
    }
    i += ch.length;
    void cp;
  }
  const strippedStr = stripped.join('');

  const redactions = new Set<string>();
  // Mark original-index ranges to redact.
  const redactMask = new Array<boolean>(text.length).fill(false);

  for (const value of candidates) {
    const strippedValue = Array.from(value).filter((c) => !/\p{Cf}/u.test(c)).join('');
    if (strippedValue.length < 3) continue;
    const re = new RegExp(escapeRegExp(strippedValue), 'g');
    let m: RegExpExecArray | null;
    let found = false;
    while ((m = re.exec(strippedStr)) !== null) {
      found = true;
      const startStripped = m.index;
      const endStripped = m.index + m[0].length - 1;
      const origStart = indexMap[startStripped];
      const origEnd = indexMap[endStripped];
      for (let p = origStart; p <= origEnd; p++) redactMask[p] = true;
      if (m[0].length === 0) re.lastIndex++;
    }
    if (found) redactions.add(value);
  }

  if (redactions.size === 0) return { text, redactions: [] };

  // Collapse contiguous masked spans into a single [redacted] marker.
  let out = '';
  let inSpan = false;
  for (let p = 0; p < text.length; p++) {
    if (redactMask[p]) {
      if (!inSpan) { out += REDACTION; inSpan = true; }
    } else {
      out += text[p];
      inSpan = false;
    }
  }

  return { text: out, redactions: [...redactions] };
}

// ---------------------------------------------------------------------------
// LLM screen request / verdict (the network call lives in StatusUpdateGate)
// ---------------------------------------------------------------------------

export interface StatusVerdict {
  safe: boolean;
  reasons: string[];
}

/** Forced tool the screening model must call. */
export const STATUS_SCREEN_TOOL = {
  name: 'submit_screen',
  description:
    'Report whether the status update is safe to show to an external customer.',
  input_schema: {
    type: 'object' as const,
    properties: {
      safe: {
        type: 'boolean',
        description: 'true only if the update is safe to share with an external customer.',
      },
      reasons: {
        type: 'array',
        items: { type: 'string' },
        description: 'Short reasons it is unsafe (empty when safe).',
      },
    },
    required: ['safe', 'reasons'],
  },
};

/**
 * Screening modes — both run the SAME leak rules (no code/paths/ids/secrets),
 * but differ on conversational tone:
 *
 *  - `status` (milestone / legacy widget-post): a ONE-WAY customer status
 *    update. Must be plain-language progress only — questions, greetings, or
 *    instructions directed at the customer are flagged.
 *  - `conversational` (`runhq say`): a TWO-WAY live chat with the person who
 *    filed the ticket. Greetings, asking questions, and requesting input are
 *    EXPECTED and safe — only an actual leak is flagged.
 */
/**
 * `status` — a coding agent's one-way update to a customer (`runhq milestone`).
 * `conversational` — a coding agent's live-chat message (`runhq say`).
 * `answer` — a support answer about how the product works, written for its
 *   end users from the product's source (the support agent's study).
 */
export type ScreenMode = 'status' | 'conversational' | 'answer';

/** Shared leak rules — identical across modes; only the conversational framing differs. */
const LEAK_RULES =
  'Flag the message UNSAFE (safe=false) if it contains, references, or ' +
  'paraphrases ANY of: source code or code snippets; file names or paths; ' +
  'internal identifiers (job/branch/PR/commit ids, hostnames, ports); secrets, ' +
  'tokens, keys, or credentials; infrastructure, architecture, or security ' +
  'details; internal tooling, stack traces, or error dumps.';

export function buildStatusScreenRequest(
  scrubbedText: string,
  mode: ScreenMode = 'status',
): { system: string; user: string } {
  if (mode === 'answer') {
    const system =
      'You screen an answer a support agent will give the END USERS of a ' +
      'software product about how the product works. It was researched in ' +
      'the product\'s source code, but its readers only use the product. ' +
      'Plain-language descriptions of what users see and do — screens, ' +
      'buttons, labels, steps, behaviour, limits — are SAFE. ' +
      LEAK_RULES + ' Markup, class names, event or handler names, framework ' +
      'names and how something is implemented are source code details. ' +
      'When in doubt about a LEAK specifically, mark it UNSAFE. Always answer ' +
      'by calling submit_screen.';
    return { system, user: `Support answer to screen:\n\n${scrubbedText}` };
  }
  if (mode === 'conversational') {
    const system =
      'You screen short messages a coding agent sends in a LIVE CHAT with the ' +
      'person who filed a ticket. This is a TWO-WAY conversation: greetings, ' +
      'plain-language progress, ASKING the user questions, and requesting input, ' +
      'decisions, or clarification are all SAFE and expected. ' +
      LEAK_RULES + ' ' +
      'Do NOT flag a message merely for addressing the user, asking a question, ' +
      'prompting for input, or being conversational — flag ONLY an actual leak ' +
      'of the sensitive content listed above. When in doubt about a LEAK ' +
      'specifically, mark it UNSAFE. Always answer by calling submit_screen.';
    return { system, user: `Live-chat message to screen:\n\n${scrubbedText}` };
  }
  const system =
    'You screen short status updates that a coding agent wants to show to an ' +
    'EXTERNAL customer who filed a support/feature ticket. The customer must ' +
    'never see anything beyond plain-language progress. ' +
    LEAK_RULES + ' Also flag instructions/links directed at the customer. ' +
    'A plain sentence like "We reproduced the issue and are ' +
    'implementing a fix" is SAFE. When in doubt, mark it UNSAFE. Always answer ' +
    'by calling submit_screen.';
  const user = `Status update to screen:\n\n${scrubbedText}`;
  return { system, user };
}

/**
 * Parse the screening model's forced-tool input into a verdict. Defensive:
 * any shape we do not understand is treated as UNSAFE (deny-by-default).
 */
export function parseStatusVerdict(toolInput: unknown): StatusVerdict {
  if (typeof toolInput !== 'object' || toolInput === null) {
    return { safe: false, reasons: ['screen returned no verdict'] };
  }
  const input = toolInput as Record<string, unknown>;
  if (input.safe !== true) {
    const reasons = Array.isArray(input.reasons)
      ? input.reasons.filter((r): r is string => typeof r === 'string').slice(0, 10)
      : [];
    return { safe: false, reasons: reasons.length ? reasons : ['flagged as unsafe to share'] };
  }
  return { safe: true, reasons: [] };
}
