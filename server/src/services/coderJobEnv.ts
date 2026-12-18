import type { GitIdentity } from '../edition/memberDirectory.js';

/** The agent's committer identity: the human authors, the agent commits. */
const AGENT_COMMITTER = { name: 'Claude', email: 'noreply@anthropic.com' } as const;

/**
 * Commit attribution for a coder's environment: author = the acting human,
 * committer = the agent. An unknown human yields NO overrides: git then uses
 * the checkout's own user.name/email if one is configured (env would override
 * it), and refuses to commit if none is — a real failure, which
 * UserIdentityService logs the cause of.
 *
 * The one definition every coder surface uses — the job's terminal and the
 * chat-owned coders (Formatted view Claude, Codex chat). When only the terminal
 * set it, a job driven from the chat could not commit at all.
 */
export function gitIdentityEnv(identity: GitIdentity | null | undefined): Record<string, string> {
  if (!identity) return {};
  return {
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: AGENT_COMMITTER.name,
    GIT_COMMITTER_EMAIL: AGENT_COMMITTER.email,
  };
}

/**
 * The environment a chat-owned coder of `jobId` runs with: what the job's
 * terminal gets (the job-ready env, so the `runhq` CLI resolves the job, and the
 * job owner's commit identity) plus the hooks port.
 */
export function createCoderJobEnv(deps: {
  jobReadyEnv: (jobId: string) => Record<string, string>;
  hooksPort: number | string;
  jobOwnerUserId: (jobId: string) => string | null;
  resolveGitIdentity: (userId: string) => GitIdentity | null;
}): (jobId: string) => Record<string, string> {
  return (jobId) => {
    const owner = deps.jobOwnerUserId(jobId);
    return {
      ...deps.jobReadyEnv(jobId),
      RUNHQ_HOOKS_PORT: String(deps.hooksPort),
      ...gitIdentityEnv(owner ? deps.resolveGitIdentity(owner) : null),
    };
  };
}
