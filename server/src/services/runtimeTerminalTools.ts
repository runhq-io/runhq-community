import {
  buildTerminalRunTool,
  buildTerminalReadTool,
  buildTerminalInterruptTool,
} from '../workflow/executors/terminal.js';
import { coderOwningPty } from '../workflow/coderPtyOwnership.js';
import type { AdditionalTool } from '../agent/types.js';
import type { TerminalManagerReader } from '../workflow/executors/terminal.js';
import type { TerminalSessionResolver } from '../workflow/terminalResolver.js';

/**
 * Creates (or reuses) a terminal session scoped to the job's worktree and
 * returns the three node-scoped terminal tools (`terminal_run`,
 * `terminal_read`, `terminal_interrupt`) pre-bound to that session.
 *
 * Uses the session resolver's `resolveOrCreate` with the deterministic label
 * `"runtime-operator"` so every call for the same job returns the SAME PTY
 * session — no new session is spawned on repeated `runTurn` calls.
 *
 * Used by AgentConversationService.runTurn to equip the Runtime Operator
 * agent with the same terminal capabilities available to agentic workflow
 * terminal nodes — so it can resume a running Claude session in the worktree
 * rather than being forced to re-run the whole workflow graph.
 *
 * Reuses the existing builders from `workflow/executors/terminal.ts` exactly
 * as the TerminalNodeExecutor does — no new tool implementations.
 */
export async function buildRuntimeTerminalTools(opts: {
  agentId: string;
  jobId: string;
  worktreePath: string;
  terminalManager: TerminalManagerReader;
  sessionResolver: TerminalSessionResolver;
  /**
   * Is a coder (codex/claude) a live descendant of THIS PTY's shell right now?
   * Wired from the same `coderRunsUnderShell` /proc walk the workflow engine uses.
   * When present, the terminal tools refuse to write into a PTY a coder occupies —
   * the Runtime Operator's whole purpose is to drive a live coder, so this is the
   * one place that most needs the guard (a `terminal_run` here would type a raw
   * command into the coder's TUI, not a shell). When absent, tools behave as before.
   */
  isCoderAlive?: (sessionId: string, kind: 'codex' | 'claude') => boolean;
}): Promise<AdditionalTool[]> {
  const { sessionId } = await opts.sessionResolver.resolveOrCreate(
    opts.jobId,
    'runtime-operator',
  );

  const ctx = {
    sessionResolver: opts.sessionResolver,
    terminalManager: opts.terminalManager,
    sessionId,
    terminalId: 'runtime-operator',
    cwd: opts.worktreePath,
    cursor: { pos: 0 },
    // The Runtime Operator is the front door for staff-driven (live-coder)
    // turns. Apply the deny-list to ALL runtime-operator terminal_run calls
    // so destructive commands are blocked regardless of the message source.
    liveCoder: true,
    // Re-checked on every write: if a coder occupies this PTY, a raw command
    // would land in its TUI (and staged secrets with it), not in a shell.
    ptyOwnedByCoder: opts.isCoderAlive
      ? (): 'claude' | 'codex' | null =>
          coderOwningPty({ isCoderAlive: opts.isCoderAlive! }, sessionId, false)
      : undefined,
  };

  return [
    buildTerminalRunTool(ctx),
    buildTerminalReadTool(ctx),
    buildTerminalInterruptTool(ctx),
  ];
}
