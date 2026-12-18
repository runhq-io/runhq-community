/**
 * Jobs that drive a member's own browser ("Use my browser") — an edition's
 * feature, on the shared server's private jobs (services/privacy/JobPrivacy.ts).
 *
 * The shared server knows only this: whether a member may start such a job,
 * how one is started (made private to its member before anything of it is
 * shown), and how its private tree's work is published. Everything else of the
 * browsers — the browsers themselves, their routes, live screens and the
 * note a job's coder reads — is the edition's (`ServerEdition.createJobBrowsers`).
 */
import type { Server } from 'node:http';
import type { Database as SqliteDatabase } from 'better-sqlite3';
import type { Job, JobStatus } from '@runhq/server-protocol';
import type { Config } from '../config.js';
import type { JobService } from '../services/JobService.js';
import type { ProjectService } from '../services/TankService.js';
import type { ServerSettingsService } from '../services/ServerSettingsService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { JobPrivacy } from '../services/privacy/JobPrivacy.js';
import type { IsolationPolicy } from '../services/principals/IsolationPolicy.js';
import type { WorkspaceTaskReadService } from '../services/WorkspaceTaskReadService.js';
import type { WsServer } from '../ws/server.js';
import type { WsEditionMessages } from '../ws/editionMessages.js';
import type { AccessPolicy } from '../auth/accessPolicy.js';
import type { NetworkSessionRegistry } from '../auth/networkSessions.js';
import type { MemberDirectory } from './memberDirectory.js';
import type { NotificationSink } from './contracts.js';
import type { EditionHttpRoutes } from './serverEdition.js';

export interface BrowserJobs {
  /** Whether `memberId` may start a job with "Use my browser" (they have a browser connected). */
  canStartBrowserJob(memberId: string | null | undefined): boolean;
  /**
   * A new job, started by `memberId` with "Use my browser": made theirs alone to instruct BEFORE anything of it is
   * shown to anyone. Throws (an Error with the reason) when it may not be one.
   */
  startBrowserJob(job: Pick<Job, 'id' | 'startedByUserId' | 'untrusted'> & { projectId?: string | null }, memberId: string | null | undefined): Promise<void>;
  /**
   * Publish a private job's own tree's work into the shared repository (services/privacy/publishPrivateJobWork.ts).
   * Absent: no private job's work is published here.
   */
  publishJobWork?(job: Pick<Job, 'id'> & { projectId?: string | null }, actingUserId: string | null | undefined, asJob: boolean): Promise<{ branch: string } | null>;
}

/** What an edition's job browsers are built from: the shared services they hang off. */
export interface EditionJobBrowsersContext {
  readonly config: Config;
  readonly sqlite: SqliteDatabase;
  readonly jobService: JobService;
  readonly projectService: ProjectService;
  readonly serverSettingsService: ServerSettingsService;
  readonly eventBus: ServerEventBus;
  readonly jobPrivacy: JobPrivacy;
  /** Isolate jobs: a private job's own tree, and the activation a job's browser token is bound to. */
  readonly isolation: Pick<IsolationPolicy, 'active' | 'startPrivateJob' | 'privateTreeRecord' | 'publishPrivateBranch' | 'currentActivationNonce'>;
  readonly memberDirectory: MemberDirectory;
  readonly notifications: NotificationSink;
  readonly taskReads: Pick<WorkspaceTaskReadService, 'get'>;
  /** Say what a job is doing now (JobActivityMonitor.setStatusFromAgent). */
  setJobStatus(jobId: string, status: JobStatus, summary: string): void;
  /** The member was already told the job needs them (JobNeedsYouNotifier.alreadyTold): no second notification. */
  memberToldJobNeedsThem(jobId: string): void;
  /** The WebSocket server, once it exists. */
  ws(): Pick<WsServer, 'sendToUser' | 'broadcastToAgentViewers'> | null;
}

/** An edition's job browsers, as the shared server uses them. */
export interface EditionJobBrowsers {
  readonly browserJobs: BrowserJobs;
  /** What a job's shell gets of its browser: its token and the note telling the coder of it (empty: none serves it). */
  jobEnv(jobId: string): Record<string, string>;
  readonly http: EditionHttpRoutes;
  readonly wsMessages: WsEditionMessages;
  /** Their sockets on the HTTP server (cloud: the RunHQ desktop link), judged by the network policy. */
  attachToHttpServer(httpServer: Server, network: { networkPolicy: AccessPolicy; networkSessions: NetworkSessionRegistry }): void;
  /** Stop everything they started. Called before the DB closes. */
  stop(): Promise<void>;
}
