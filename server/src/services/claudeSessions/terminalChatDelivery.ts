/**
 * Sending from the chat while a TERMINAL owns the conversation.
 *
 * The job's coder runs as a TUI in a PTY, and one conversation admits exactly
 * one writer — so the chat view of that conversation used to be a read-only
 * mirror with a "take over here" button, which stopped the coder mid-task.
 * That is the wrong trade for the people this surface exists for: they are not
 * at a terminal, they just answered a question the coder asked them.
 *
 * There is a way to speak into a conversation without becoming its writer, and
 * this server already relies on it for the job's live chat: type the message
 * into the TUI, the way a person sitting at that terminal would. The writer
 * never changes, nothing is stopped, and a message sent mid-turn is QUEUED by
 * the CLI and picked up when the step finishes (verified on claude 2.1.267:
 * the transcript records a `queue-operation`, then the message, after the
 * running turn's `turn_duration`). So the mid-work safety property is not a
 * warning the user has to read — it is structural.
 *
 * Three situations, one rule each:
 *
 *   - the terminal's `claude` is on THIS conversation → **inject**. Typing is
 *     never destructive, so nothing is asked and nothing is announced.
 *   - no `claude` is running there                    → **adopt**: take the
 *     conversation into a chat process (see terminalTakeover.ts). It stops
 *     nothing — there is nothing to stop — and the chat then owns it, with the
 *     model/mode controls and a real interrupt.
 *   - a `claude` runs there on a DIFFERENT conversation, or on one we cannot
 *     identify                                        → **blocked**. Typing
 *     would put the user's words into someone else's conversation, and
 *     adopting would stop a coder we have not identified. Neither is allowed
 *     on a guess.
 *
 * Interrupting follows the same shape: ESC into the TUI cancels the running
 * turn and leaves the conversation alive (verified — the transcript records
 * `[Request interrupted by user]` and the process survives).
 */

import type { ClaudeCodeSessionManager } from '../ClaudeCodeSessionManager.js';
import type { ClaudeUserContentBlock } from './sessionSettings.js';
import { injectIntoLiveCoder } from '../../workflow/executors/liveCoderDelivery.js';
import { snapshotProcTree } from '../procTree.js';
import { takeOverTerminal, terminalClaude, TakeoverError, type TakeoverDeps } from './terminalTakeover.js';

/** ESC — what the CLI's TUI reads as "cancel the running turn". */
const ESC = '\x1b';

export type TerminalDeliveryPlan =
  /** Type it into the `claude` already running in this terminal. */
  | { action: 'inject' }
  /** Nothing holds the conversation in the terminal; the chat can take it. */
  | { action: 'adopt' }
  /** Neither is safe. `reason` is the one line the chat shows. */
  | { action: 'blocked'; reason: string };

export interface TerminalDeliveryContext {
  /** The `claude` running in this terminal, with the conversation it is on — or null at a prompt. */
  running: { claudeSessionId: string } | null;
  /** A `claude` runs in this terminal that we could not identify. */
  unidentifiedClaude: boolean;
  /** The conversation the chat is showing. */
  conversation: string;
}

/**
 * What sending into a terminal-owned conversation should do. Pure: the same
 * reading of the terminal's state serves the message path and the interrupt.
 */
export function planTerminalDelivery(ctx: TerminalDeliveryContext): TerminalDeliveryPlan {
  if (ctx.running) {
    if (ctx.running.claudeSessionId === ctx.conversation) return { action: 'inject' };
    return { action: 'blocked', reason: 'This terminal has moved on to another conversation.' };
  }
  if (ctx.unidentifiedClaude) {
    return { action: 'blocked', reason: "Claude is running in this terminal, but we couldn't tell which conversation it is having." };
  }
  return { action: 'adopt' };
}

export class TerminalDeliveryError extends Error {
  constructor(readonly code: 'NOT_A_MIRROR' | 'TERMINAL_NOT_FOUND' | 'BLOCKED' | 'UNSUPPORTED_CONTENT', message: string) {
    super(message);
    this.name = 'TerminalDeliveryError';
  }
}

/** What a delivery has to tell the world about, beyond the message itself. */
export interface TerminalDeliveryAnnouncer {
  /** A chat process now holds the conversation: every device should show it. */
  instanceCreated(agentId: string, instance: { instanceId: string; claudeSessionId: string; cwd: string; resumed: boolean; terminalId: string }): void;
  /** A mirror was retired by an adoption. */
  instanceClosed(agentId: string, instanceId: string): void;
  /** The terminal's activity just changed under us; re-probe rather than wait a tick. */
  probeNow?(): void;
}

export interface TerminalDeliveryDeps extends TakeoverDeps {
  announce?: TerminalDeliveryAnnouncer;
}

export type TerminalDeliveryResult =
  /** The message went into the terminal's `claude`; the mirror stays the view of it. */
  | { delivered: 'terminal' }
  /** The chat took the conversation over and the message went to the new process. */
  | { delivered: 'chat'; instanceId: string };

/** The conversation a mirror is watching, and the terminal that owns it. */
function mirrorTarget(
  claudeCodeManager: ClaudeCodeSessionManager,
  agentId: string,
  instanceId: string,
): { terminalId: string; claudeSessionId: string } {
  const session = claudeCodeManager.getSession(instanceId);
  if (!session || session.agentId !== agentId || session.kind !== 'mirror') {
    throw new TerminalDeliveryError('NOT_A_MIRROR', 'This conversation is not being watched from a terminal');
  }
  if (!session.terminalId) {
    throw new TerminalDeliveryError('TERMINAL_NOT_FOUND', 'The terminal this conversation belongs to is gone');
  }
  return { terminalId: session.terminalId, claudeSessionId: session.claudeSessionId };
}

/** How the terminal stands right now, as the planner needs it. */
function readTerminal(deps: TerminalDeliveryDeps, agentId: string, terminalId: string, conversation: string): TerminalDeliveryContext {
  const terminal = deps.terminals.get(terminalId);
  if (!terminal || terminal.agentId !== agentId) {
    throw new TerminalDeliveryError('TERMINAL_NOT_FOUND', 'The terminal this conversation belongs to is gone');
  }
  const running = terminalClaude(deps, terminal);
  let unidentifiedClaude = false;
  if (!running && typeof terminal.ptyPid === 'number') {
    const snapshot = (deps.snapshot ?? snapshotProcTree)();
    unidentifiedClaude = snapshot.descendantsOf(terminal.ptyPid).some((p) => p.comm === 'claude');
  }
  return { running, unidentifiedClaude, conversation };
}

/** The plain text of a user turn — what can be typed into a TUI. */
function textOf(content: string | ClaudeUserContentBlock[]): string {
  if (typeof content === 'string') return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text);
    else {
      // A picture cannot be typed into a PTY. The chat uploads images into the
      // workspace and names them by path when a terminal owns the conversation,
      // so this is unreachable from our own composer — and silently dropping
      // one would be worse than saying so.
      throw new TerminalDeliveryError('UNSUPPORTED_CONTENT', 'Only text can be sent while the coder is running in the terminal');
    }
  }
  return parts.join('\n');
}

/**
 * Send a chat message into a conversation a terminal owns. Returns where it
 * went — the caller repaints from that rather than from what it hoped for.
 */
export async function sendToTerminalConversation(
  deps: TerminalDeliveryDeps,
  args: { agentId: string; instanceId: string; content: string | ClaudeUserContentBlock[]; messageId?: string },
): Promise<TerminalDeliveryResult> {
  const { terminalId, claudeSessionId } = mirrorTarget(deps.claudeCodeManager, args.agentId, args.instanceId);
  const plan = planTerminalDelivery(readTerminal(deps, args.agentId, terminalId, claudeSessionId));

  if (plan.action === 'blocked') throw new TerminalDeliveryError('BLOCKED', plan.reason);

  if (plan.action === 'inject') {
    const text = textOf(args.content);
    injectIntoLiveCoder((data) => { deps.terminals.write(terminalId, data); }, 'claude', text);
    deps.announce?.probeNow?.();
    return { delivered: 'terminal' };
  }

  // Adopt: nothing is running in the terminal, so nothing is stopped. The
  // mirror is retired inside the take-over; say so, so every device drops it.
  const result = await takeOverTerminal(deps, { agentId: args.agentId, terminalId, claudeSessionId });
  for (const retired of result.retiredMirrors) deps.announce?.instanceClosed(args.agentId, retired);
  deps.announce?.instanceCreated(args.agentId, {
    instanceId: result.instanceId,
    claudeSessionId: result.claudeSessionId,
    cwd: result.cwd,
    resumed: result.resumed,
    terminalId,
  });
  deps.announce?.probeNow?.();
  deps.claudeCodeManager.write(result.instanceId, args.content, { messageId: args.messageId });
  return { delivered: 'chat', instanceId: result.instanceId };
}

/**
 * Stop the turn a terminal-owned conversation is running: ESC into the TUI.
 * Returns false when there is nothing running there to stop.
 */
export function interruptTerminalConversation(
  deps: TerminalDeliveryDeps,
  args: { agentId: string; instanceId: string },
): boolean {
  const { terminalId, claudeSessionId } = mirrorTarget(deps.claudeCodeManager, args.agentId, args.instanceId);
  let plan: TerminalDeliveryPlan;
  try {
    plan = planTerminalDelivery(readTerminal(deps, args.agentId, terminalId, claudeSessionId));
  } catch (err) {
    if (err instanceof TerminalDeliveryError) return false;
    throw err;
  }
  if (plan.action !== 'inject') return false;
  deps.terminals.write(terminalId, ESC);
  deps.announce?.probeNow?.();
  return true;
}

export { TakeoverError };
