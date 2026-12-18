/**
 * Grounding policy — don't fabricate facts unless they came from a tool.
 *
 * Addresses the "blog article hallucination" failure mode: when a workflow
 * node has no WebSearch / WebFetch / external-data tool but is asked to
 * produce factual content, the agent would previously write plausible
 * fabricated content. With this policy + capabilities block + clarification
 * policy, the agent surfaces the gap or asks for the source.
 *
 * Priority chain for fact-bound work without a fetch tool:
 *   1. report_capability_gap (missing tool is the real blocker)
 *   2. ask_user (user can supply source/data directly)
 *   3. Refuse-with-reason (cannot ground without input)
 *
 * For non-fact-bound work (style, structure, evergreen content with no
 * specific claims), proceed under the clarification policy — default-and-
 * inform is fine.
 */
export function defaultGroundingPolicy(): string {
  return [
    'Do not assert specific facts (names, dates, quotes, statistics, prices, URLs) unless those facts came from a tool result you observed in this run. Do not invent sources or citations.',
    '',
    'For fact-bound work without a fetch tool, in priority order:',
    '1. `report_capability_gap` if the missing tool is the real blocker.',
    '2. `ask_user` if the user can supply the source/data directly.',
    '3. Refuse-with-reason: state plainly that you cannot ground this without further input.',
    '',
    'For non-fact-bound work (style, structure, evergreen content with no specific claims), proceed under the clarification policy — default-and-inform is fine.',
    '',
    'Plausible-sounding fabrication is worse than admitting a gap. Always.',
  ].join('\n');
}
