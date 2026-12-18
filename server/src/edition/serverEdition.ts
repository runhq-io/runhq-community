/**
 * ServerEdition — what a composition root hands `startServer`.
 *
 * One shared server, two compositions:
 *
 *   server/src/index.ts           → createCloudEdition()      (server/src/ee/, private)
 *   server/src/main.community.ts  → createCommunityEdition()  (server/src/edition/community/)
 *
 * `startServer` and `createHttpServer` know only this interface and the
 * contracts it names (./contracts.ts). Everything an edition adds or swaps
 * comes in through it:
 *
 *   - factories for the contract implementations (`create*`), each called once
 *     at the point of boot where the shared server needs it;
 *   - `attach(core)`, through which an edition hangs its own subsystems off the
 *     shared services, returning the lifecycle hooks the server calls later
 *     (`EditionRuntime`): routes to mount, a post-boot step, a post-listen step,
 *     and its shutdown.
 *
 * Shared code never calls an edition's subsystem directly: it emits domain
 * events on the ServerEventBus (`project:change`, `agent-entity:change`,
 * `job:change`, …) or calls a typed hook declared here, and the edition
 * listens.
 *
 * Which edition runs is decided by the entry point at build time. The
 * Community build has no `ee/` directory at all
 * (`scripts/check-edition-isolation.ts`).
 */
import type { Hono } from 'hono';
import type { MCPServerConfig } from '@runhq/server-protocol';
import type { IncomingMessage, Server, ServerResponse } from 'http';
import type { Duplex } from 'stream';
import type { Config } from '../config.js';
import type { DrizzleDb } from '../db/index.js';
import type { LogService } from '../services/LogService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { RoleService } from '../services/RoleService.js';
import type { ProjectService } from '../services/TankService.js';
import type { AgentEntityService } from '../services/AgentEntityService.js';
import type { ServerSettingsService } from '../services/ServerSettingsService.js';
import type { ChannelService } from '../services/ChannelService.js';
import type { PreviewSessionClaims } from '../services/preview/previewSessionToken.js';
import type { JobService } from '../services/JobService.js';
import type { CanonicalTaskExecutionStateService } from '../services/CanonicalTaskExecutionStateService.js';
import type { WorkflowService } from '../workflow/service.js';
import type { AuthService, AuthServiceOptions } from '../auth/index.js';
import type { AccessPolicy } from '../auth/accessPolicy.js';
import type { IngressGate } from '../auth/gatedServer.js';
import type { ProjectSecretsService } from '../services/secrets/ProjectSecretsService.js';
import type { RouteDeps } from '../http/routes/deps.js';
import type { HttpServerDeps } from '../http/server.js';
import type { EditionDoorClasses } from '../http/privacyRegistry.js';
import type { AttachmentStore, Edition, GitHubCredentials, NotificationSink, Scheduler, TaskStore } from './contracts.js';
import type { AgentSafetyPolicy } from './agentSafety.js';
import type { MemberDirectory } from './memberDirectory.js';
import type { HostedDictation } from '../services/dictation/hostedDictation.js';
import type { DictationRelay } from '../ws/dictationSocket.js';
import type { CronFireHandler } from '../workflow/cronFire.js';
import type { ModelProvider } from '../services/modelProvider/ModelProvider.js';
import type { ClaudeConfigLocation } from '../services/claudeAccounts/claudeConfig.js';
import type { ClaudePool } from '../services/claudeAccounts/claudeGatewayKeys.js';
import type { ModuleDeps } from '../assistant/modules/index.js';
import type { AssistantModule, ServerTool } from '../assistant/modules/types.js';
import type { ProjectBriefSection } from '../assistant/brief.js';
import type { RunhqCliCommand } from '../services/runhqCli.js';
import type { LiveSessions } from '../services/liveChatBridge.js';
import type { EditionJobBrowsers, EditionJobBrowsersContext } from './jobBrowsers.js';
import type { TakenPortPolicy } from './takenPort.js';

/**
 * The ticket store and the notification sink it records into. One object in
 * the cloud (RunHQ's API answers both), two in Community (the server's DB).
 */
export interface EditionTasks {
  readonly store: TaskStore;
  readonly notifications: NotificationSink;
}

/**
 * The edition's {@link Scheduler}, and how its fires reach the server. Every
 * fire, however delivered, goes through the ONE handler the server builds
 * (`workflow/cronFire.ts`), so a fire means the same thing in every edition.
 */
export interface EditionScheduler extends Scheduler {
  /**
   * In-process schedulers (Community's `LocalScheduler`): start firing due
   * schedules through `fire`. Absent where fires arrive from outside the
   * process (cloud: RunHQ's API wakes the machine and calls the signed
   * cron-fire route its edition mounts, with `EditionHttpContext.fireSchedule`).
   */
  start?(fire: CronFireHandler): void;
  /** Stop firing and settle pending writes. Called before the DB closes. */
  stop(): Promise<void>;
}

/** What a hosted-AI edition's provider is built from: what exists once the server's own runners do. */
export interface EditionHostedAiContext extends EditionBootContext {
  /** Where model calls go (`config.apiUrl`, else the cloud API); null when there is none. */
  readonly apiEndpoint: string | null;
  /** The bearer a call no person asked for runs as. */
  getAuthToken(): string | undefined;
}

/** RunHQ's own AI for the server's model calls, and what the owner's plan says of it. */
export interface EditionHostedAi {
  /** The hosted provider; null when there is no endpoint to call. */
  readonly provider: ModelProvider | null;
  /** Whether the owner's plan includes hosted AI: null until the edition has been told. */
  hostedAi(): boolean | null;
  /** The hosted endpoint refused a call for the plan. */
  noteRefusedForPlan(): void;
  /** Called whenever `hostedAi()` changes. */
  onChange(listener: () => void): void;
  /** Reads the plan from the cloud's registration / heartbeat answers. */
  readonly planObserver: PlanAnswerObserver;
}

/** What a Claude pool is built from. */
export interface EditionClaudePoolContext extends EditionBootContext {
  /** The Claude CLI's live config dir, whose settings carry the gateway keys. */
  readonly live: ClaudeConfigLocation;
  /** Codex's live `CODEX_HOME`, whose `config.toml` carries the gateway provider (codexSessions/codexGateway.ts). */
  readonly codexHome: string;
  /** Whether the workspace's own Claude sign-in exists. */
  hasOwnSignIn(): Promise<boolean>;
}

/** What the edition's assistant additions are built from. */
export interface EditionAssistantContext {
  /** The workspace services the shared modules read (the same object). */
  readonly moduleDeps: ModuleDeps;
  /** Where the server's model calls go (`config.apiUrl`, else the cloud API); null when there is none. */
  readonly apiEndpoint: string | null;
  readonly serverId: string;
}

/** What an edition adds to the chat assistant (assistant/modules, assistant/brief.ts). */
export interface EditionAssistant {
  /** Modules listed after the shared ones (and before automations), in the order the prompt lists them. */
  readonly modules: readonly AssistantModule[];
  /** Reads that belong to no single module. */
  readonly tools: readonly ServerTool[];
  /** Sections of the standing project brief, after its local facts. */
  readonly briefSections: readonly ProjectBriefSection[];
}

/** What exists before any shared service does: what an edition's contract implementations are built from. */
export interface EditionBootContext {
  /** The server's resolved config. Live: the cloud edition's registration may replace `serverId`. */
  readonly config: Config;
  readonly db: DrizzleDb;
  readonly logService: LogService;
}

/** What the auth service is built from. */
/**
 * Who may still use a credential, and from where (auth/accessPolicy.ts), and
 * the gate every request and upgrade passes before any handler
 * (auth/gatedServer.ts). Cloud: the workspace's IP allowlist pushed by RunHQ's
 * API (ee/auth/). Community: no address restriction; local sign-outs.
 */
export interface EditionNetworkAccess {
  readonly policy: AccessPolicy;
  /** Built once the auth service exists (the cloud gate admits the BE's own tokens). */
  ingressGate(ctx: EditionIngressGateContext): IngressGate;
}

export interface EditionIngressGateContext {
  /** Verifies a BE-internal session token (`AuthService.isBeInternalToken`). */
  readonly isBeInternalToken?: (token: string) => Promise<boolean>;
}

export interface EditionAuthContext extends EditionBootContext {
  readonly options: AuthServiceOptions;
}

/**
 * The shared services an edition's subsystems hang off. Built by `startServer`
 * before anything mutates them on boot, so a subsystem attached here sees every
 * change (a role sanitised, a project seeded) as it happens.
 */
export interface ServerCore extends EditionBootContext {
  readonly eventBus: ServerEventBus;
  readonly roleService: RoleService;
  readonly projectService: ProjectService;
  readonly agentEntityService: AgentEntityService;
  readonly serverSettingsService: ServerSettingsService;
  readonly channelService: ChannelService;
  readonly jobService: JobService;
  readonly todoService: CanonicalTaskExecutionStateService;
  readonly workflowService: WorkflowService;
  readonly taskStore: TaskStore;
  /** A repeating timer the server clears on close, before it closes the DB the timer reads. */
  every(fn: () => void, ms: number): ReturnType<typeof setInterval>;
}

/** The rest of the shared server, once boot has built it (before the HTTP app exists). */
export interface ServerServices {
  readonly projectSecretsService: ProjectSecretsService;
}

/**
 * Routes an edition adds to the HTTP app. `api` is the authenticated `/api`
 * sub-app (its bearer middleware already applies); `root` is the root app,
 * after the privacy guard — where HMAC-signed server-to-server routes go.
 * `privacy` / `attempts` classify every route it mounts, the way the shared
 * registry classifies the shared ones (http/privacyRegistry.ts).
 */
export interface EditionHttpRoutes extends EditionDoorClasses {
  mountApi?(api: Hono<any>, ctx: EditionHttpContext): void;
  mountRoot?(root: Hono<any>, ctx: EditionHttpContext): void;
  /**
   * After every route the shared server registers, before its 404: what
   * answers requests nothing else did (Community: its web app).
   */
  mountLast?(root: Hono<any>, ctx: EditionHttpContext): void;
}

export interface EditionHttpContext {
  readonly deps: HttpServerDeps;
  readonly routeDeps: RouteDeps;
  /** Fire one due schedule (`workflow/cronFire.ts`): what an edition's externally-delivered fires go through. */
  readonly fireSchedule: CronFireHandler;
  /** What a job's ready token (X-RunHQ-Job-Token) is verified with; null when this server has no secret for it. */
  readonly jobReadyTokenSecret: string | null;
}

/** A shared service that reads what the owner's plan includes from an answer of the cloud API (registration, heartbeat). */
export interface PlanAnswerObserver {
  noteCloudAnswer(body: unknown): void;
}

/** The listening server, for an edition's post-listen work (cloud: registration + heartbeat). */
export interface EditionListeningContext {
  readonly httpServer: Server;
  readonly auth: AuthService;
  /** What reads the plan facts a cloud answer carries (the server's AI entitlement, the preview edge). */
  readonly cloudAnswerObservers: readonly PlanAnswerObserver[];
  /** How many WebSocket clients are connected now. */
  connectedClients(): number;
  /** Whether any agent is active now. */
  hasAgentActivity(): boolean;
  /**
   * Catch every linked project's base branch up with GitHub (fast-forward
   * only), plus the deploy-deferred syncs and auto-merge's sweep. Once per
   * boot: later calls do nothing. The edition calls it when the server can
   * reach what its fetches authenticate through.
   */
  catchUpLinkedBases(): void;
}

/** What an attached edition asks of the server for the rest of its life. */
export interface EditionRuntime {
  /**
   * On a fresh server (no projects, no agents), before the built-in agents are
   * ensured: what the edition starts every new workspace with (cloud: the
   * crowd-coding starter app and its channels). Absent: a new server starts
   * empty but for the built-in agents.
   */
  seedFreshServer?(): void;
  /** Once every shared service exists, before the HTTP app is built. */
  onServicesReady?(services: ServerServices): void;
  readonly http?: EditionHttpRoutes;
  /**
   * Where jobs' live chats are mirrored for readers outside the team (cloud: the widget's live sessions). Absent: a
   * job's live chat is read by its team only.
   */
  readonly liveSessions?: LiveSessions;
  /** Dictation engines on the edition's own keys; absent when it offers none. */
  readonly dictation?: HostedDictation;
  /**
   * Ways onto the Claude dictation bridge for callers that are not members, each judging its own upgrade (cloud: the
   * widget's, through RunHQ's API). Absent: dictation is the members' sockets only.
   */
  readonly dictationRelays?: readonly DictationRelay[];
  /**
   * How browsers sign in to previews when the edition's sessions are cookies no page can read (Community), so the
   * app cannot hand a preview its credential the way the cloud app does (`?token=`). Absent: the cloud's way only.
   */
  readonly previewSignIn?: EditionPreviewSignIn;
  /** Once the server listens. Never blocks the boot: errors are the edition's own. */
  onListening?(ctx: EditionListeningContext): Promise<void>;
  /**
   * Secret values the edition holds that a job can reach (Community: the saved
   * GitHub token its git credential helper hands out), read on every scrub:
   * they join the project's and the server's secrets in what never leaves the
   * workspace in a job's outward words (agent/sensitiveValues.ts).
   */
  sensitiveValues?(): string[];
  /** Stop everything `attach` started. Called before the DB closes. */
  close(): Promise<void>;
}

/**
 * Preview sign-in for an edition whose app session is an HttpOnly cookie (Community): the app asks its own server for
 * a single-use ticket (an edition route), opens the preview with it, and the preview proxy trades it for a preview
 * session token of its own (http/preview-proxy.ts `answerPreviewTicket`).
 */
export interface EditionPreviewSignIn {
  /**
   * The key preview session tokens are signed and verified with when there is no SERVER_TOKEN to derive one from:
   * this server's own, kept where its other secrets are.
   */
  readonly sessionTokenKey: string;
  /**
   * Trade `ticket`, presented on preview host `host` for port `port`, for the claims of the preview credential it
   * signs the browser in with, or null. Spent whatever the answer.
   */
  redeemTicket(ticket: string, target: { port: number; host: string }): PreviewSessionClaims | null;
  /** The CSP `frame-ancestors` source list every preview is served with: the app's own origins. */
  frameAncestors(): string;
}

/** Which host the server runs on, as the edition knows it. */
export interface EditionHost {
  /** The id RunHQ knows this host by (a Fly machine, an enrolled computer); null when it has none. */
  readonly machineId: string | null;
  /** Running on an enrolled computer of someone's own, not a machine RunHQ runs. */
  readonly enrolledComputer: boolean;
}

/**
 * The edition's say over a request before anything of the server's answers it: a host fronted by a routing edge can
 * refuse traffic that edge should have sent to another instance. Each method answers (and ends) the request itself and
 * returns true when it refused it.
 */
export interface EditionIngress {
  rejectMisdirectedHttp(req: IncomingMessage, res: ServerResponse): boolean;
  rejectMisdirectedUpgrade(req: IncomingMessage, socket: Duplex): boolean;
}

export interface ServerEdition {
  readonly edition: Edition;
  readonly host: EditionHost;
  /** Absent when every request that reaches the server is its own. */
  readonly ingress?: EditionIngress;
  /**
   * Judged on every HTTP request and WebSocket upgrade before anything else
   * (`NetworkGatedServer`): why it must be refused, or null to admit it.
   * Community: what browsers may ask of a server whose session is a cookie
   * (edition/community/accounts/requestGuard.ts). Absent: nothing beyond the
   * auth mode's own (`AUTH_MODE=none` is always held to loopback pages).
   */
  requestGuard?(config: Config): ((req: IncomingMessage) => string | null) | undefined;
  /**
   * The edition's own `runhq` commands, before the shared ones (services/runhqCli.ts): each brings its help, its
   * dispatch and the job-token routes it calls, which the edition's routes serve. Absent: the shared ones only.
   */
  readonly cliCommands?: readonly RunhqCliCommand[];
  /** How this edition confines and gates the agents it runs (edition/agentSafety.ts). */
  readonly agentSafetyPolicy: AgentSafetyPolicy;
  /**
   * What the server does when its port is already taken (edition/takenPort.ts): the cloud stops the stale copy of
   * itself holding it; Community, on someone's own computer, refuses to start rather than stop a program of theirs.
   */
  readonly takenPort: TakenPortPolicy;
  /**
   * The MCP servers an OpenClaw agent gets when its own config names none (services/OpenClawManager.ts). Absent:
   * none — the cloud adds its Sales tools here.
   */
  readonly openClawDefaultMcpServers?: Readonly<Record<string, MCPServerConfig>>;
  /** The ticket store + notification sink. One instance each for the server's life. */
  createTaskStore(ctx: EditionBootContext): EditionTasks;
  /** Where ticket attachment bytes are kept. One instance for the server's life. */
  createAttachmentStore(ctx: EditionBootContext): AttachmentStore;
  /** The server's GitHub access for linked repositories; null when it has none. One instance for the server's life. */
  createGitHubCredentials(ctx: EditionBootContext): GitHubCredentials | null;
  /**
   * Who holds and fires schedules (workflow cron triggers, chat schedules,
   * scheduled deploys); null when nothing can fire one here — the server
   * then says so instead of arming a schedule that never fires.
   */
  createScheduler(ctx: EditionBootContext): EditionScheduler | null;
  /** RunHQ's hosted AI for the server's own model calls. Absent (or null): the edition has none. */
  createHostedAi?(ctx: EditionHostedAiContext): EditionHostedAi | null;
  /** What the edition adds to the chat assistant. Absent: the shared modules only. */
  createAssistantExtensions?(ctx: EditionAssistantContext): EditionAssistant;
  /**
   * Browsers for jobs (cloud: a member's own browser for "Use my browser" jobs, the team browser) — edition/jobBrowsers.ts.
   * Absent: no job uses a browser here.
   */
  createJobBrowsers?(ctx: EditionJobBrowsersContext): EditionJobBrowsers;
  /** A pool of Claude accounts the coders can run on (cloud: RunHQ pool). Absent (or null): none. */
  createClaudePool?(ctx: EditionClaudePoolContext): ClaudePool | null;
  /** Who is making a request. */
  /** Called once, before anything listens: the policy is loaded before the first request. */
  createNetworkAccess(ctx: EditionBootContext): EditionNetworkAccess;
  createAuthService(ctx: EditionAuthContext): AuthService;
  /** Who the workspace's members are. One instance for the server's life. */
  createMemberDirectory(ctx: EditionBootContext): MemberDirectory;
  /** Hang the edition's own subsystems off the shared core. */
  attach(core: ServerCore): EditionRuntime;
}
