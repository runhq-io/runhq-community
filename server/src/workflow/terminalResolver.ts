import type { TerminalSessionManager } from '../services/TerminalSessionManager.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';

/**
 * Resolves a terminal session by id (label) for a workflow job, creating
 * one if no live session matches. Concurrent calls with the same
 * (jobId, terminalId) are serialized so two parallel workflow nodes
 * don't both miss-then-create.
 */
export interface TerminalSessionResolver {
  resolveOrCreate(jobId: string, terminalId: string): Promise<{
    sessionId: string;
    created: boolean;
  }>;
  write(sessionId: string, text: string): void;
  /**
   * Export `env` into the session's shell without the VALUES crossing the PTY,
   * and `unset` the named vars from that shell in the same pass.
   *
   * Anything written with `write()` is echoed straight back out on the session's
   * data stream (that is what a pty does), so it lands in the live terminal, the
   * persisted scrollback, and the agent-readable clean log. Secret values must
   * therefore never go through `write()` — they go through here, which stages
   * them in a private file and types only its path. See
   * TerminalSessionManager.injectEnv.
   *
   * Returns false if the environment could not be delivered. Callers MUST NOT
   * proceed to run a command that needs a secret from it: `${NAME}` for a var
   * the shell never received expands to the empty string, so the command would
   * run silently un-credentialed rather than fail.
   */
  injectEnv(sessionId: string, env: Record<string, string>, unset?: string[]): boolean;
}

export interface TerminalSessionResolverDeps {
  sessionManager: TerminalSessionManager;
  agentForJob: (jobId: string) => string | undefined;
  defaultCwdForJob: (jobId: string) => string | undefined;
  /**
   * When provided, the resolver emits `instance:created` the first time a
   * workflow Terminal node opens a new session so the client renders the
   * Terminal tab next to Chat / Graph. Mirrors what JobCreator and the chat
   * tool path do for user-driven terminals. Without this the PTY runs but the
   * user has no UI surface to inspect or interact with it.
   */
  eventBus?: ServerEventBus;
}

export function makeTerminalSessionResolver(
  deps: TerminalSessionResolverDeps,
): TerminalSessionResolver {
  const inflight = new Map<string, Promise<{ sessionId: string; created: boolean }>>();

  async function doResolveOrCreate(jobId: string, terminalId: string) {
    const existing = deps.sessionManager.getSessionByLabel(jobId, terminalId);
    if (existing) return { sessionId: existing.id, created: false };

    const agentId = deps.agentForJob(jobId);
    if (!agentId) throw new Error(`terminal: no agent for job ${jobId}`);

    const sessionId = deps.sessionManager.createSession(agentId, {
      label: terminalId,
      jobId,
      cwd: deps.defaultCwdForJob(jobId),
      source: 'workflow:auto-create',
    });

    if (deps.eventBus) {
      const session = deps.sessionManager.getSession(sessionId);
      deps.eventBus.emit('instance:created', agentId, {
        instanceId: sessionId,
        modalityType: 'terminal',
        label: session?.label ?? terminalId,
        state: { cwd: session?.cwd ?? deps.defaultCwdForJob(jobId) ?? '' },
      });
    }

    return { sessionId, created: true };
  }

  return {
    async resolveOrCreate(jobId, terminalId) {
      const key = `${jobId}\x00${terminalId}`;
      const inflightPromise = inflight.get(key);
      if (inflightPromise) {
        // Another concurrent call is already resolving/creating — wait for it
        // and return created:false since we didn't initiate the creation.
        const { sessionId } = await inflightPromise;
        return { sessionId, created: false };
      }
      const promise = doResolveOrCreate(jobId, terminalId).finally(() => {
        inflight.delete(key);
      });
      inflight.set(key, promise);
      return promise;
    },
    write(sessionId, text) {
      deps.sessionManager.write(sessionId, text.replace(/\r?\n/g, '\r'));
    },
    injectEnv(sessionId, env, unset) {
      return deps.sessionManager.injectEnv(sessionId, env, unset ?? []);
    },
  };
}
