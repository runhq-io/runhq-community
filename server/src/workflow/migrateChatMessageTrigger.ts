/**
 * One-time data-migration helper: add a `chat-message` trigger wired to a
 * `live-coder` node for coder graphs (a terminal running claude/codex) that
 * lack it, so live-chat messages — and the audit "Fix issues" action — drive
 * the running session.
 *
 * The base `claude-code` / `codex` templates pre-dated the live-coder feature
 * and shipped with only `job-started → terminal`; agents created from them have
 * that snapshot stored in agent_workflows (and their jobs in job_workflows).
 * This adds the missing live-chat path, mirroring the structure the templates
 * now produce for new agents.
 *
 * Pure function (JSON string in → JSON string out) so it is unit-testable
 * without a database; db/index.ts applies it under a PRAGMA user_version step
 * exactly once over every stored graph.
 */

import { CLAUDE_LIVE_CODER_COMMAND, CODEX_LIVE_CODER_COMMAND } from './templates.js';

interface LooseNode { id?: string; type?: string; position?: { x: number; y: number }; data?: any }
interface LooseEdge { id?: string; source?: string; target?: string }

/** Best-effort coder kind: an explicit `liveCoder` tag wins, else sniff the command. */
function coderKind(terminal: LooseNode): 'claude' | 'codex' {
  const tagged = terminal.data?.liveCoder?.kind;
  if (tagged === 'claude' || tagged === 'codex') return tagged;
  const cmd = typeof terminal.data?.command === 'string' ? terminal.data.command : '';
  return /\bcodex\b/.test(cmd) ? 'codex' : 'claude';
}

/**
 * Add a `chat-message` trigger + `live-coder` node to a coder graph that lacks
 * a chat-message trigger. Returns the new JSON, or null when no change is
 * needed (not a coder graph, or a chat-message trigger is already present).
 */
export function addChatMessageTriggerToDefinition(definitionJson: string): string | null {
  let def: { nodes?: LooseNode[]; edges?: LooseEdge[] };
  try { def = JSON.parse(definitionJson); } catch { return null; }
  const nodes = Array.isArray(def.nodes) ? def.nodes : null;
  const edges = Array.isArray(def.edges) ? def.edges : null;
  if (!nodes || !edges) return null;

  const terminal = nodes.find((n) => n?.type === 'terminal');
  if (!terminal?.id) return null; // no terminal → not a coder graph

  // Only coder terminals (claude/codex) get a live-coder path — never a plain shell terminal.
  const cmd = typeof terminal.data?.command === 'string' ? terminal.data.command : '';
  const isCoderTerminal = !!terminal.data?.liveCoder || /\b(claude|codex)\b/.test(cmd);
  if (!isCoderTerminal) return null;

  if (nodes.some((n) => n?.type === 'trigger' && n.data?.kind === 'chat-message')) return null; // already present

  const kind = coderKind(terminal);
  const terminalId = typeof terminal.data?.terminalId === 'string' ? terminal.data.terminalId : 'terminal_1';
  // Tag the terminal so the executor resumes the right CLI (claude vs codex).
  terminal.data = { ...(terminal.data ?? {}), liveCoder: { kind } };

  const chatTriggerId = `trigger_cm_${terminal.id}`;
  const liveCoderId = `live_coder_${terminal.id}`;
  nodes.push({ id: chatTriggerId, type: 'trigger', position: { x: 80, y: 300 }, data: { kind: 'chat-message' } });
  nodes.push({
    id: liveCoderId,
    type: 'live-coder',
    position: { x: 360, y: 300 },
    data: { kind, terminalId, command: kind === 'codex' ? CODEX_LIVE_CODER_COMMAND : CLAUDE_LIVE_CODER_COMMAND, label: 'Live coder' },
  });
  edges.push({ id: `edge_cm_${terminal.id}`, source: chatTriggerId, target: liveCoderId });
  return JSON.stringify(def);
}
