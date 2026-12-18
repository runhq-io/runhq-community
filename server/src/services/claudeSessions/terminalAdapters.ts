/**
 * Bridges between `TerminalSessionManager` and the Claude Code conversation
 * services, so the routes do not reach into PTY sessions themselves.
 */

import type { TerminalSessionManager } from '../TerminalSessionManager.js';
import type { TerminalClaudeState, TerminalCodexState } from '../terminalStateProbe.js';
import { markCoderLaunched } from '../../workflow/coderPtyOwnership.js';
import type { TakeoverDeps } from './terminalTakeover.js';

/**
 * The slice of the terminal manager a conversation handoff reads — stated
 * structurally so a caller holding a narrower view of the manager (the WS
 * server declares its own) can pass it without importing the whole class.
 */
export interface TakeoverTerminalSource {
  getSession(sessionId: string): { id: string; agentId: string; cwd: string; pty: { pid: number }; claudeHomeDir: string; jobId?: string | null } | undefined;
  write(sessionId: string, data: string): boolean;
  expectedClaudeSessionIdFor(sessionId: string): string | null;
}

/** The terminal view a take-over needs, over the live manager. */
export function takeoverTerminals(terminalManager: TakeoverTerminalSource | undefined): TakeoverDeps['terminals'] {
  return {
    get(terminalId) {
      const session = terminalManager?.getSession(terminalId);
      if (!session) return undefined;
      return {
        id: session.id,
        agentId: session.agentId,
        cwd: session.cwd,
        ptyPid: session.pty.pid,
        claudeHomeDir: session.claudeHomeDir,
        expectedClaudeSessionId: terminalManager?.expectedClaudeSessionIdFor(session.id) ?? null,
        jobId: session.jobId ?? null,
      };
    },
    write: (terminalId, data) => terminalManager?.write(terminalId, data) ?? false,
    // A resume typed into the PTY makes it coder-owned from that instant; the
    // workflow's own writers consult this before typing anything else there.
    noteCoderLaunch: (terminalId) => markCoderLaunched(terminalId, 'claude'),
  };
}

/** Which terminals of a channel are running a `claude`, and on which conversation. */
export function terminalClaudeHolders(
  terminalManager: TerminalSessionManager | undefined,
  agentId: string,
): Array<{ terminalId: string; claude: TerminalClaudeState }> {
  if (!terminalManager) return [];
  const out: Array<{ terminalId: string; claude: TerminalClaudeState }> = [];
  for (const terminal of terminalManager.getSessionsForAgent(agentId)) {
    const claude = terminalManager.getState(terminal.id)?.claude;
    if (claude) out.push({ terminalId: terminal.id, claude });
  }
  return out;
}

/** Which terminals of a channel are running a `codex` TUI, and on which thread. */
export function terminalCodexHolders(
  terminalManager: TerminalSessionManager | undefined,
  agentId: string,
): Array<{ terminalId: string; codex: TerminalCodexState }> {
  if (!terminalManager) return [];
  const out: Array<{ terminalId: string; codex: TerminalCodexState }> = [];
  for (const terminal of terminalManager.getSessionsForAgent(agentId)) {
    const codex = terminalManager.getState(terminal.id)?.codex;
    if (codex) out.push({ terminalId: terminal.id, codex });
  }
  return out;
}
