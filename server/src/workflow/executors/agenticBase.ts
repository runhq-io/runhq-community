/**
 * Shared boilerplate for workflow-node executors in agentic mode.
 *
 * Terminal, HTTP, and File executors all call `runAgent` (the
 * AgentRun surface) with a structurally identical options shape. Before this
 * helper existed, each executor duplicated ~30 LOC of plumbing:
 *
 *   - Compute `allowModifyWorkflow` from job flags
 *   - Push `'modify_workflow'` + `'inspect_workflow'` onto `toolPolicyInclude` when allowed
 *   - Resolve `mainObjective` from `exec.ctx.$job`
 *   - Resolve `workflowTopology` from engine + run state
 *   - Build the `AgentRunStartOptions` literal with the same field set
 *
 * `buildAgenticRunArgs` captures all of that. Each executor now passes only
 * what's actually variable: the base tool-policy include list, the node-
 * scoped pre-bound tools, the resolved `instructions` string, and the
 * `userMessage` that primes the agent's first turn.
 *
 * Adding a new agentic executor (e.g. ssh, mcp) now requires writing
 * `executeAgentic` as ~10 LOC of helper invocation + result mapping, vs
 * the previous ~80 LOC of duplicated plumbing.
 */

import type { WorkflowNode } from '@runhq/server-protocol';
import type { Tool, ToolResult } from '@runhq/server-runtime';
import type { ExecutionContext, WorkflowEngineRef } from './base.js';
import type { AdditionalTool, AgentRunStartOptions } from '../../agent/types.js';
import type { AgentLike } from '../../services/agentLoopFactory.js';
import type { AgentChatPoster } from '../claudeTypes.js';
import type { WorkflowService } from '../service.js';
import type { WorkflowEditTarget } from '../editTarget.js';
import { resolveMainObjective, resolveWorkflowTopology } from '../agenticContext.js';
import { resolveString, resolveValue } from '../templating.js';
import { buildMemoryTools, describeAvailableMemory, memoryTemplateValue } from '../memoryTools.js';

// ---------------------------------------------------------------------------
// Agentic tool-argument templating.
//
// Deterministic nodes resolve `{{nodeId.field}}` / `{{secret.NAME}}` /
// `{{memory.ns.key}}` in their config before acting. The AGENTIC node tools
// (http_request, …) historically did NOT — http_request substituted only
// `{{secret.*}}` — so an agent that (reasonably, per the design-loop's
// cross-node-data-flow guidance) wrote `{{wnode_x.title}}` in an http body got
// the LITERAL placeholder: a post published with a literal `{{wnode…title}}`
// (both a blog publish and its comment broke here). This resolver gives agentic tools the SAME resolution surface, so a
// reference resolves whether the upstream node ran deterministically or
// agentically. Secret values resolve server-side (the agent only ever writes
// the placeholder); callers that echo a resolved string back to the model must
// use the ORIGINAL argument or redact, so resolved secret values never enter
// the conversation.
// ---------------------------------------------------------------------------

export interface AgenticArgResolver {
  /** Resolve `{{...}}` in a string; throws UnresolvedReferenceError on an unknown ref. */
  str(s: string): string;
  /** Deep-resolve `{{...}}` in a JSON value (object/array/string), preserving structure. */
  deep(v: unknown): unknown;
}

export function buildAgenticArgResolver(exec: ExecutionContext): AgenticArgResolver {
  const ctx = { ...exec.ctx, secret: exec.secrets ?? {}, memory: memoryTemplateValue(exec) };
  const deep = (v: unknown): unknown => {
    if (typeof v === 'string') return resolveValue(v, ctx);
    if (Array.isArray(v)) return v.map(deep);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = deep(val);
      return out;
    }
    return v;
  };
  return { str: (s: string): string => resolveString(s, ctx), deep };
}

// ---------------------------------------------------------------------------
// Instruction templating for agentic nodes.
//
// A node's `instructions` can reference upstream output the same way every
// other node field does — `{{wnode_publish.postLink}}`, `{{$job.taskId}}`.
// The chat and terminal executors already resolve these; http and file did
// NOT, so an agent received the literal `{{...}}` text and tried to act on it
// (e.g. a node told to visit `{{wnode_publish.postLink}}`
// acted on that raw string → SSRF "invalid URL"). This resolves ctx references
// in instructions WITHOUT inlining Secret Variable VALUES into the prompt:
// `{{secret.NAME}}` is left as a literal placeholder (the node's own secret
// mechanism — http's server-side substitution — supplies the value at use
// time, never to the model).
// ---------------------------------------------------------------------------

const SECRET_PLACEHOLDER_PROXY: Record<string, string> = new Proxy(
  {},
  {
    get: (_t, prop): string | undefined =>
      typeof prop === 'string' ? `{{secret.${prop}}}` : undefined,
    has: (): boolean => true,
  },
);

export function resolveAgenticInstructions(raw: string, exec: ExecutionContext): string {
  if (!raw || !raw.includes('{{')) return raw;
  return resolveString(raw, { ...exec.ctx, secret: SECRET_PLACEHOLDER_PROXY, memory: memoryTemplateValue(exec) });
}

// ---------------------------------------------------------------------------
// Structured-output channel for agentic nodes.
//
// Deterministic nodes expose their result for downstream `{{nodeId.field}}`
// templating (http → `.body`/`.status`, terminal → `.output`). Agentic nodes
// only returned routing metadata (takenEdgeId, tokensConsumed, …) — so a
// pipeline that wired `terminal.command = "... {{http_node.body}} ..."`
// failed at runtime with `templating: unresolved reference` the moment an
// upstream node was agentic (e.g. an agentic GET-titles node feeding a
// Codex terminal). The chat node solved this for itself with a
// private `provide_output` tool; this hoists the same mechanism so EVERY
// agentic executor (terminal/http/file) gets a structured-output
// channel and downstream templating resolves regardless of node mode.
// ---------------------------------------------------------------------------

export interface NodeOutputCapture {
  value: Record<string, unknown> | null;
}

export const PROVIDE_OUTPUT_INSTRUCTION =
  '\n\nIf this node produces data that later nodes consume (they reference it as ' +
  '`{{thisNode.FIELD}}`), call the `provide_output` tool ONCE with a JSON object ' +
  'whose keys are those fields (e.g. `{ "title": "…", "body": [...] }`). Tool input ' +
  'is validated, so this is the reliable way to pass structured data down the graph — ' +
  'do NOT rely on the next node reading your prose.';

export function buildProvideOutputTool(capture: NodeOutputCapture): AdditionalTool {
  const definition: Tool = {
    name: 'provide_output',
    description:
      "Provide this node's structured result for downstream nodes to consume. " +
      'Pass a JSON object whose keys are the fields later nodes reference as ' +
      '`{{thisNode.KEY}}` (e.g. `{ "title": "…", "content": "…" }`). Call once with ' +
      'the final result; the last call wins.',
    input_schema: {
      type: 'object',
      properties: {
        data: {
          type: 'object',
          description: "Structured result object; its keys become this node's referenceable output fields.",
          additionalProperties: true,
        },
      },
      required: ['data'],
    },
  };
  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    const data = input.data;
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { success: false, error: 'provide_output: `data` must be a JSON object (key/value fields).' };
    }
    capture.value = data as Record<string, unknown>;
    return { success: true, output: 'Structured output recorded for downstream nodes.' };
  };
  return { definition, handle };
}

/**
 * Merge an agentic node's structured output (from `provide_output` and/or an
 * executor-specific auto-capture like the last http response) UNDER the
 * reserved routing fields, so `{{node.field}}` resolves while routing
 * metadata (takenEdgeId, tokensConsumed, terminalFailure, …) can never be
 * shadowed by an agent-chosen key of the same name.
 */
export function withProvidedOutput(
  reserved: Record<string, unknown>,
  ...captures: Array<Record<string, unknown> | null | undefined>
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const c of captures) if (c) Object.assign(merged, c);
  return { ...merged, ...reserved };
}

/**
 * Fail the step when the node's agent loop terminated abnormally.
 *
 * `terminalFailure` is set when the loop ended via `state:error` — an API
 * failure (rate limit, network), the max-actions cap, or any other abnormal
 * stop. In every one of those cases the node did NOT complete its
 * instructions, so reporting the executor result as a success and letting
 * the engine fall back to first-edge routing silently corrupts the run:
 * downstream nodes execute against work that never happened and the run
 * finishes "completed" having done nothing (observed live: a rate-limited
 * minute window produced a fully-"completed" publish pipeline with zero
 * published output). Throwing here routes through the engine's per-step
 * catch → step failed → run failed, which is the honest outcome.
 *
 * Loops that end NORMALLY without calling route() (the model finished its
 * turn with plain text) have no terminalFailure and keep the existing
 * fallback-edge behavior — that path is the designed "node done, move on".
 */
export function assertAgenticLoopCompleted(
  result: { terminalFailure?: { code: string; message: string } | undefined },
  nodeType: string,
): void {
  if (result.terminalFailure) {
    throw new Error(
      `${nodeType} node agent loop failed (${result.terminalFailure.code}): ${result.terminalFailure.message}`,
    );
  }
}

export interface AgenticRunArgsInput {
  /** The resolved agent identity for this run. */
  agent: AgentLike;
  /** The current node being executed. */
  node: WorkflowNode;
  /** Execution context — job id, run id, ctx, signal, etc. */
  exec: ExecutionContext;

  /**
   * Base set of universal tools the agent should see. Terminal includes
   * 'terminal_run' / 'terminal_read'; HTTP includes http_request, etc.
   * `modify_workflow` is appended automatically when the workflow flag
   * allows it — callers should NOT include it here.
   */
  baseToolPolicyInclude: readonly string[];

  /**
   * Node-scoped tool definitions (pre-bound to sessionId, cwd, etc.) that shadow their universal namesakes. Passed as
   * `additionalTools` to AgentRun, which dedupe-wins them over the
   * universal versions.
   */
  nodeScopedTools: readonly AdditionalTool[];

  /**
   * The resolved instructions for this node — already interpolated and
   * augmented if the executor needs to prepend kickoff notes (terminal
   * does this when a Command was also set).
   */
  instructions: string;

  /**
   * First user message that primes the agent's reasoning. Each executor
   * tunes this slightly ("Use the available tools…", "Use http_request…") so the agent's first turn lands in the right frame.
   */
  userMessage: string;

  /** WorkflowService — used to gate modify_workflow availability. */
  workflowService?: WorkflowService;
  /** Workflow engine reference — used for topology resolution + gating. */
  engine?: WorkflowEngineRef;
  /** Chat surface — forwarded to AgentRun's hooks. */
  chatPoster?: AgentChatPoster;
  /** Typed destructive-op approval store — forwarded to AgentRun for modify_workflow gating. */
  approvalStore?: import('../destructiveOpApproval.js').PendingApprovalStore;
}

/**
 * Compose the `AgentRunStartOptions` an agentic workflow-node run needs.
 * Centralizes the plumbing each executor used to duplicate.
 */
export function buildAgenticRunArgs(
  input: AgenticRunArgsInput,
): AgentRunStartOptions & { userMessage: string } {
  const { agent, node, exec, baseToolPolicyInclude, nodeScopedTools, instructions, userMessage } = input;

  // modify_workflow is allowed unless the job def explicitly disables it.
  // workflowService must be wired AND the flag must not be `false`.
  const allowModifyWorkflow =
    !!input.workflowService &&
    input.engine?.getJobDefinition?.(exec.jobId)?.flags?.allowAgentModification !== false;
  const toolPolicyInclude = [...baseToolPolicyInclude];
  if (allowModifyWorkflow) {
    // inspect_workflow is the read-only companion to modify_workflow — it
    // shares the same gate (workflowService wired + modification allowed)
    // and is dispatched by ServerToolExecutor to the same edit target.
    toolPolicyInclude.push('modify_workflow', 'inspect_workflow');
  }

  // Cross-run memory: every agentic node (terminal/http/file/chat) and the
  // repair turn gets memory_* tools. The namespace SUMMARY is run-volatile (it
  // grows as memory accumulates), so it is NOT appended to the system prompt —
  // it rides in the first user turn (see volatileRunContext below).
  let mergedNodeTools: readonly AdditionalTool[] = nodeScopedTools;
  let memorySummary = '';
  if (exec.memory && exec.agentId) {
    toolPolicyInclude.push('memory_set', 'memory_get', 'memory_list', 'memory_delete');
    mergedNodeTools = [...nodeScopedTools, ...buildMemoryTools(exec.memory, exec.agentId, exec.runId)];
    memorySummary = describeAvailableMemory(exec.memory, exec.agentId).trim();
  }
  // stepInstructions stays exactly the node's instructions — stable across runs
  // of the same node, so the system+tools prefix is byte-identical run-to-run
  // and the ~18K-token cache prefix is READ (0.1×) instead of rewritten (1.25×).
  const stepInstructions = instructions;

  const mainObjective = resolveMainObjective(exec.ctx.$job);
  const workflowTopology = resolveWorkflowTopology(input.engine, exec.jobId, exec.runId, node.id);

  // PROMPT-CACHE COST FIX: the live workflow topology (per-node
  // status badges + cursor) and the memory-namespace summary both change every
  // run. When they sat inside the cached system prompt, each node's first turn
  // each run was a cache MISS → a full ~18K-token prefix rewrite (236 such cold
  // writes ≈ 65% of a debug session's spend). They are graph/run *state*, not
  // stable instructions, so they belong AFTER the cache breakpoint — in the
  // first user turn. The system+tools prefix is now stable per node across runs
  // and served from cache; only the (already per-run) conversation carries the
  // volatile state. The agent sees the same information either way.
  const volatileRunContext = [
    workflowTopology
      ? `<workflow_topology>\n${workflowTopology}\n</workflow_topology>\n` +
        `Use this topology to decide whether to take an existing edge or add a new node/edge via ` +
        `modify_workflow. Modify only when no existing edge can advance the objective.`
      : '',
    memorySummary,
  ].filter(Boolean).join('\n\n');
  const effectiveUserMessage = volatileRunContext
    ? `${volatileRunContext}\n\n${userMessage}`
    : userMessage;

  // Construct the job edit target from the data this workflow-node run
  // already carries — mirroring exactly what `AgentConversationService
  // .runTurn` passes for the design loop. Without this, `createAgentLoop`
  // builds a `ServerToolExecutor` whose `this.target` is undefined; its
  // inspect/modify_workflow target resolution then falls back to `this.jobId`
  // and throws `inspect_workflow: jobId required in this call site` whenever
  // a workflow-node run's `exec.jobId` is falsy (the production condition).
  // Threading the target makes resolution independent of a truthy jobId.
  const editTarget: WorkflowEditTarget = {
    kind: 'job',
    jobId: exec.jobId,
    agentEntityId: exec.agentId,
    runId: exec.runId,
    nodeId: node.id,
  };

  return {
    surface: 'workflow-node',
    agent,
    jobId: exec.jobId,
    target: editTarget,
    ...(exec.channelId !== undefined ? { channelId: exec.channelId } : {}),
    ...(exec.agentId !== null ? { agentEntityId: exec.agentId } : {}),
    ...(exec.authToken !== undefined ? { authToken: exec.authToken } : {}),
    // workflowTopology is deliberately NOT a prompt layer — it now rides in the
    // first user turn (effectiveUserMessage) to keep the cached system prefix
    // stable across runs. See the PROMPT-CACHE COST FIX note above.
    promptLayers: {
      stepInstructions,
      ...(mainObjective ? { mainObjective } : {}),
    },
    toolPolicy: { include: toolPolicyInclude },
    outgoingEdges: exec.getOutgoingEdges(node.id),
    additionalTools: mergedNodeTools,
    trigger: { startedAt: new Date().toISOString() },
    ctx: exec.ctx,
    hooks: {
      ...(input.chatPoster !== undefined ? { chatPoster: input.chatPoster } : {}),
    },
    signal: exec.signal,
    runId: exec.runId,
    currentNodeId: node.id,
    ...(input.engine !== undefined ? { engine: input.engine } : {}),
    ...(input.approvalStore !== undefined ? { approvalStore: input.approvalStore } : {}),
    userMessage: effectiveUserMessage,
  };
}
