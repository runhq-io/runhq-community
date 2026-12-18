/**
 * RunHQ Community — the open-source composition of the shared workspace
 * server (../serverEdition.ts). Used only by main.community.ts.
 *
 * Everything is local, on the user's own machine: no RunHQ cloud API exists
 * for it, so the cloud's mirrors, paid modules, registration and heartbeats
 * have no Community counterpart at all (they are not stubbed: they are not
 * in this build). The Community implementations of the edition contracts:
 *
 *   tickets + notifications  LocalTaskStore + LocalNotificationSink (SQLite in the server DB),
 *                            their PRs opened through the owner's GitHub access (GitHubTaskPullRequests)
 *   attachments              LocalAttachmentStore: the bytes stay under <dataDir>
 *   GitHub                   LocalGitHubCredentials: a saved token, else the `gh` CLI's login
 *   schedules                LocalScheduler: in-process cron with catch-up on boot
 *   agent safety             COMMUNITY_AGENT_SAFETY_POLICY: default-deny
 *   sign-in + members        local accounts (accounts/): owner token, argon2id passwords, cookie
 *                            sessions with CSRF tokens, the browser request guard, the web app,
 *                            preview sign-in tickets
 */
import path from 'node:path';
import type { Database } from 'better-sqlite3';
import type { Hono } from 'hono';
import type { AuthService, AuthServiceOptions } from '../../auth/index.js';
import type { AgentSafetyPolicy } from '../agentSafety.js';
import type { Edition, EditionCapability, GitHubCredentials } from '../contracts.js';
import type { MemberDirectory } from '../memberDirectory.js';
import type {
  EditionAuthContext,
  EditionBootContext,
  EditionRuntime,
  EditionScheduler,
  EditionTasks,
  ServerCore,
  ServerEdition,
} from '../serverEdition.js';
import { linkRepoRef } from '../../services/github/repoRef.js';
import { COMMUNITY_AGENT_SAFETY_POLICY } from './agentSafetyPolicy.js';
import { LocalTaskStore } from './tasks/LocalTaskStore.js';
import { LocalNotificationSink } from './tasks/LocalNotificationSink.js';
import { LocalAttachmentStore } from './tasks/LocalAttachmentStore.js';
import { registerLocalNotificationRoutes } from './tasks/notificationRoutes.js';
import { GitHubTaskPullRequests, type TaskPullRequestLinked } from './tasks/githubTaskPullRequests.js';
import type { LocalServerIdentity, MemberDirectory as TaskMemberDirectory } from './tasks/deps.js';
import { LocalGitHubCredentials } from './github/LocalGitHubCredentials.js';
import { FileGitHubTokenStore } from './github/credentialSources.js';
import { registerGitHubCredentialRoutes } from './github/githubCredentialRoutes.js';
import { LocalScheduler, fireThrough } from './scheduler/LocalScheduler.js';
import { LocalAccountsModule, SESSION_SWEEP_INTERVAL_MS, localModeRequestGuard } from './accounts/index.js';
import { LocalAccessPolicy } from '../../auth/localAccessPolicy.js';
import { COMMUNITY_DOORS } from './privacy.js';
import { REFUSE_TAKEN_PORT } from './takenPort.js';
import { previewNotice } from './previewDomain.js';
import { OpenIngressGate } from '../../auth/gatedServer.js';
import { ClientIpResolver } from '../../auth/clientIp.js';

/** What Community serves: fixed at build time. */
export const COMMUNITY_CAPABILITIES: readonly EditionCapability[] = [
  'tickets',
  'workflows',
  'deployEnvironments',
  'prAudit',
  'autoMerge',
  'localAccounts',
  'byoModel',
];

/**
 * What the Community composition root (main.community.ts) supplies: the local
 * accounts, as the request's identity and as the workspace's member directory.
 *
 * The optional parts replace a Community implementation with another (a test
 * server that holds no tickets, runs no scheduler and confines nothing); left
 * out, the Community one is built.
 */
/**
 * What a composition may swap. Absent: Community's own — local accounts
 * (edition/community/accounts/) for who is signing in and who the members are.
 * Tests swap them; main.community.ts never does.
 */
export interface CommunityEditionParts {
  createAuthService?(ctx: EditionAuthContext): AuthService;
  /** Called once. */
  createMemberDirectory?(ctx: EditionBootContext): MemberDirectory;
  createTaskStore?(ctx: EditionBootContext): EditionTasks;
  createGitHubCredentials?(ctx: EditionBootContext): GitHubCredentials | null;
  createScheduler?(ctx: EditionBootContext): EditionScheduler | null;
  agentSafetyPolicy?: AgentSafetyPolicy;
}

/** The server DB's own connection (drizzle keeps it as `$client`). */
const sqliteOf = (ctx: EditionBootContext): Database => (ctx.db as unknown as { $client: Database }).$client;

/** The local accounts as the ticket store reads them. A directory that has not loaded yet knows no member. */
function taskMembers(directory: MemberDirectory): TaskMemberDirectory {
  return {
    isMember: (userId) => directory.members()?.has(userId) ?? false,
    memberIds: () => [...(directory.members() ?? [])],
  };
}

/** The in-process scheduler as the server drives it: fires go through the server's one fire handler. */
function localScheduler(scheduler: LocalScheduler): EditionScheduler {
  return {
    scheduleSync: (owner, workflowVersion, schedules) => scheduler.scheduleSync(owner, workflowVersion, schedules),
    flush: () => scheduler.flush(),
    start: (fire) => scheduler.start(fireThrough(fire)),
    stop: () => scheduler.stop(),
  };
}

export function createCommunityEdition(parts: CommunityEditionParts): ServerEdition {
  const edition: Edition = { id: 'community', capabilities: new Set(COMMUNITY_CAPABILITIES) };

  // The local accounts, built by whichever of their parts the server asks for first.
  let accounts: LocalAccountsModule | null = null;
  const localAccounts = (ctx: EditionBootContext, authOptions: AuthServiceOptions = {}): LocalAccountsModule =>
    (accounts ??= new LocalAccountsModule({ config: ctx.config, sqlite: sqliteOf(ctx), authOptions }));

  // One member directory for the server's life: the server's, and the one the ticket store reads.
  let directory: MemberDirectory | null = null;
  const memberDirectory = (ctx: EditionBootContext): MemberDirectory =>
    (directory ??= parts.createMemberDirectory ? parts.createMemberDirectory(ctx) : localAccounts(ctx).directory);

  // What attach() hangs off the shared services, once they exist.
  let tickets: { store: LocalTaskStore; sink: LocalNotificationSink } | null = null;
  let github: { credentials: LocalGitHubCredentials; tokens: FileGitHubTokenStore } | null = null;
  // A notification names its project; the projects are the shared server's, attached below.
  let projectNameOf: (projectId: string) => string | null = () => null;

  const createTaskStore = (ctx: EditionBootContext): EditionTasks => {
    const sqlite = sqliteOf(ctx);
    const server: LocalServerIdentity = {
      serverId: ctx.config.serverId,
      serverName: () => ctx.config.serverName ?? '',
    };
    const members = taskMembers(memberDirectory(ctx));
    const sink = new LocalNotificationSink({ sqlite, server, members, projectName: (projectId) => projectNameOf(projectId) });
    const store = new LocalTaskStore({ sqlite, server, members, notifications: sink });
    tickets = { store, sink };
    return { store, notifications: sink };
  };

  const createGitHubCredentials = (ctx: EditionBootContext): GitHubCredentials => {
    const tokens = new FileGitHubTokenStore(ctx.config.dataDir);
    const credentials = new LocalGitHubCredentials({ store: tokens });
    github = { credentials, tokens };
    return credentials;
  };

  const attach = (core: ServerCore): EditionRuntime => {
    projectNameOf = (projectId) => core.projectService.get(projectId)?.name ?? null;

    // A ticket's pull request is opened through the owner's own GitHub access.
    if (tickets && github) {
      tickets.store.setTaskPullRequests(new GitHubTaskPullRequests({
        github: github.credentials,
        repoOf: (projectId) => {
          const project = core.projectService.get(projectId);
          const link = project?.github;
          return link ? { repo: linkRepoRef(link), baseBranch: project.baseBranchOverride ?? null } : null;
        },
        branchOfJob: (jobId) => core.jobService.get(jobId)?.gitBranch ?? null,
        onPullRequestLinked: (linked) => announcePullRequest(core, linked),
      }));
    }

    const sink = tickets?.sink ?? null;
    const credentials = github?.credentials ?? null;
    const tokens = github?.tokens ?? null;
    const signIn = accounts;
    if (signIn) core.every(() => signIn.sweep(), SESSION_SWEEP_INTERVAL_MS);
    return {
      http: {
        // The privacy class of every route below (./privacy.ts).
        ...COMMUNITY_DOORS,
        // Sign-in, setup, sessions and accounts (`/auth/*`), and the web app the server serves itself.
        ...(signIn
          ? {
              mountRoot: (root: Hono<any>) => signIn.mountRoutes(root, core.roleService),
              mountLast: (root: Hono<any>) => signIn.mountWebClient(root),
            }
          : {}),
        mountApi: (api) => {
          // The notification inbox the cloud serves from RunHQ's API, here from the server's own DB.
          if (sink) registerLocalNotificationRoutes(api, { sink });
          // Settings › GitHub: the token this server talks to GitHub with.
          if (credentials) registerGitHubCredentialRoutes(api, { config: core.config, roleService: core.roleService, credentials });
        },
      },
      // The saved GitHub token reaches every job through the git credential helper: it never leaves in their words.
      ...(tokens
        ? {
            sensitiveValues: () => {
              const token = tokens.read()?.token;
              return token ? [token] : [];
            },
          }
        : {}),
      // The app's session is a cookie no page can read: previews are signed in to with single-use tickets.
      ...(signIn ? { previewSignIn: signIn.previewSignIn } : {}),
      // With no cloud to wait for, the base branches catch up as soon as the server listens.
      onListening: async (listening) => {
        const address = listening.httpServer.address();
        if (signIn && address && typeof address === 'object') signIn.announce(address.port);
        const previews = previewNotice(core.config);
        if (previews) console.log(previews);
        listening.catchUpLinkedBases();
      },
      close: async () => undefined,
    };
  };

  return {
    edition,
    // A Community server is nobody's machine but its user's: RunHQ knows no id for it.
    host: { machineId: null, enrolledComputer: false },
    agentSafetyPolicy: parts.agentSafetyPolicy ?? COMMUNITY_AGENT_SAFETY_POLICY,
    // Whatever holds the port on someone's own computer is theirs: refuse to start, never stop it.
    takenPort: REFUSE_TAKEN_PORT,
    createTaskStore: (ctx) => (parts.createTaskStore ? parts.createTaskStore(ctx) : createTaskStore(ctx)),
    createAttachmentStore: ({ config }) => new LocalAttachmentStore(config.dataDir),
    createGitHubCredentials: (ctx) => (parts.createGitHubCredentials ? parts.createGitHubCredentials(ctx) : createGitHubCredentials(ctx)),
    createScheduler: (ctx) => (parts.createScheduler ? parts.createScheduler(ctx) : localScheduler(new LocalScheduler({ db: ctx.db }))),
    // No address is restricted: who reaches the server is settled by where it listens and its request guard. The
    // sign-outs it decides itself (ended sessions, departed members) are enforced on every request and socket.
    createNetworkAccess: ({ config }) => {
      const policy = new LocalAccessPolicy({ filePath: path.join(config.dataDir, 'access-policy.json') });
      policy.load();
      return { policy, ingressGate: () => new OpenIngressGate(new ClientIpResolver({ onFly: false, edgePublicKey: () => null })) };
    },
    createAuthService: (ctx) => (parts.createAuthService ? parts.createAuthService(ctx) : localAccounts(ctx, ctx.options).auth),
    createMemberDirectory: (ctx) => memberDirectory(ctx),
    // What browsers may ask of a server whose session is a cookie.
    requestGuard: (config) =>
      config.authMode === 'local' && config.local
        ? localModeRequestGuard({ local: config.local, previewDomain: config.previewDomain })
        : undefined,
    attach,
  };
}

/**
 * A pull request the server opened or linked for a ticket: what the cloud's API
 * tells a workspace over `/api/internal/pr-linked` (http/routes/internal-pr-linked.ts),
 * said here directly — the job's stale "couldn't open a PR" warning retires,
 * and every viewer's PR chip appears at once (`pr:linked` → WS).
 */
function announcePullRequest(core: ServerCore, linked: TaskPullRequestLinked): void {
  const job = linked.jobId ? core.jobService.get(linked.jobId) : null;
  const cleared = job ? core.jobService.clearError(job.id) : null;
  if (cleared) core.eventBus.emit('job:change', cleared, 'updated');
  core.eventBus.emit('pr:linked', {
    projectId: job?.projectId ?? linked.projectId ?? '',
    jobId: job?.id ?? null,
    todoId: job?.todoId ?? null,
    branch: linked.branch,
    number: linked.number,
    url: linked.url,
    state: linked.state,
    isDraft: linked.isDraft,
  });
}
