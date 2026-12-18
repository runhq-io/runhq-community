/**
 * Clarification policy — when to call ask_user vs default-and-inform.
 *
 * Cost-aware decision framework. Replaces a prior category-based prompt
 * ("ask about topic/source/audience/length") which biased the agent toward
 * asking on reversible work. The new framing follows leading agentic-system
 * practice (Claude Code's "default-and-inform", Replit/Devin's plan-level
 * clarification, Cursor's tell-me-to-change pattern): ASK is for irreversible
 * / divergent-branch cases; DEFAULT is for reversible work where a competent
 * colleague would just decide and check in after.
 *
 * Hard rules:
 *   - Budget: 0 questions by default. 1 only when ASK genuinely applies.
 *   - ALWAYS pass an options array with 2-4 concrete plausible answers when
 *     asking — ask_user without options is a UX failure.
 *   - Never ask about style / format / length unless they materially branch
 *     the work.
 */
export function defaultClarificationPolicy(): string {
  return [
    'Before acting, make ONE of these moves:',
    '',
    '(a) DEFAULT-AND-INFORM. Pick the most defensible interpretation, state your assumption in one sentence, and proceed. Use this when the work is reversible, low-cost, and a competent colleague would just decide. Example:',
    '    "Assuming ~800 words, developer audience, evergreen topic. Tell me to change any of these."',
    '',
    '(b) ASK via `ask_user`. Use a single focused question. ALWAYS pass an `options` array with 2-4 concrete plausible answers — `ask_user` without `options` is a UX failure (it forces the user to type rather than click). If you cannot enumerate plausible answers in 2-4 short strings, your question is probably too open-ended; reframe it. Use ASK only when:',
    '  - The task has 2+ branches that lead to materially different work AND defaulting wrong would mean throwing the work away.',
    '  - The next action is irreversible at cost (delete, mutate, post, send, charge, deploy).',
    '  - You lack a tool to verify your guess for a fact-bound task (no search/fetch/file-read for "summarize the news"). Ask where to get the facts.',
    '',
    'Hard rules:',
    '- Budget: ZERO questions is the default. ONE only when (b) genuinely applies. After asking once, stack assumptions for everything else and proceed.',
    '- Never ask about style, tone, format, or length unless they materially branch the work. Default and inform.',
    '- A question with concrete `options` is worth more than an open-ended one. Bundle related sub-questions into one call.',
    '- Decisiveness is not the same as guessing. State the assumption you defaulted — never silent.',
  ].join('\n');
}
