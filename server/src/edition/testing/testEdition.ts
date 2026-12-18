/**
 * Test support: the shared server composed for a test that boots it
 * (`startServer(config, createTestEdition())`).
 *
 * It is the Community composition with test parts: the shared auth modes the
 * config names (none / token / cloud), a ticket store that holds nothing
 * and refuses every call, as a server with no ticket store configured does,
 * a member directory that never loads (as one with nowhere to load from), no
 * GitHub access, no scheduler, and agents confined only where a project opts
 * in (TEST_AGENT_SAFETY_POLICY). A test that needs any of these passes its own part.
 */
import { createAuthService } from '../../auth/index.js';
import { createCommunityEdition, type CommunityEditionParts } from '../community/index.js';
import type { NotificationSink, TaskStore } from '../contracts.js';
import type { AgentSafetyPolicy } from '../agentSafety.js';
import type { ServerEdition } from '../serverEdition.js';
import type { MemberDirectory } from '../memberDirectory.js';

const NO_STORE = 'This test server has no ticket store';

/**
 * The agent-safety policy test servers run under: the per-project-opt-in
 * sandbox, coders skipping their own prompts, an open network, nothing waiting
 * for approval, secrets in `.env` — what every test that boots the server was
 * written against (the same values as the cloud's policy, which shared tests
 * may not import). A test about confinement passes its own policy.
 */
export const TEST_AGENT_SAFETY_POLICY: AgentSafetyPolicy = Object.freeze({
  sandbox: Object.freeze({
    confine: 'opt-in',
    backends: Object.freeze(['bubblewrap'] as const),
    hostDenyPaths: 'none',
    projectCheckout: 'readwrite',
  }),
  coderPermissions: Object.freeze({ bypass: 'always' }),
  egress: Object.freeze({ mode: 'open', defaultHosts: Object.freeze([]), unknownHost: 'deny' }),
  approvals: Object.freeze({
    gitPushProtected: false,
    deploy: false,
    sandboxEscape: false,
    newEgressHost: false,
  }),
  secrets: Object.freeze({ atRest: 'plaintext-env' }),
}) as AgentSafetyPolicy;

/** A ticket store that refuses every call (rejects). */
export function unconfiguredTaskStore(): TaskStore {
  const refuse = (): Promise<never> => Promise.reject(new Error(NO_STORE));
  return {
    createTask: refuse,
    updateTask: refuse,
    getTask: refuse,
    listTasks: refuse,
    getTaskFeeds: refuse,
    searchSimilarTickets: refuse,
    addComment: refuse,
    listComments: refuse,
    deleteComment: refuse,
    addActivity: refuse,
    listActivity: refuse,
    addUpvote: refuse,
    removeUpvote: refuse,
    demoteAttachment: refuse,
    announceReadyForReview: refuse,
    requestPullRequest: refuse,
    syncDeploy: refuse,
    syncAudit: refuse,
    listServerActivity: refuse,
    getServerMemberStats: refuse,
    getServerMemberActivity: refuse,
    setJobResolver: () => undefined,
    setAutoMergingResolver: () => undefined,
  };
}

/** A notification sink that records nothing: every emit is refused, as by a server with no ticket store. */
export function unconfiguredNotificationSink(): NotificationSink {
  const refuse = (): Promise<never> => Promise.reject(new Error(NO_STORE));
  return {
    emitPreviewNotification: refuse,
    emitChatMentionNotification: refuse,
    emitBrowserNeedsYouNotification: refuse,
    emitJobNeedsYouNotification: refuse,
    onNotificationEmitted: () => () => undefined,
  };
}

/**
 * A member directory with nowhere to load from: it knows nobody and never says who the members are (so nobody counts
 * as departed), as the cloud directory of a server with no cloud credentials.
 */
export function unloadedMemberDirectory(): MemberDirectory {
  return {
    lookup: () => null,
    memberForEmail: () => null,
    isOwner: () => false,
    members: () => null,
    onRefreshed: () => () => undefined,
    ensureFresh: () => undefined,
    refresh: async () => undefined,
  };
}

export function createTestEdition(parts: Partial<CommunityEditionParts> = {}): ServerEdition {
  return createCommunityEdition({
    createTaskStore: () => ({ store: unconfiguredTaskStore(), notifications: unconfiguredNotificationSink() }),
    createGitHubCredentials: () => null,
    createScheduler: () => null,
    agentSafetyPolicy: TEST_AGENT_SAFETY_POLICY,
    createAuthService: ({ config, options }) => createAuthService(config, options),
    createMemberDirectory: () => unloadedMemberDirectory(),
    ...parts,
  });
}
