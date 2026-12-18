/**
 * Move a job from one coder to the other — Claude Code ⇄ Codex — by rewriting
 * the job's own workflow graph.
 *
 * A job's engine is not a column on the job. It is what its forked workflow
 * declares: the Terminal node that launches the coder (`liveCoder.kind` + the
 * kickoff `command`) and the Live Coder node that steers it (`kind` + the
 * resume `command`). `coderTerminal.ts`, `jobCoderDisposition.ts` and both
 * executors all read the engine from there and nowhere else, so switching the
 * engine IS switching those nodes — and once they are switched, every
 * downstream reader (the pane's Terminal/Chat switch, the Run/Resume label,
 * the kickoff, live-message delivery, session pinning) follows without knowing
 * a switch happened.
 *
 * The rewrite is surgical: the two coder nodes get the target template's
 * commands and kind; their ids, positions, terminal label, cwd, secrets and
 * labels stay, and so does every other node and edge. Nothing else about the
 * graph is the coder's business.
 *
 * Which of the target engine's two templates to take the commands from — the
 * autonomous one (widget tickets: implement → commit → push → PR, never ask)
 * or the worktree-aware one — is read from the graph itself: the finish-up
 * policy is visible text inside the kickoff command (see templates.ts), and
 * the autonomous variant carries {@link AUTONOMOUS_FINISH_SENTINEL}. The
 * graph is the truth about the job's policy; the agent it was forked from
 * may have been edited since, and an agent-less job has no agent to ask.
 */
import type { WorkflowDefinition, WorkflowNode } from '@runhq/server-protocol';
import { coderTerminalOf, type CoderKind } from './coderTerminal.js';
import { AUTONOMOUS_FINISH_SENTINEL, getTemplate, type AgentTemplateId } from './templates.js';

export type { CoderKind };

type TermNode = Extract<WorkflowNode, { type: 'terminal' }>;
type LiveCoderNode = Extract<WorkflowNode, { type: 'live-coder' }>;

export interface CoderSwitch {
  /** The coder the graph ran before the rewrite. */
  from: CoderKind;
  /** The graph on the requested coder — `definition` unchanged when `from` already was it. */
  definition: WorkflowDefinition;
}

const isCoderTerminal = (n: WorkflowNode): n is TermNode & { data: { liveCoder: { kind: CoderKind } } } =>
  n.type === 'terminal' && !!n.data.liveCoder?.kind;
const isLiveCoder = (n: WorkflowNode): n is LiveCoderNode => n.type === 'live-coder';

/** The target engine's template whose finish-up policy matches this kickoff command. */
function templateFor(kind: CoderKind, kickoffCommand: string): AgentTemplateId {
  const autonomous = kickoffCommand.includes(AUTONOMOUS_FINISH_SENTINEL);
  if (kind === 'codex') return autonomous ? 'codex-widget' : 'codex';
  return autonomous ? 'claude-code-widget' : 'claude-code';
}

/** The target template's coder nodes — the source of the commands and kind. */
function templateCoderNodes(id: AgentTemplateId): { terminal: TermNode; liveCoder: LiveCoderNode } {
  const graph = getTemplate(id).graph;
  const terminal = graph.nodes.find(isCoderTerminal);
  const liveCoder = graph.nodes.find(isLiveCoder);
  // Every coder template declares both; a template without them is a
  // programming error here, not a runtime condition.
  if (!terminal || !liveCoder) throw new Error(`template '${id}' declares no coder nodes`);
  return { terminal, liveCoder };
}

/**
 * The graph with its coder nodes moved to `kind`, or null when the graph
 * launches no coder at all (a General agent, a plain pipeline).
 */
export function switchCoderInDefinition(definition: WorkflowDefinition, kind: CoderKind): CoderSwitch | null {
  const current = coderTerminalOf(definition.nodes);
  if (!current) return null;
  if (current.kind === kind) return { from: current.kind, definition };

  // The Terminal node's kickoff decides the policy; the Live Coder node has no
  // policy of its own (its command only carries the message), so it follows
  // the graph's kickoff. A graph with a Live Coder node but no coder Terminal
  // node (a legacy chat-only graph) reads as worktree-aware.
  const kickoff = definition.nodes.find(isCoderTerminal)?.data.command ?? '';
  const source = templateCoderNodes(templateFor(kind, kickoff));

  const nodes = definition.nodes.map((node): WorkflowNode => {
    if (isCoderTerminal(node)) {
      const { liveCoder: _prev, ...rest } = node.data;
      return { ...node, data: { ...rest, command: source.terminal.data.command, liveCoder: { ...source.terminal.data.liveCoder! } } };
    }
    if (isLiveCoder(node)) {
      return { ...node, data: { ...node.data, kind, command: source.liveCoder.data.command } };
    }
    return node;
  });
  return { from: current.kind, definition: { ...definition, nodes } };
}
