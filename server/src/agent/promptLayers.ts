/**
 * Compositional prompt builder for AgentRun.
 *
 * The legacy 7-layer base prompt (server default, identity, context.md,
 * todo.md, assigned tasks, job-status guidance, step instructions +
 * main_objective + workflow_topology blocks) is produced by
 * `composeAgentSystemPrompt` in `agentLoopFactory.ts`. This module composes
 * AgentRun's *additional* layers on top:
 *
 *   - capabilities         (Phase 3): explicit available + NOT-available tools
 *   - clarificationPolicy  (Phase 3): when to call ask_user
 *   - groundingPolicy      (Phase 3): no factual claims without tool grounding
 *   - routePolicy          (Phase 2): how to call route() for workflow nodes
 *
 * Phase 1: layer slots are defined and rendered, but the bodies are caller-
 * supplied — `capabilities`/`clarificationPolicy`/`groundingPolicy` content
 * is filled in by Phase 3, `routePolicy` by Phase 2. Callers that don't
 * supply a layer simply omit it.
 *
 * Each layer is wrapped in a tagged block so the LLM treats the content as
 * a labeled section rather than free instruction. Empty/whitespace layers
 * are dropped.
 */

import type { WorkflowEdge } from '@runhq/server-protocol';
import type { PromptLayers } from './types.js';

// reflectionPolicy's body is owned by the policies/ module (single source of
// truth — it's referenced from runReflection's prompt builder too). Re-export
// it here so AgentRun imports every default policy from one place, mirroring
// the inline `default*Policy` functions defined below.
export { defaultReflectionPolicy } from './policies/reflectionPolicy.js';

// graphEvolutionPolicy's body is likewise owned by the policies/ module
// (single source of truth — the conversational loop imports it via
// policies/index.js). Re-export here so AgentRun's workflow-node default
// layer and the chat surface share ONE definition.
export { defaultGraphEvolutionPolicy } from './policies/graphEvolution.js';

/**
 * Append AgentRun's additional layers to a base prompt. Returns the original
 * prompt unchanged when no layers are supplied.
 *
 * Ordering (top to bottom):
 *   1. base prompt (from composeAgentSystemPrompt)
 *   1b. <environment_context>
 *   2. <capabilities>
 *   3. <clarification_policy>
 *   4. <grounding_policy>
 *   5. <graph_evolution_policy>
 *   6. <reflection_policy>
 *   7. <route_policy>
 *
 * `mainObjective`, `workflowTopology`, and `stepInstructions` are handled by
 * the base composer via ComposePromptOptions — they're declared on
 * PromptLayers for caller ergonomics (one struct describes all layers) but
 * are NOT rendered by this function; the caller passes them into
 * composeAgentSystemPrompt instead. See AgentRun.start() for the wiring.
 */
export function appendAgentRunLayers(basePrompt: string, layers?: PromptLayers): string {
  if (!layers) return basePrompt;

  const blocks: string[] = [basePrompt];
  // Environment grounding first: it is factual context the policy layers
  // below refer to (e.g. the secrets guidance points at this block).
  pushBlock(blocks, 'environment_context', layers.environmentContext);
  pushBlock(blocks, 'capabilities', layers.capabilities);
  pushBlock(blocks, 'clarification_policy', layers.clarificationPolicy);
  pushBlock(blocks, 'grounding_policy', layers.groundingPolicy);
  pushBlock(blocks, 'graph_evolution_policy', layers.graphEvolutionPolicy);
  pushBlock(blocks, 'reflection_policy', layers.reflectionPolicy);
  pushBlock(blocks, 'route_policy', layers.routePolicy);

  return blocks.join('\n\n');
}

function pushBlock(out: string[], tag: string, body: string | undefined): void {
  const trimmed = (body ?? '').trim();
  if (!trimmed) return;
  out.push(`<${tag}>\n${trimmed}\n</${tag}>`);
}

// ---------------------------------------------------------------------------
// Default policy renderers
// ---------------------------------------------------------------------------

/**
 * Default `clarificationPolicy` body — cost-aware decision framework for
 * choosing between defaulting (with the assumption stated inline) and
 * asking via `ask_user`.
 *
 * Replaces a prior category-based prompt ("ask about topic/source/audience/
 * length") which biased the agent toward asking on reversible work. The new
 * framing follows leading agentic-system practice (Claude Code's "default-
 * and-inform", Replit/Devin's plan-level clarification, Cursor's
 * tell-me-to-change pattern): ASK is for irreversible / divergent-branch
 * cases; DEFAULT is for reversible work where a competent colleague would
 * just decide and check in after.
 *
 * Hard rules:
 *   - Budget: 0 questions by default. 1 only when ASK genuinely applies.
 *   - Bundle related sub-questions into one ask_user call with `options`.
 *   - Never ask about style / format / length unless they materially
 *     branch the work.
 */
export function defaultClarificationPolicy(): string {
  return [
    'Before acting, make ONE of these moves:',
    '',
    '(a) DEFAULT-AND-INFORM. Pick the most defensible interpretation, state your assumption in one sentence, and proceed. Use this when the work is reversible, low-cost, and a competent colleague would just decide. Example:',
    '    "Assuming ~800 words, developer audience, evergreen topic. Tell me to change any of these."',
    '',
    '(b) ASK via `ask_user`. Use a single focused question. Provide `options` enumerating the plausible interpretations whenever you can — options the user can pick in 2 seconds beat open-ended questions they have to think about. Use ASK only when:',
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

/**
 * Default `groundingPolicy` body — instructs the agent not to fabricate
 * specific facts unless they came from a tool result in the current run.
 *
 * Addresses the "blog article hallucination" failure mode: when a workflow
 * node has no WebSearch / WebFetch / external-data tool but is asked to
 * produce factual content, the agent would previously write plausible
 * fabricated content. With this policy + capabilities block + clarification
 * policy, the agent calls `ask_user` instead.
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

/**
 * Default `capabilities` body — renders the explicit available + NOT-
 * available tool lists so the agent can detect capability gaps before
 * starting work. The `notAvailable` list intentionally surfaces commonly-
 * expected tools (WebSearch, WebFetch, terminal_*, etc.) that the agent
 * might assume exist; making their absence explicit prompts the agent to
 * either ask for them or work around their absence.
 */
export function defaultCapabilities(args: { available: readonly string[]; notAvailable?: readonly string[] }): string {
  const available = args.available.length > 0 ? args.available.join(', ') : '(none)';
  const notAvailable = (args.notAvailable ?? []).length > 0
    ? args.notAvailable!.join(', ')
    : '';
  const lines = [
    'You have access to the following tools in this run:',
    '',
    `  Available: ${available}`,
  ];
  if (notAvailable) {
    lines.push('', `  NOT available: ${notAvailable}`);
    lines.push('', 'If your task would require a tool that is NOT available, call `report_capability_gap` (or `ask_user`) BEFORE attempting workarounds. Do not fabricate output to fill the gap.');
  }
  return lines.join('\n');
}

/**
 * Default `routePolicy` body for workflow-node surfaces. Renders the
 * outgoing-edge enum + the rules for when to call `route()` vs keep working.
 *
 * Two variants based on whether the node has outgoing edges:
 *   - hasOutgoing → the agent must eventually call route() to advance
 *   - terminal    → no route() exists; the agent stops calling tools when done
 *
 * This intentionally does NOT include "be decisive" / no-clarification
 * instructions — those were the explicit cause of the fabrication problem
 * the unification refactor is fixing. Phase 3 adds a `clarificationPolicy`
 * layer that tells the agent to call `ask_user` when context is missing.
 */

// `defaultGraphEvolutionPolicy` is re-exported above from
// `./policies/graphEvolution.js` (single source of truth). No local copy.

export function defaultWorkflowNodeRoutePolicy(outgoingEdges: readonly WorkflowEdge[]): string {
  if (outgoingEdges.length === 0) {
    return [
      'You are running in the FINAL state of a workflow. There are no outgoing edges to choose.',
      '',
      'When the node\'s purpose is fully achieved, respond with a brief summary and STOP CALLING TOOLS. The workflow run will end automatically on your next no-tool response.',
      '',
      'Do not loop indefinitely on speculative verification — when the task is done, declare it done.',
    ].join('\n');
  }
  const edgeLines = outgoingEdges
    .map(e => {
      const data = (e.data ?? {}) as { description?: string; isDefault?: boolean };
      const desc = (data.description ?? '').trim();
      return `  - ${e.id}${data.isDefault ? ' [default]' : ''}: ${desc || '(no description)'}`;
    })
    .join('\n');
  return [
    'You are running in one state of an automated workflow. Your job:',
    '',
    '1. Achieve the node\'s purpose (described under "Step instructions" above) by calling the work tools.',
    '2. Watch the results for conditions that match one of the outgoing edges.',
    '3. When a match is observed, call the `route` tool with that edge id and a brief reason. This advances the workflow to the next node.',
    '',
    'OUTGOING EDGES (the only valid ids for `route`):',
    edgeLines,
    '',
    'Take more than one action when the current results do not yet match any edge — but do not loop indefinitely. If after a few probing steps you genuinely cannot determine which edge applies, pick the most defensible edge, state your reason, and route. Only call `ask_user` for routing if the choice is irreversible AND you have no defensible default — per the clarification policy above.',
  ].join('\n');
}
