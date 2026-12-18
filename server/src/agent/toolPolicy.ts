/**
 * Tool policy — name-based filter over the universal tool registry.
 *
 * AgentRun receives a tool list from `agentLoopFactory.buildAgentTools` (the
 * server-default categories ∩ agent.enabledTools) and applies this filter to
 * scope what each surface exposes:
 *
 *   - chat surface: typically no policy (all tools the agent can access)
 *   - workflow-node surface: tight whitelist (file_read/write/..., ask_user,
 *     modify_workflow, report_capability_gap, ...)
 *   - scheduled / webhook: same as chat by default
 *
 * Whitelist semantics: `include` filters first (only listed names pass);
 * `exclude` filters after (listed names are removed). When neither is set,
 * the input list is returned unchanged.
 */

import type { Tool } from '@runhq/server-runtime';
import type { ToolPolicy } from './types.js';

export function applyToolPolicy(tools: readonly Tool[], policy?: ToolPolicy): Tool[] {
  if (!policy || (!policy.include && !policy.exclude)) {
    return [...tools];
  }
  let filtered: readonly Tool[] = tools;
  if (policy.include) {
    const allowed = new Set(policy.include);
    filtered = filtered.filter(t => allowed.has(t.name));
  }
  if (policy.exclude) {
    const denied = new Set(policy.exclude);
    filtered = filtered.filter(t => !denied.has(t.name));
  }
  return [...filtered];
}

/**
 * Validate a policy against the available tools — surfaces a configuration
 * error when `include` lists names that don't exist in the registry. Returns
 * the list of missing names (empty when valid).
 */
export function missingPolicyTools(tools: readonly Tool[], policy?: ToolPolicy): string[] {
  if (!policy?.include) return [];
  const available = new Set(tools.map(t => t.name));
  return policy.include.filter(name => !available.has(name));
}
