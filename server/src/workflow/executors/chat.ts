/**
 * Chat node executor — pure-reasoning agentic node.
 *
 * Unlike terminal/http/file (which combine a work tool with optional
 * agentic instructions), `chat` has NO node-scoped work tools. It exists for
 * thinking, content generation, coordination, and `ask_user` / `route` /
 * `modify_workflow` flows. The agent's only "actions" are talking to the
 * user, routing, and (when allowed) restructuring the graph.
 *
 * `instructions` is required by the schema — a chat node with no
 * instructions has nothing to do.
 *
 * Use cases:
 *   - "Generate a blog post about X" (no shell or HTTP needed)
 *   - "Decide which branch to take based on prior context"
 *   - Coordinator nodes that ask the user clarifying questions and then
 *     call modify_workflow to evolve the graph
 *
 * Implementation: thin delegate to `buildAgenticRunArgs` with an empty
 * `nodeScopedTools` array and an empty `baseToolPolicyInclude`. The
 * agent still gets `ask_user`, `route`, `modify_workflow`, and
 * `report_capability_gap` from the universal AgentRun layer.
 *
 * Secret Variables: the project's Secret Variable NAMES (never values) are
 * appended to the system prompt so the agent knows what is available. A
 * `read_secret` tool lets the agent read individual values on-demand; only
 * names present in `exec.secrets` are accessible (calling with any other name
 * returns an error). Each value read is registered with the run's Redactor so
 * any subsequent thought/text event echoing it is automatically masked.
 */
import type { WorkflowNode } from '@runhq/server-protocol';
import type { NodeExecutor, ExecutionContext } from './base.js';
import { resolveString } from '../templating.js';
import type { AgentChatPoster } from '../claudeTypes.js';
import type { WorkflowEngine } from '../engine.js';
import type { WorkflowService } from '../service.js';
import { assertAgenticLoopCompleted, buildAgenticRunArgs } from './agenticBase.js';
import type { AdditionalTool, AgentRunStarter } from '../../agent/types.js';
import type { Tool, ToolResult } from '@runhq/server-runtime';
import type { AgentResolver } from './terminal.js';
import { buildChatNodeOutput } from './chatOutput.js';
import type { Redactor } from '../redactor.js';

type ChatNode = Extract<WorkflowNode, { type: 'chat' }>;

export interface ChatNodeExecutorDeps {
  /** Required — chat is always agentic. Optional in the type for parity
   * with other executor deps shapes, but a chat node will throw at run-time
   * without it (this is the only required dep — without runAgent there's
   * literally nothing the chat node can do). */
  runAgent?: AgentRunStarter;
  /** Required — resolves the AgentLike for the run. */
  resolveAgent: AgentResolver;
  /**
   * Engine reference — enables `modify_workflow` (gated by flag), active-
   * loop registration, and topology resolution.
   */
  engine?: WorkflowEngine;
  /** Gates `modify_workflow` on the agent's tool surface. */
  workflowService?: WorkflowService;
  /** Posts assistant output to the backing chat channel. */
  chatPoster?: AgentChatPoster;
  /** Typed destructive-op approval store — forwarded to AgentRun for modify_workflow gating. */
  approvalStore?: import('../destructiveOpApproval.js').PendingApprovalStore;
}

// ---------------------------------------------------------------------------
// describeAvailableSecrets
//
// Compose a short, model-facing prose section listing the project's Secret
// Variable NAMES. Values are intentionally excluded — the agent reads them
// lazily via read_secret so they never appear in the system prompt (reducing
// transcript leak surface).
//
// Returns '' when there are no secrets, so the caller can skip appending.
// ---------------------------------------------------------------------------

function describeAvailableSecrets(secrets: Record<string, string>): string {
  const names = Object.keys(secrets);
  if (names.length === 0) return '';
  return (
    '\n\nAvailable Secret Variables (use the read_secret tool to read a value at the moment you need it; ' +
    'do NOT ask the user for these values, and never echo them):\n' +
    names.map(n => `- ${n}`).join('\n')
  );
}

// ---------------------------------------------------------------------------
// buildReadSecretTool
//
// Returns an AdditionalTool whose handler is scoped to `secrets` — the Secret
// Variable map available to THIS run. Calling with a name that isn't present
// returns an error.
//
// The returned value is registered with the run's Redactor (when one is
// provided) before being returned to the agent, so any subsequent thought /
// text events that echo the secret value are automatically masked.
// ---------------------------------------------------------------------------

function buildReadSecretTool(
  secrets: Record<string, string>,
  redactor?: Redactor,
): AdditionalTool {
  const definition: Tool = {
    name: 'read_secret',
    description:
      'Read a Secret Variable available to this project. Only names listed in the system ' +
      'prompt are accessible. Returns the raw value; it is automatically redacted in emitted logs.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The secret name (as listed in the system prompt).' },
      },
      required: ['name'],
    },
  };

  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    const name = String(input.name ?? '');
    if (!(name in secrets)) {
      const avail = Object.keys(secrets).join(', ') || '(none)';
      return { success: false, error: `secret '${name}' is not available. Available: ${avail}` };
    }
    const value = secrets[name];
    redactor?.register(value, `[REDACTED:${name}]`);
    return { success: true, output: value };
  };

  return { definition, handle };
}

// ---------------------------------------------------------------------------
// buildProvideOutputTool
//
// A node-scoped tool the agent calls to hand STRUCTURED data to downstream
// nodes. Tool inputs are validated as JSON by the API, so whatever the agent
// passes is always well-formed — this sidesteps the fragility of asking the
// model to emit a fenced ```json block in prose (a 600-word value with
// unescaped quotes produces invalid JSON that JSON.parse rejects).
//
// The handler records the latest payload into `capture` (last call wins) and
// returns success. The executor reads `capture.value` after the run and feeds
// it to buildChatNodeOutput as the authoritative structured output.
// ---------------------------------------------------------------------------

interface OutputCapture { value: Record<string, unknown> | null }

function buildProvideOutputTool(capture: OutputCapture): AdditionalTool {
  const definition: Tool = {
    name: 'provide_output',
    description:
      'Provide this node\'s structured result for downstream nodes to consume. ' +
      'Pass a JSON object whose keys are the fields later nodes reference (e.g. ' +
      '`{ "title": "...", "content": "..." }`). Call this INSTEAD of embedding ' +
      'JSON in your prose — tool input is validated, so it is the reliable way ' +
      'to pass structured data down the graph. Call it once with the final result.',
    input_schema: {
      type: 'object',
      properties: {
        data: {
          type: 'object',
          description: 'The structured result object. Its keys become referenceable fields on this node\'s output.',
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

export class ChatNodeExecutor implements NodeExecutor<ChatNode> {
  readonly type = 'chat' as const;

  constructor(private deps: ChatNodeExecutorDeps) {}

  async execute(node: ChatNode, exec: ExecutionContext): Promise<unknown> {
    let instructions = resolveString(node.data.instructions ?? '', exec.ctx).trim();
    if (!instructions) {
      // Schema requires non-empty instructions, but if somehow stripped by
      // templating (e.g. all-template that resolved to ''), fail loud so the
      // workflow author sees the issue.
      throw new Error(`chat node ${node.id}: instructions resolved to empty string`);
    }

    if (!this.deps.runAgent) {
      throw new Error(`chat: runAgent not wired (chat is always agentic — wire AgentRun.start)`);
    }
    const agent = this.deps.resolveAgent(exec.jobId, exec.agentId);
    if (!agent) {
      throw new Error(`chat: agent ${exec.agentId ?? '(null)'} not found for job ${exec.jobId}`);
    }

    // ---------------------------------------------------------------------------
    // Secret Variables
    //
    // The run-scoped Secret Variables (resolved upstream and placed on
    // `exec.secrets`) are surfaced to the agent by NAME only — the prompt never
    // contains values. A `read_secret` tool lets the agent read a value at the
    // moment it needs it; each value read is registered with the redactor.
    // ---------------------------------------------------------------------------
    const additionalTools: AdditionalTool[] = [];

    // Structured-output channel: the agent calls `provide_output({ data })` to
    // hand validated JSON to downstream nodes, instead of embedding a fragile
    // fenced ```json block in prose. Capture holds the last payload.
    const outputCapture: OutputCapture = { value: null };
    additionalTools.push(buildProvideOutputTool(outputCapture));
    instructions = instructions +
      '\n\nIf your result is structured data that downstream nodes will consume ' +
      '(for example fields like `title` and `content`), call the `provide_output` ' +
      'tool with a JSON object of those fields rather than embedding JSON in your ' +
      'reply. Tool input is validated, so this is the reliable way to pass ' +
      'structured data to later nodes.';

    const secrets = exec.secrets ?? {};
    const secretSection = describeAvailableSecrets(secrets);
    if (secretSection) instructions = instructions + secretSection;
    if (Object.keys(secrets).length > 0) additionalTools.push(buildReadSecretTool(secrets, exec.redactor));

    const handle = await this.deps.runAgent(buildAgenticRunArgs({
      agent, node, exec,
      // Chat has NO base tools — no terminal_*, http_*, file_*.
      // Universal tools (ask_user, route, modify_workflow, report_capability_gap)
      // are injected by AgentRun itself, not by the executor.
      baseToolPolicyInclude: [],
      nodeScopedTools: additionalTools,
      instructions,
      userMessage: 'Begin. Reason about the node\'s purpose and call `ask_user` / `modify_workflow` / `route` as appropriate. The pipeline is the response — when graph evolution is the goal, build it via modify_workflow and route. When generating content, your final assistant text is the output.',
      ...(this.deps.workflowService !== undefined ? { workflowService: this.deps.workflowService } : {}),
      ...(this.deps.engine !== undefined ? { engine: this.deps.engine } : {}),
      ...(this.deps.approvalStore !== undefined ? { approvalStore: this.deps.approvalStore } : {}),
      ...(this.deps.chatPoster !== undefined ? { chatPoster: this.deps.chatPoster } : {}),
    }));

    let lastVisibleText = '';
    handle.on('text.delta', (event) => {
      if (event.chunk.trim()) lastVisibleText = event.chunk;
    });
    handle.on('thinking.delta', (event) => {
      if (event.chunk.trim()) lastVisibleText = event.chunk;
    });

    const result = await handle.result;
    assertAgenticLoopCompleted(result, 'chat');
    const message = result.finalText.trim()
      ? result.finalText
      : (result.lastVisibleText?.trim() ? result.lastVisibleText : lastVisibleText);

    return buildChatNodeOutput({
      message,
      takenEdgeId: result.takenEdgeId,
      routeReason: result.routeReason,
      tokensConsumed: result.tokensConsumed,
      // provide_output (validated JSON) takes precedence over parsing prose.
      ...(outputCapture.value !== null ? { structured: outputCapture.value } : {}),
      ...(result.fallback ? { fallback: result.fallback } : {}),
      ...(result.terminalFailure ? { terminalFailure: result.terminalFailure } : {}),
    });
  }
}
