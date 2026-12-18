/**
 * Compositional policy library for AgentRun prompt layers.
 *
 * Each policy module exports a `default<Name>Policy()` (or `default<Name>()`)
 * function that returns the layer body. Compose them via
 * `appendAgentRunLayers` in `../promptLayers.ts`.
 *
 * Add a new policy by:
 *   1. Creating a new module under this directory
 *   2. Re-exporting from this index
 *   3. Adding a `<name>Policy` field to `PromptLayers` in `../types.ts`
 *   4. Adding a `pushBlock` call in `appendAgentRunLayers`
 *   5. (Optionally) auto-injecting it for `surface === 'workflow-node'` in
 *      `AgentRun.start`
 */
export { defaultCapabilities } from './capabilities.js';
export { defaultClarificationPolicy } from './clarification.js';
export { defaultGraphEvolutionPolicy } from './graphEvolution.js';
export { defaultGroundingPolicy } from './grounding.js';
export { defaultReflectionPolicy } from './reflectionPolicy.js';
export { defaultWorkflowNodeRoutePolicy } from './workflowNodeRoute.js';
