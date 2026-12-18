import type { Anthropic } from '@anthropic-ai/sdk';
import type { ChatMessage, MultimodalUserInput, AgentWorkflow } from '@runhq/server-protocol';
import type { OperatorAgentRow, ActiveGoalRow } from '../db/schema.js';
import type { WorkflowService } from '../workflow/service.js';
import type { WorkflowRunService, PersistedRun } from '../workflow/runService.js';
import type { WorkflowRunEventsStore } from '../workflow/runEventsStore.js';
import { compactYamlProjection } from './compactYamlProjection.js';

/**
 * Approximate token budget for the conversation-history portion of a turn's
 * Anthropic request. Uses a 4-chars-per-token heuristic; a real tokenizer
 * (or summary-aware budgeting) replaces this in M8.
 */
export const OPERATOR_CHAT_HISTORY_BUDGET_TOKENS = 100_000;
const CHARS_PER_TOKEN = 4;

/**
 * Subset of `ActiveGoalService` consumed by the builder. M8 wires the full
 * {@link ActiveGoalService} here; M5 used an inline reader. The shape
 * accepts both `null` and `undefined` because `ActiveGoalService.get`
 * returns `undefined` while the M5 inline reader returned `null`.
 */
export interface ActiveGoalReader {
  get(channelId: string): ActiveGoalRow | null | undefined;
}

/**
 * Subset of {@link OperatorMemoryService} consumed by the builder (M8 D14).
 * Decoupled into a narrow interface so the builder can render
 * `<channel_summary>` blocks without depending on the full memory-service
 * surface, and tests can stub a fixed summary trivially.
 */
export interface ChannelSummaryReader {
  getLatestSummary(channelId: string): {
    summaryText: string;
    coversUntilSeq: number;
  } | undefined;
}

export interface OperatorContextBuilderDeps {
  workflowService: WorkflowService;
  workflowRunService: WorkflowRunService;
  runEventsStore: WorkflowRunEventsStore;
  activeGoalService: ActiveGoalReader;
  /**
   * Optional channel-summary reader. When wired, the dynamic header
   * prepends a `<channel_summary>` block before the active-goal /
   * workflow / recent-runs / node-states sections, and downstream
   * history fetches by {@link OperatorService} can start from
   * `coversUntilSeq + 1`. Omitted in legacy fixtures (pre-D14).
   */
  channelSummary?: ChannelSummaryReader;
}

export interface BuildContextArgs {
  operatorAgent: OperatorAgentRow;
  workflowId: string;
  channelId: string;
  userInput: MultimodalUserInput;
  /** Pre-fetched chat history in chronological order (oldest first). */
  history: ChatMessage[];
}

/**
 * Anthropic-shaped pieces returned by the builder. The first system block
 * carries `cache_control: { type: 'ephemeral' }` so subsequent turns hit the
 * prompt cache; the dynamic block stays uncached so per-turn workflow state
 * is always fresh.
 */
export interface BuiltContext {
  system: Anthropic.TextBlockParam[];
  messages: Anthropic.MessageParam[];
}

/** Hard cap on `<recent_runs>` rows embedded in the dynamic header. */
const RECENT_RUNS_LIMIT = 10;

const STATIC_PERSONA = [
  'You are the Operator for the workflow associated with this channel.',
  '',
  "You are responsible for understanding the user's intent, calling the",
  'read-only tools to investigate, and reporting findings. You may not yet',
  'edit the graph or trigger runs — those tools will be added in a later',
  'release.',
  '',
  'Tools available to you on this turn are listed in the `tools` field below.',
  'Always prefer summary modes (smaller context) unless the user has',
  'explicitly asked for detail.',
].join('\n');

/**
 * Builds the per-turn Anthropic request shape for the Operator.
 *
 * Layout:
 *   1. **System** — two blocks: a cached persona + an uncached dynamic
 *      header containing `<workflow>`, `<recent_runs>`, `<node_states>`,
 *      and (when present) `<active_goal>`.
 *   2. **Messages** — the chat history mapped to user/assistant turns
 *      (system messages used for phase markers / thinking / engine events
 *      are skipped; bare system messages fall through as `user`-role
 *      annotations), then the current `userInput` as the final user message.
 *
 * The conversation history is back-truncated by an approximate token budget
 * (`OPERATOR_CHAT_HISTORY_BUDGET_TOKENS`) before assembly so a long-running
 * channel can't blow past Claude's context window. The current user
 * message is *always* preserved.
 */
export class OperatorContextBuilder {
  constructor(private readonly deps: OperatorContextBuilderDeps) {}

  build(args: BuildContextArgs): BuiltContext {
    const wf = this.deps.workflowService.getById(args.workflowId);
    const recentRuns = this.deps.workflowRunService.listForChannel(args.channelId, {
      limit: RECENT_RUNS_LIMIT,
      offset: 0,
    });
    const activeGoal = this.deps.activeGoalService.get(args.channelId) ?? null;
    const channelSummary = this.deps.channelSummary?.getLatestSummary(args.channelId) ?? null;

    const system: Anthropic.TextBlockParam[] = [
      {
        type: 'text',
        text: this.buildStaticSystem(args.operatorAgent),
        cache_control: { type: 'ephemeral' },
      },
      {
        type: 'text',
        text: this.buildDynamicHeader({
          workflowId: args.workflowId,
          workflow: wf,
          recentRuns,
          activeGoal,
          channelSummary,
        }),
      },
    ];

    const truncatedHistory = backTruncateByBudget(args.history);
    const messages: Anthropic.MessageParam[] = [];
    for (const msg of truncatedHistory) {
      const mapped = this.mapHistoryMessage(msg);
      if (mapped) messages.push(mapped);
    }
    messages.push(this.buildCurrentUserMessage(args.userInput));

    return { system, messages };
  }

  private buildStaticSystem(op: OperatorAgentRow): string {
    if (!op.systemPrompt) return STATIC_PERSONA;
    return `${STATIC_PERSONA}\n\n---\n\n${op.systemPrompt}`;
  }

  private buildDynamicHeader(input: {
    workflowId: string;
    workflow: AgentWorkflow | null;
    recentRuns: PersistedRun[];
    activeGoal: ActiveGoalRow | null;
    channelSummary: { summaryText: string; coversUntilSeq: number } | null;
  }): string {
    const sections: string[] = [];

    // M8 D14: `<channel_summary>` leads the dynamic header so the model
    // sees the running-context recap before anything else in this turn's
    // payload. The conversation history fetched by OperatorService is
    // truncated to messages newer than the summary's `coversUntilSeq`,
    // so this block is the sole carrier of pre-summary context.
    if (input.channelSummary) {
      sections.push(this.renderChannelSummarySection(input.channelSummary.summaryText));
    }

    // M8 D20: `<active_goal>` block lands before the workflow YAML so the
    // operator always reads its current standing objective first. Documented
    // order is `summary → active_goal → workflow → recent_runs → node_states`.
    if (input.activeGoal) {
      sections.push(this.renderActiveGoalSection(input.activeGoal));
    }

    sections.push(this.renderWorkflowSection(input.workflowId, input.workflow));
    sections.push(this.renderRecentRunsSection(input.recentRuns));
    sections.push(this.renderNodeStatesSection(input.workflow, input.recentRuns));

    return sections.join('\n\n');
  }

  private renderChannelSummarySection(summaryText: string): string {
    return `<channel_summary>\n${summaryText}\n</channel_summary>`;
  }

  private renderWorkflowSection(workflowId: string, wf: AgentWorkflow | null): string {
    if (!wf) {
      return `<workflow id="${workflowId}" version="0">\n(workflow not found)\n</workflow>`;
    }
    const yaml = compactYamlProjection({
      workflowId: wf.id,
      version: wf.version,
      definition: wf.definition,
    });
    return `<workflow id="${wf.id}" version="${wf.version}">\n${yaml}\n</workflow>`;
  }

  private renderRecentRunsSection(runs: PersistedRun[]): string {
    if (runs.length === 0) {
      return '<recent_runs>\n(no recent runs)\n</recent_runs>';
    }
    const header = '| id | status | trigger | started | duration | error |';
    const sep = '|---|---|---|---|---|---|';
    const rows = runs.map((r) => {
      const trigger =
        (r.triggerInput as { kind?: string } | null | undefined)?.kind ?? 'unknown';
      const started = new Date(r.startedAt).toISOString();
      const duration =
        r.endedAt !== undefined ? `${(r.endedAt - r.startedAt).toString()}ms` : '-';
      const err = r.error?.nodeId ?? '-';
      return `| ${r.id} | ${r.status} | ${trigger} | ${started} | ${duration} | ${err} |`;
    });
    return ['<recent_runs>', header, sep, ...rows, '</recent_runs>'].join('\n');
  }

  private renderNodeStatesSection(
    wf: AgentWorkflow | null,
    runs: PersistedRun[],
  ): string {
    if (!wf || wf.definition.nodes.length === 0) {
      return '<node_states>\n(no nodes)\n</node_states>';
    }
    const latestRun = runs[0] ?? null;
    const eventsByNode = new Map<string, string>();
    if (latestRun) {
      // Per-node "latest event type" — we read the run's full event stream
      // (bounded by the executor; sized in the hundreds at most) and keep
      // the highest-seq entry per nodeId.
      const events = this.deps.runEventsStore.list({
        runId: latestRun.id,
        limit: 1000,
        offset: 0,
      });
      for (const ev of events) {
        if (ev.nodeId) {
          // Events are ordered ASC by seq; later iterations overwrite to
          // produce the latest event type for each node.
          eventsByNode.set(ev.nodeId, ev.type);
        }
      }
    }
    const rows = wf.definition.nodes.map((n) => {
      const state = eventsByNode.get(n.id) ?? (latestRun ? 'no_event' : 'no_runs');
      return `${n.id} — ${state}`;
    });
    return ['<node_states>', ...rows, '</node_states>'].join('\n');
  }

  private renderActiveGoalSection(goal: ActiveGoalRow): string {
    // M8 D20 format: `<active_goal status="...">\n<goal body>\n</active_goal>`.
    // Status is exposed as an attribute so the model can route on it
    // (e.g. ignore a `done` goal) without parsing the body.
    return `<active_goal status="${goal.status}">\n${goal.goal}\n</active_goal>`;
  }

  private mapHistoryMessage(msg: ChatMessage): Anthropic.MessageParam | null {
    // Operator tool-activity lines are presentational only — the in-turn
    // tool_use / tool_result blocks already carried this to the model. Skip
    // them so empty-content lines never reach the API (an empty text block is
    // rejected) and transient working detail never pollutes cross-turn context.
    if (msg.metadata && 'operatorTool' in msg.metadata) {
      return null;
    }
    if (msg.role === 'user') {
      return { role: 'user', content: [{ type: 'text', text: msg.content }] };
    }
    if (msg.role === 'assistant') {
      return { role: 'assistant', content: [{ type: 'text', text: msg.content }] };
    }
    // role === 'system'
    const md = msg.metadata ?? {};
    if ('workflowEvent' in md || 'operatorPhase' in md || 'operatorThinking' in md) {
      return null;
    }
    // Bare system message — pass through as user-side annotation so the
    // model has the context but never authors it.
    return {
      role: 'user',
      content: [{ type: 'text', text: `[system] ${msg.content}` }],
    };
  }

  private buildCurrentUserMessage(input: MultimodalUserInput): Anthropic.MessageParam {
    const content: Anthropic.ContentBlockParam[] = [
      { type: 'text', text: input.text },
    ];
    for (const img of input.images ?? []) {
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mediaType,
          data: img.base64,
        },
      });
    }
    return { role: 'user', content };
  }
}

/**
 * Drop oldest history entries until the estimated token total is within
 * {@link OPERATOR_CHAT_HISTORY_BUDGET_TOKENS}. Returns a *new* array; the
 * input is never mutated. The current user message is appended later by the
 * caller and is not subject to truncation here.
 */
function backTruncateByBudget(history: ChatMessage[]): ChatMessage[] {
  let total = 0;
  for (const m of history) total += estimateTokens(m.content);
  if (total <= OPERATOR_CHAT_HISTORY_BUDGET_TOKENS) return history.slice();
  const out = history.slice();
  while (out.length > 0 && total > OPERATOR_CHAT_HISTORY_BUDGET_TOKENS) {
    const dropped = out.shift()!;
    total -= estimateTokens(dropped.content);
  }
  return out;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}
