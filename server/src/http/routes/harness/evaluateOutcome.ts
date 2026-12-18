export type HarnessVerdict = 'pass' | 'fail' | 'error';
export interface OutcomeJudgement { verdict: HarnessVerdict; reasoning: string; }

export type CallModel = (system: string, user: string, maxTokens: number) => Promise<string | null>;

const SYSTEM =
  'You are a strict QA judge for an automated workflow-builder. You are given ' +
  'the EXPECTED outcome (a written contract), the ACTUAL final graph topology, ' +
  'and the ACTUAL conversation transcript. Decide if the actual result ' +
  'satisfies the expected contract. Be strict: a missing publish node, a ' +
  'planner/dispatcher chat node, a graph that is only a trigger, or the agent ' +
  'ending without building all FAIL. Respond with ONLY minified JSON: ' +
  '{"verdict":"pass"|"fail","reasoning":"<=300 chars why"}. ' +
  'Output ONLY the JSON object — no markdown, no code fences, no tables, no preamble, no text before or after. ' +
  'Your entire response must start with { and end with }.';

const REPAIR_USER =
  'Your previous reply was not valid. Reply with ONLY the minified JSON object ' +
  '{"verdict":"pass"|"fail","reasoning":"..."} — nothing else, no markdown.';

/**
 * Extract a JSON object that contains a "verdict" key from possibly-fenced /
 * prose-wrapped text.
 *
 * Strategy (in order):
 * 1. Try fenced ```json ... ``` blocks first.
 * 2. Scan all `{ ... }` substrings from right to left (last candidate wins so
 *    we pick the final/summary object rather than incidental ones like {nodes}).
 *    Accept the first (rightmost) candidate that parses AND carries a verdict.
 */
function parseJudgement(raw: string): OutcomeJudgement | null {
  // Helper: validate a parsed object has a valid verdict.
  function toJudgement(o: unknown): OutcomeJudgement | null {
    if (typeof o !== 'object' || o === null) return null;
    const rec = o as { verdict?: unknown; reasoning?: unknown };
    const v = String(rec.verdict ?? '').toLowerCase();
    if (v !== 'pass' && v !== 'fail') return null;
    return { verdict: v, reasoning: typeof rec.reasoning === 'string' ? rec.reasoning : '' };
  }

  // 1. Try fenced ```json blocks.
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced) {
    try {
      const j = toJudgement(JSON.parse(fenced[1].trim()));
      if (j) return j;
    } catch { /* fall through */ }
  }

  // 2. Find all `{` positions and try substrings ending at each matching `}`,
  //    scanning from right to left so the last (most-likely-summary) object wins.
  const opens: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === '{') opens.push(i);
  }

  for (let oi = opens.length - 1; oi >= 0; oi--) {
    const start = opens[oi];
    // Find the matching closing brace by counting depth.
    let depth = 0;
    let end = -1;
    for (let i = start; i < raw.length; i++) {
      if (raw[i] === '{') depth++;
      else if (raw[i] === '}') {
        depth--;
        if (depth === 0) { end = i; break; }
      }
    }
    if (end === -1) continue;
    try {
      const j = toJudgement(JSON.parse(raw.slice(start, end + 1)));
      if (j) return j;
    } catch { /* keep scanning */ }
  }

  return null;
}

export async function evaluateOutcome(args: {
  expected: string;
  topology: string;
  transcript: string;
  callModel: CallModel;
}): Promise<OutcomeJudgement> {
  const user =
    `EXPECTED OUTCOME:\n${args.expected}\n\n` +
    `ACTUAL FINAL GRAPH TOPOLOGY:\n${args.topology}\n\n` +
    `ACTUAL TRANSCRIPT (truncated):\n${args.transcript.slice(0, 6000)}`;

  // First attempt.
  let raw: string | null;
  try {
    raw = await args.callModel(SYSTEM, user, 400);
  } catch (err) {
    return { verdict: 'error', reasoning: `judge call threw: ${(err as Error).message}` };
  }
  if (!raw) return { verdict: 'error', reasoning: 'judge returned empty' };

  const parsed = parseJudgement(raw);
  if (parsed) return parsed;

  // One strict repair retry.
  let retryRaw: string | null;
  try {
    retryRaw = await args.callModel(SYSTEM, REPAIR_USER, 400);
  } catch (err) {
    return { verdict: 'error', reasoning: `judge retry threw: ${(err as Error).message}` };
  }
  if (!retryRaw) return { verdict: 'error', reasoning: 'judge retry returned empty' };

  const retryParsed = parseJudgement(retryRaw);
  return retryParsed ?? { verdict: 'error', reasoning: `unparseable judge output: ${raw.slice(0, 160)}` };
}
