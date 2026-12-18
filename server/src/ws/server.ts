import { WebSocketServer, WebSocket } from 'ws';
import { WS_PRIVACY, ownedKinds, proseFields, wsAttempt, type GuardedIdKind } from '../http/privacyRegistry.js';
import { editionPrivacyOf } from './editionMessages.js';
import { kindOfKey, mayDo, privateJobsOf, refusalOf, scannedText, walkIds } from '../http/privacyGuard.js';
import type { IncomingMessage } from 'http';
import type { Server } from 'http';
import type { ClientMessage, ServerMessage, SubscriptionChannel, ConnectedUser, Agent, Channel, Category, AgentGroup, ChatMessageAttachment, ChatChannelMessage, AssistantServerMessage } from '@runhq/server-protocol';
import { isAgentChatRoom, parseAssistantCommand, parseAssistantContext, IP_NOT_ALLOWED, IP_NOT_ALLOWED_CLOSE_CODE } from '@runhq/server-protocol';
import type { IpNotAllowedBody } from '@runhq/server-protocol';
import type { AuthResult } from '../auth/index.js';
import type { AuthMode } from '../config.js';
import { networkContextOf, type AuthNetworkContext } from '../auth/clientIp.js';
import { SIGNED_OUT_ERROR, type NetworkCredential } from '../auth/accessPolicy.js';
import type { NetworkSessionRegistry } from '../auth/networkSessions.js';
import { safeJsonParse } from '@runhq/server-shared';
import type { AssistantTurnRequest, AssistantTurnResult } from '../assistant/AssistantService.js';
import type { AgentService } from '../services/AgentService.js';
import type { ChannelService } from '../services/ChannelService.js';
import type { RoleService } from '../services/RoleService.js';
import type { ProjectService } from '../services/TankService.js';
import type { JobService } from '../services/JobService.js';
import type { ClaudeArchiveRead, ClaudeCodeSessionManager } from '../services/ClaudeCodeSessionManager.js';
import { ClaudeBranchError, ClaudeControlError, isClaudeRewindRestore } from '../services/ClaudeCodeSessionManager.js';
import { isClaudeApprovalDecision } from '../services/claudeSessions/toolApproval.js';
import type { CodexChatSessionManager } from '../services/codexSessions/CodexChatSessionManager.js';
import { isClaudePermissionMode, sanitizeUserContent, type ClaudeUserContentBlock } from '../services/claudeSessions/sessionSettings.js';
import { sanitizeQuestionAnswers } from '../services/claudeSessions/questionAsk.js';
import { answerCodexAsk } from '../services/codexSessions/codexAnswerFrame.js';
import { ClaudeSessionCatalog } from '../services/claudeSessions/ClaudeSessionCatalog.js';
import { takeoverTerminals } from '../services/claudeSessions/terminalAdapters.js';
import { terminalCoderPlacement } from '../services/claudeSessions/resolveClaudeCwd.js';
import type { CoderSandbox } from '../services/coderSandbox.js';
import {
  interruptTerminalConversation,
  sendToTerminalConversation,
  TerminalDeliveryError,
  type TerminalDeliveryDeps,
} from '../services/claudeSessions/terminalChatDelivery.js';
import { TakeoverError } from '../services/claudeSessions/terminalTakeover.js';
import { SendLedger, isClientMessageId, type SendOutcome } from '../services/claudeSessions/sendLedger.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { WorkflowStateChannel } from './workflowStateChannel.js';
import { resolveAgentLaunch } from '../services/agentLaunch.js';
import { isJobCoderConversation } from '../services/claudeSessions/jobSession.js';
import { REPLAY_PAGE_BYTES, REPLAY_TAIL_BYTES, type ReplayPage } from '../services/claudeSessions/replayPage.js';
import { isValidAgentId } from '../services/claudeSessions/subagentTranscript.js';
import { ARCHIVE_PAGE_BYTES, type TranscriptArchiveCursor } from '../services/claudeSessions/transcriptArchive.js';
import type { ConversationOutlineRead } from '../services/conversationOutline.js';
import { authorizeTerminalSession, refuseTyping, type TerminalNeed, type TerminalSessionRef, type TerminalVerdict } from '../services/terminalAccess.js';

export interface ConnectedClient {
  id: string;
  ws: WebSocket;
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  isOwner: boolean;
  authenticated: boolean;
  /**
   * The session token this socket authenticated with. Retained so work the
   * server does ON BEHALF of this user over the socket — a chat turn's
   * model calls — is attributed to them at the cloud proxy exactly as their
   * own HTTP requests are. Nothing else reads it.
   */
  authToken: string | null;
  /**
   * The client address this socket's upgrade arrived from (resolved once, at
   * ingress). Every credential the socket presents — at connect, `auth`,
   * `auth:refresh` — is judged against it, and so is the socket itself when
   * the network policy changes.
   */
  network: AuthNetworkContext;
  /** What the network policy re-judges this socket by; null until authenticated. */
  credential: NetworkCredential | null;
  subscriptions: Set<SubscriptionChannel>;
  focusedChannelId: string | null;
  focusedJobId: string | null;
  connectedAt: Date;
  lastActivity: Date;
  // Message queue to prevent race conditions from concurrent async handlers
  messageQueue: string[];
  processingMessages: boolean;
}

export interface TerminalManager {
  createSession(agentId: string, options?: {
    cwd?: string;
    cols?: number;
    rows?: number;
    jobId?: string;
    source?: string;
    label?: string;
    commandId?: string;
  }): string;
  getSession(sessionId: string): {
    id: string;
    agentId: string;
    jobId?: string | null;
    cwd: string;
    cols: number;
    rows: number;
    outputBuffer: string;
    label?: string;
    commandId?: string;
    createdAt?: number;
    lastActivityAt?: number;
    /** The PTY, for a chat message that has to be typed into the coder in it. */
    pty: { pid: number };
    /** HOME the terminal's `claude` files its conversations under. */
    claudeHomeDir: string;
  } | undefined;
  write(sessionId: string, data: string): boolean;
  /** Size the PTY. A change is announced through 'resized' (below), not by the caller. */
  resize(sessionId: string, cols: number, rows: number): boolean;
  /**
   * 'resized': the PTY's size changed, at that point in the 'output' stream
   * (see TerminalSessionManager). Every viewer's xterm takes its size from it.
   */
  on(event: 'resized', listener: (sessionId: string, cols: number, rows: number) => void): unknown;
  off(event: 'resized', listener: (sessionId: string, cols: number, rows: number) => void): unknown;
  close(sessionId: string): void;
  hasSession(sessionId: string): boolean;
  getOutputBuffer(sessionId: string): string | null;
  /** See TerminalSessionManager.getScreenSnapshot for the ordering contract. */
  getScreenSnapshot(
    sessionId: string,
    deliver?: (snapshot: { data: string; cols: number; rows: number }) => void,
  ): Promise<{ data: string; cols: number; rows: number } | null>;
  getState(sessionId: string): { cwd: string; isRunning: boolean; currentCommand: string | null } | null;
  getSessionCount(): number;
  getSessionsForAgent(agentId: string): Array<{ id: string; agentId: string; cwd: string; commandId?: string }>;
  /** The conversation RunHQ pre-assigned to this terminal's job, if any. */
  expectedClaudeSessionIdFor(sessionId: string): string | null;
  /** Re-read what the terminal is running, rather than wait for the next tick. */
  probeNow(): void;
}

export interface FileServiceInterface {
  writeBinaryFile(agentId: string, filePath: string, base64Content: string): Promise<string>;
}

export interface GroupChatServiceInterface {
  onNewMessage(channelId: string, message: import('@runhq/server-protocol').ChatChannelMessage): void;
}

/** Who to notify when a chat message @mentions them (ChatMentionNotifier). */
export interface ChatMentionNotifierInterface {
  onMessage(channel: Pick<Channel, 'id' | 'name' | 'projectId'>, message: ChatChannelMessage): void;
}

/** What only a chat's viewers receive: the live trace of a turn, its close, and the chat's activity. */
export type ChatRoomViewerMessage = Extract<AssistantServerMessage, { type: 'assistant:trace' | 'assistant:trace_end' | 'chat:activity' }>;

/** Chat turns, run as one of the server's agents: `/agent` room commands and the chat dock's assistant view. */
export interface AssistantServiceInterface {
  runTurn(request: AssistantTurnRequest): Promise<AssistantTurnResult>;
  resolveClientTool(turnId: string, toolUseId: string, ok: boolean, result: unknown): boolean;
}

export interface WsServerDeps {
  httpServer: Server;
  agentService: AgentService;
  channelService?: ChannelService;
  roleService?: RoleService;
  projectService?: ProjectService;
  jobService?: JobService;
  groupChatService?: GroupChatServiceInterface;
  chatMentionNotifier?: ChatMentionNotifierInterface;
  assistantService?: AssistantServiceInterface;
  serverId?: string;
  authMode?: AuthMode;
  terminalManager?: TerminalManager;
  /** Backs the GUI "Claude Code" workspace tab. Present only when the CLAUDE_CODE_TAB flag is on. */
  claudeCodeManager?: ClaudeCodeSessionManager;
  codexChatManager?: CodexChatSessionManager;
  /**
   * The sandbox a project/job's coder processes run in — the one its
   * terminals run in. A chat send that takes a mirrored terminal's
   * conversation over spawns into it.
   */
  coderSandbox?: Pick<CoderSandbox, 'confinementFor'>;
  /** What a job's shell gets (`RUNHQ_JOB_ID`, `RUNHQ_READY_TOKEN`, …); an adopting chat coder runs with it too. */
  jobEnv?: (jobId: string) => Record<string, string>;
  fileService?: FileServiceInterface;
  onAuthenticate?: (token: string | undefined, network: AuthNetworkContext) => Promise<AuthResult>;
  /**
   * The session a browser's upgrade carries besides a `?token=` (Community: its
   * session cookie), authenticated on connect like one. It is the browser's,
   * not a bearer token: never kept as the socket's `authToken`, so nothing
   * forwards it.
   */
  upgradeCredential?: (req: IncomingMessage) => string | undefined;
  /**
   * Keeps authenticated sockets re-judged against the network policy (closed
   * with 4403 when it no longer admits them). Absent ⇒ judged at auth only.
   */
  networkSessions?: NetworkSessionRegistry;
  eventBus?: ServerEventBus;
  activityMonitor?: { onUserInput(agentId: string): void; forceIdle(agentId: string): void; onAgentViewed(agentId: string): void };
  /** Per-job activity monitor used to recover sticky completed/needs_help on
   *  user keystroke input — see JobActivityMonitor.onUserInput. */
  jobActivityMonitor?: { onUserInput(jobId: string, modality: 'terminal' | 'browser' | 'ssh' | 'files' | 'chat'): void };
  previewDomain?: string | null;
  /**
   * Per-channel canvas-state fan-out (M2). When provided, the WS server
   * routes `workflow:state:subscribe` / `workflow:state:unsubscribe`
   * messages here and tears down per-client state on socket close. The
   * channel is constructed inside the workflow subsystem (before the WS
   * server exists); we late-bind the real `send` and `checkPermission`
   * closures during `createWsServer` via `setSend` / `setCheckPermission`.
   */
  workflowStateChannel?: WorkflowStateChannel;
  /**
   * Workflow engine — when provided, human chat messages sent while a workflow
   * is running are injected into the active agent loop's conversation so the
   * agent sees them on its next thought iteration.
   */
  workflowEngine?: {
    appendToActiveLoop(jobId: string, message: string, actingUserId: string | null): boolean;
  };
  /**
   * Browser jobs (services/privacy/JobPrivacy.ts): every message sent to a client goes through it, so a browser job's
   * content reaches the workspace's members (and its record no one else unredacted); every frame that would act on one
   * is its member's alone. Absent: nothing is private.
   */
  privacy?: {
    filterMessage<M>(msg: M, viewer: string | null | undefined): M | null;
    /** How a job's content id stands for a member: theirs / not a browser job ('all'), reading only ('read'), or not at all. */
    accessOf?(id: string | null | undefined, userId: string | null | undefined): 'all' | 'read' | 'none';
    /** The private job behind any id of its content (job, channel / agent, terminal session), or null. */
    privateJobOf?(id: string | null | undefined): string | null;
    /** For the deny-by-default frame guard (http/privacyGuard.ts's rule, for WebSocket frames). */
    hasPrivateJobs?(): boolean;
    canAct?(userId: string | null | undefined, jobId: string, attempt?: import('../services/privacy/JobPrivacy.js').JobActAttempt): boolean;
    canSee?(userId: string | null | undefined, jobId: string): boolean;
    canStop?(userId: string | null | undefined, jobId: string): boolean;
    privateJobsOfTodo?(todoId: string | null | undefined): string[];
    privateJobsOnBranch?(branch: string | null | undefined): string[];
    privateContentTokens?(): Array<{ jobId: string; token: string }>;
    /** The private job a chat message was posted in. */
    privateJobOfMessage?(messageId: string | null | undefined): string | null;
    /** What a private job's terminals run, fixed at its creation (services/agentLaunch.ts). */
    launchOf?(id: string | null | undefined, jobProjectId?: string | null): import('../services/privacy/JobPrivacy.js').PrivateLaunch | null;
  };
  /** Messages the edition handles itself (ws/editionMessages.ts: the cloud's browser screens). */
  editionMessages?: import('./editionMessages.js').WsEditionMessages;
}

/** The one answer to an edit or delete of a message that does not exist or is not the caller's to touch. */
const MESSAGE_REFUSED = { type: 'error', message: 'Message not found', code: 'CHAT_ERROR' } as const;

export interface WsServer {
  clients: Map<string, ConnectedClient>;
  broadcast: (message: ServerMessage, channel?: SubscriptionChannel, excludeUserId?: string) => void;
  /**
   * Deliver only to clients permitted to view one agent. The `agents`
   * subscription itself is ungated, so this is what keeps per-channel content
   * (a Claude Code conversation) off other people's sockets.
   */
  broadcastToAgentViewers: (agentId: string, message: ServerMessage, channel?: SubscriptionChannel) => void;
  broadcastToPermitted: (message: ServerMessage, permission: import('@runhq/server-protocol').PermissionFlag, channel?: SubscriptionChannel) => void;
  /**
   * A chat's own news — a running turn's trace, or whether the chat is
   * active — to everyone viewing its room. The `chat` subscription is as
   * ungated as `agents`, and a trace carries the tool inputs and results of
   * the turn, so delivery is held to `view_channel` on the room — the same
   * check the trace and activity routes make on a later read.
   */
  broadcastToRoomViewers: (message: ChatRoomViewerMessage) => void;
  send: (clientId: string, message: ServerMessage) => void;
  /** Deliver to every authenticated socket of one user. Returns how many received it. */
  sendToUser: (userId: string, message: ServerMessage) => number;
  getConnectedUsers: () => ConnectedUser[];
  close: () => Promise<void>;
}

/** The identity an assistant turn runs as — everything comes from the socket. */
function assistantRequester(client: ConnectedClient): AssistantTurnRequest['requester'] {
  return {
    clientId: client.id,
    userId: client.userId || 'anonymous',
    userName: client.userName || client.userEmail || 'Anonymous',
    isOwner: client.isOwner,
    authToken: client.authToken,
  };
}

let clientIdCounter = 0;

function generateClientId(): string {
  return `client_${++clientIdCounter}_${Date.now()}`;
}

export function createWsServer(deps: WsServerDeps): WsServer {
  console.log('[WS] Creating WS server with fileService:', !!deps.fileService, 'BUILD_v2');
  const { httpServer, agentService, channelService, roleService, projectService, jobService, serverId, authMode, terminalManager, claudeCodeManager, codexChatManager, fileService, onAuthenticate, eventBus, activityMonitor, jobActivityMonitor } = deps;

  const clients = new Map<string, ConnectedClient>();

  // Track per-client terminal dimensions so we can resize PTY to the MIN across all viewers.
  // Using min ensures the PTY output fits every viewer's xterm — larger clients get unused
  // space on the right/bottom, but all clients render escape sequences correctly.
  // (Using max causes garbled TUI output on smaller clients.)
  // Map<sessionId, Map<clientId, { cols, rows }>>
  const terminalClientDims = new Map<string, Map<string, { cols: number; rows: number }>>();

  function getSharedTerminalDims(sessionId: string): { cols: number; rows: number } | null {
    const clientDims = terminalClientDims.get(sessionId);
    if (!clientDims || clientDims.size === 0) return null;
    let minCols = Infinity;
    let minRows = Infinity;
    for (const dims of clientDims.values()) {
      if (dims.cols < minCols) minCols = dims.cols;
      if (dims.rows < minRows) minRows = dims.rows;
    }
    return { cols: minCols, rows: minRows };
  }

  // Explicit upgrade routing only accepts the server control socket path.
  const wss = new WebSocketServer({ noServer: true });

  // Inject the runtime closures into the canvas-state channel (constructed by
  // the workflow subsystem, before this WS server existed). The channel uses
  // `send` to deliver per-client frames and `checkPermission` to gate
  // subscribe; both must read from this server's client map.
  if (deps.workflowStateChannel) {
    deps.workflowStateChannel.setSend((clientId, msg) => {
      const c = clients.get(clientId);
      if (!c || c.ws.readyState !== WebSocket.OPEN) return false;
      try {
        // Through the privacy filter like every other send: a run of a private job is its member's alone, whatever
        // this client subscribed to before the job became (or stopped being shared as) private.
        return sendFiltered(c, msg, JSON.stringify(msg));
      } catch (err) {
        console.warn('[WS] workflowStateChannel send failed', err);
        return false;
      }
    });
    deps.workflowStateChannel.setCheckPermission((clientId, channelId) => {
      const c = clients.get(clientId);
      if (!c || !c.authenticated) return false;
      return checkChannelPermission(c, channelId, 'view_channel');
    }, (clientId, jobId) => {
      const c = clients.get(clientId);
      if (!c || !c.authenticated) return false;
      return (deps.privacy?.accessOf?.(jobId, c.userId ?? null) ?? 'all') !== 'none';
    });
  }

  httpServer.on('upgrade', (req, socket, head) => {
    const host = req.headers.host || 'localhost';
    const url = new URL(req.url || '/', `http://${host}`);
    if (url.pathname !== '/ws') {
      return;
    }

    // Skip preview subdomain requests — those are handled by the preview
    // WebSocket proxy (handlePreviewUpgrade) which fires in an earlier listener.
    // Without this check, both handlers write 101 to the same socket.
    const previewDomain = deps.previewDomain;
    if (previewDomain && host.split(':')[0].endsWith(`.${previewDomain}`)) {
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  function send(clientId: string, message: ServerMessage): void {
    const client = clients.get(clientId);
    if (client && client.ws.readyState === WebSocket.OPEN) {
      sendFiltered(client, message, JSON.stringify(message));
    }
  }

  // ── Network policy ──────────────────────────────────────────────────────
  // Unregister handles of sockets under the network policy's watch.
  const networkGuards = new Map<string, () => void>();

  /**
   * Refuse a socket for its network: the client learns why on the channel it
   * already reads (`auth:result` with the refusal), then the socket closes
   * with 4403 — never a plain auth failure, which clients answer by
   * refreshing and signing out.
   */
  function refuseForNetwork(client: ConnectedClient, refusal: IpNotAllowedBody): void {
    networkGuards.get(client.id)?.();
    networkGuards.delete(client.id);
    client.authenticated = false;
    client.authToken = null;
    client.credential = null;
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify({
        type: 'auth:result',
        success: false,
        error: IP_NOT_ALLOWED,
        network: refusal,
      }));
      client.ws.close(IP_NOT_ALLOWED_CLOSE_CODE, IP_NOT_ALLOWED);
    }
  }

  /**
   * Its holder signed out of all devices: the socket's token is dead. Told as a
   * plain auth failure, then closed — the client reconnects by re-minting
   * through the BE, which refuses the signed-out cloud session.
   */
  function closeSignedOut(client: ConnectedClient): void {
    networkGuards.get(client.id)?.();
    networkGuards.delete(client.id);
    client.authenticated = false;
    client.authToken = null;
    client.credential = null;
    if (client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify({ type: 'auth:result', success: false, error: SIGNED_OUT_ERROR }));
      client.ws.close(1008, SIGNED_OUT_ERROR);
    }
  }

  /** Adopt a successful authentication's credential and keep it under watch. */
  function watchNetwork(client: ConnectedClient, result: AuthResult): void {
    client.credential = result.credential ?? { userId: result.userId ?? null };
    if (!deps.networkSessions || networkGuards.has(client.id)) return;
    networkGuards.set(client.id, deps.networkSessions.register({
      network: client.network,
      credential: () => client.credential ?? { userId: client.userId },
      refuse: (refusal) => refuseForNetwork(client, refusal),
      signedOut: () => closeSignedOut(client),
    }));
  }

  function releaseNetwork(clientId: string): void {
    networkGuards.get(clientId)?.();
    networkGuards.delete(clientId);
  }

  /**
   * Sends `message` to `client` as its user may receive it (deps.privacy): `data` is the message's JSON, reused when
   * the privacy filter leaves the message as it is. False when it is not theirs to receive.
   */
  function sendFiltered(client: ConnectedClient, message: unknown, data: string): boolean {
    const privacy = deps.privacy;
    if (!privacy) {
      client.ws.send(data);
      return true;
    }
    const shown = privacy.filterMessage(message, client.userId ?? null);
    if (shown === null) return false;
    client.ws.send(shown === message ? data : JSON.stringify(shown));
    return true;
  }

  function sendToUser(userId: string, message: ServerMessage): number {
    const data = JSON.stringify(message);
    let delivered = 0;
    for (const client of clients.values()) {
      if (!client.authenticated || client.userId !== userId) continue;
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (sendFiltered(client, message, data)) delivered++;
    }
    return delivered;
  }

  function broadcast(message: ServerMessage, channel?: SubscriptionChannel, excludeUserId?: string): void {
    const data = JSON.stringify(message);
    // A message on the `agents` channel that names an agent is that agent's
    // content — terminal output, a Claude stream, tool results. `subscribe`
    // hands `agents` to any signed-in member, so the view_agent gate the HTTP
    // routes and `terminal:connect` apply has to hold here too.
    const scopedAgentId = channel === 'agents' ? (message as { agentId?: unknown }).agentId : undefined;
    if (excludeUserId) {
      console.log(`[WS] broadcast: excludeUserId=${excludeUserId}, clients: ${Array.from(clients.values()).map(c => `${c.id}(userId=${c.userId})`).join(', ')}`);
    }
    for (const client of clients.values()) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (!client.authenticated) continue;

      // If channel specified, only send to subscribed clients
      if (channel && !client.subscriptions.has(channel)) continue;

      // Skip the sender if excludeUserId is specified (prevents echo to sender)
      if (excludeUserId && client.userId === excludeUserId) continue;

      if (typeof scopedAgentId === 'string' && !checkAgentPermission(client, scopedAgentId, 'view_agent')) continue;

      sendFiltered(client, message, data);
    }
  }

  /**
   * Like {@link broadcast}, but additionally restricts delivery to clients that
   * hold `permission` at the server level. Used for events (e.g. deploy:update)
   * whose payload is only visible to a capability the HTTP route also gates on.
   */
  /**
   * Deliver a message only to clients permitted to view a specific agent.
   *
   * `subscribe` grants the broad `agents` channel to any authenticated client
   * with no per-agent check. A plain `broadcast(..., 'agents')` gates messages
   * that carry their own `agentId`; this is for messages scoped to an agent
   * they do not name (or name differently), on any channel.
   */
  function broadcastToAgentViewers(agentId: string, message: ServerMessage, channel?: SubscriptionChannel): void {
    const data = JSON.stringify(message);
    for (const client of clients.values()) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (!client.authenticated) continue;
      if (channel && !client.subscriptions.has(channel)) continue;
      if (!checkAgentPermission(client, agentId, 'view_agent')) continue;
      sendFiltered(client, message, data);
    }
  }

  function broadcastToRoomViewers(message: ChatRoomViewerMessage): void {
    const data = JSON.stringify(message);
    for (const client of clients.values()) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (!client.authenticated) continue;
      if (!client.subscriptions.has('chat')) continue;
      if (!checkChannelPermission(client, message.channelId, 'view_channel')) continue;
      sendFiltered(client, message, data);
    }
  }

  function broadcastToPermitted(message: ServerMessage, permission: import('@runhq/server-protocol').PermissionFlag, channel?: SubscriptionChannel): void {
    const data = JSON.stringify(message);
    for (const client of clients.values()) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (!client.authenticated) continue;
      if (channel && !client.subscriptions.has(channel)) continue;
      if (!checkServerPermission(client, permission)) continue;
      sendFiltered(client, message, data);
    }
  }

  function getConnectedUsers(): ConnectedUser[] {
    const uniqueUsers = new Map<string, ConnectedUser>();
    for (const client of clients.values()) {
      if (client.authenticated && client.userId) {
        const existing = uniqueUsers.get(client.userId);
        // Keep the earliest connection time for each user, but prefer non-null focusedChannelId
        if (!existing || client.connectedAt < existing.connectedAt) {
          uniqueUsers.set(client.userId, {
            userId: client.userId,
            name: client.userName || client.userEmail || client.userId,
            focusedChannelId: client.focusedChannelId,
            focusedJobId: client.focusedJobId,
            connectedAt: client.connectedAt,
          });
        } else if (client.focusedChannelId && !existing.focusedChannelId) {
          // If existing entry has no focus but this client does, update it
          existing.focusedChannelId = client.focusedChannelId;
          existing.focusedJobId = client.focusedJobId;
        }
      }
    }
    return Array.from(uniqueUsers.values());
  }

  // Permission check helpers — return true if allowed, false if denied
  function checkChannelPermission(client: ConnectedClient, channelId: string, permission: import('@runhq/server-protocol').PermissionFlag): boolean {
    if (authMode === 'none') return true;
    if (!roleService || !serverId || !client.userId) return true;
    return roleService.hasPermission(serverId, client.userId, channelId, permission, client.isOwner);
  }

  /**
   * The channel of chat message `messageId` when this client holds `permission` there (RoleService resolves the message
   * to its channel, the private-job rule included); null when it does not, or when no such message exists: callers
   * answer both with MESSAGE_REFUSED, so a refusal never tells whether a message id exists.
   */
  function messageChannelFor(client: ConnectedClient, messageId: unknown, permission: import('@runhq/server-protocol').PermissionFlag): string | null {
    if (typeof messageId !== 'string' || !messageId) return null;
    if (authMode === 'none' || !roleService || !serverId || !client.userId) return channelService?.getChatMessageMeta(messageId)?.channelId ?? null;
    return roleService.messageChannelWithPermission(serverId, client.userId, messageId, permission, client.isOwner);
  }

  /**
   * Whether the client may READ what runs under `agentId`: `view_agent` there — which a job gives its own people and,
   * through "See everyone's jobs", every teammate (RoleService.withJobGrants), and which another member's browser job
   * keeps only for those it lets read it (services/privacy/JobPrivacy.ts: the privacy is inside the check).
   */
  function mayRead(client: ConnectedClient, agentId: string): boolean {
    return checkAgentPermission(client, agentId, 'view_agent');
  }

  /** Who may reach a terminal session (services/terminalAccess.ts): authorized as the session itself, by every id. */
  function authorizeTerminal(client: ConnectedClient, session: TerminalSessionRef | undefined, need: TerminalNeed): TerminalVerdict {
    return authorizeTerminalSession(session, need, {
      hasAgentPermission: (agentId, permission) => checkAgentPermission(client, agentId, permission),
      privateAccess: (id) => deps.privacy?.accessOf?.(id, client.userId ?? null) ?? 'all',
      refuseAct: (ids) => refuseTyping(deps.privacy, client.userId ?? null, ids),
    });
  }

  function checkAgentPermission(client: ConnectedClient, agentId: string, permission: import('@runhq/server-protocol').PermissionFlag, categoryId?: string | null): boolean {
    if (authMode === 'none') return true;
    if (!roleService || !serverId || !client.userId) return true;
    return roleService.hasAgentPermission(serverId, client.userId, agentId, permission, client.isOwner, categoryId);
  }

  /** {@link checkAgentPermission} for stopping what runs there (RoleService.hasAgentPermissionToStop). */
  function checkAgentPermissionToStop(client: ConnectedClient, agentId: string, permission: import('@runhq/server-protocol').PermissionFlag): boolean {
    if (authMode === 'none') return true;
    if (!roleService || !serverId || !client.userId) return true;
    return roleService.hasAgentPermissionToStop(serverId, client.userId, agentId, permission, client.isOwner);
  }

  function checkServerPermission(client: ConnectedClient, permission: import('@runhq/server-protocol').PermissionFlag): boolean {
    if (authMode === 'none') return true;
    if (!roleService || !serverId || !client.userId) return true;
    // Server-level check: use agent permission resolution without a specific agent/category
    // This checks base role permissions only (no entity overrides)
    const perms = roleService.resolveAgentPermissions(serverId, client.userId, '', undefined, client.isOwner);
    return perms[permission] === true;
  }

  // Broadcast the PTY's dimensions to every client viewing a terminal session,
  // whenever they change — whoever changed them, however many viewers there
  // are. The PTY is sized to the smallest viewer; TUI apps (Claude Code, vim,
  // etc.) redraw for that size, so every client's xterm sizes itself from this
  // alone or the output is garbled. Sent from the manager's 'resized' event,
  // which sits in the output stream: the bytes drawn at the old size have
  // already gone out on each socket before it.
  function broadcastTerminalResized(sessionId: string, cols: number, rows: number): void {
    const session = terminalManager?.getSession(sessionId);
    if (!session) return;
    const message = {
      type: 'terminal:resized',
      instanceId: sessionId,
      agentId: session.agentId,
      cols,
      rows,
    };
    const msg = JSON.stringify(message);
    for (const c of clients.values()) {
      if (c.ws.readyState !== WebSocket.OPEN) continue;
      if (!c.authenticated) continue;
      if (!c.subscriptions.has('agents')) continue;
      sendFiltered(c, message, msg);
    }
  }
  terminalManager?.on('resized', broadcastTerminalResized);

  /**
   * Everything needed to speak into a conversation a TERMINAL owns — the case
   * a mirror is in. Reads the CLI's own transcript store (stateless) and the
   * live PTY sessions; announces an adoption on the same bus the HTTP handoff
   * routes use, so every device converges on the new owner.
   */
  const claudeCatalog = new ClaudeSessionCatalog();
  const terminalDeliveryDeps = (): TerminalDeliveryDeps | null => {
    if (!claudeCodeManager) return null;
    return {
      claudeCodeManager,
      catalog: claudeCatalog,
      terminals: takeoverTerminals(terminalManager),
      // The adopting process runs where the terminal's coder ran: a confined
      // job's sandbox, over its coder HOME.
      placementOf: (terminal) => terminalCoderPlacement(
        { channelService, jobService, jobs: jobService, coderSandbox: deps.coderSandbox, jobEnv: deps.jobEnv },
        terminal,
      ),
      announce: {
        instanceCreated: (agentId, instance) => {
          eventBus?.emit('instance:created', agentId, {
            instanceId: instance.instanceId,
            modalityType: 'claude-code',
            label: 'Claude Code',
            state: {
              cwd: instance.cwd,
              claudeSessionId: instance.claudeSessionId,
              resumed: instance.resumed,
              kind: 'process',
              terminalId: instance.terminalId,
            },
          });
        },
        instanceClosed: (agentId, instanceId) => eventBus?.emit('instance:closed', agentId, instanceId),
        probeNow: () => terminalManager?.probeNow(),
      },
    };
  };

  /**
   * The job a person is working on through a chat session, if any — what a
   * keystroke into it re-engages (see JobActivityMonitor.onUserInput, the
   * chat counterpart of `terminal:user_input`). Two bindings name it:
   *
   *  - the conversation is a chat-mode job's own coder (`isJobCoderConversation`);
   *  - the chat is bound to a job's terminal pane (`terminalId`): a mirror of
   *    that terminal's `claude`, a process that took it over, or a chat opened
   *    from the pane. The pane's job is the job, exactly as it is for a
   *    keystroke into the terminal itself.
   *
   * An ad-hoc chat tab in a channel that happens to hold jobs matches neither.
   */
  const jobBehindClaudeSession = (session: { agentId: string; claudeSessionId: string; terminalId: string | null }): string | null => {
    const coderOf = jobService?.listByChannel(session.agentId)?.find((job) => isJobCoderConversation(job, session));
    if (coderOf) return coderOf.id;
    const pane = session.terminalId ? terminalManager?.getSession(session.terminalId) : undefined;
    return pane?.jobId ?? null;
  };

  /** The job a Codex chat session belongs to: the one it was launched as the coder of, else the one behind its terminal pane. */
  const jobBehindCodexSession = (session: { jobId: string | null; terminalId: string | null }): string | null => {
    if (session.jobId) return session.jobId;
    const pane = session.terminalId ? terminalManager?.getSession(session.terminalId) : undefined;
    return pane?.jobId ?? null;
  };

  /** A refusal from the terminal-delivery path, as a code the client can read. */
  const deliveryFailure = (err: unknown): { error: string; code: string } => {
    if (err instanceof TerminalDeliveryError) return { error: err.message, code: err.code };
    if (err instanceof TakeoverError) return { error: err.message, code: err.code };
    return { error: err instanceof Error ? err.message : String(err), code: 'SEND_FAILED' };
  };

  /**
   * Chat sends the client named (`messageId`), delivered once however many
   * times the client asks — it asks again when an answer is lost, and the
   * retry must learn what happened, not send the message a second time.
   * See services/claudeSessions/sendLedger.
   */
  const sendLedger = new SendLedger<SendOutcome>();

  /** A `claude:connect` that asked for the newest page first (`paged`), as the page to read; else the whole replay. */
  const replayPageOf = (paged: unknown): { maxBytes: number } | undefined =>
    paged === true ? { maxBytes: REPLAY_TAIL_BYTES } : undefined;

  /** A `claude:history` read: the page before sequence `before`. */
  const historyPageOf = (before: unknown): [before: number, maxBytes: number] => [
    typeof before === 'number' && Number.isFinite(before) ? before : 0,
    REPLAY_PAGE_BYTES,
  ];

  /**
   * A `claude:archive` read's cursor: the uuid of the oldest main-thread
   * message the reader holds, or of the last one its ring dropped (the first
   * read), else the offset the previous page started at.
   */
  const archiveCursorOf = (message: { anchor?: unknown; through?: unknown; before?: unknown }): TranscriptArchiveCursor | null => {
    if (typeof message.anchor === 'string') return { anchor: message.anchor };
    if (typeof message.through === 'string') return { through: message.through };
    if (typeof message.before === 'number') return { before: message.before };
    return null;
  };

  /** Claude messages the client sends without a requestId and never awaits. */
  const FIRE_AND_FORGET_CLAUDE_MESSAGES = new Set(['claude:disconnect', 'claude:user_input']);

  // Handle Claude Code (stream-json) messages. The event stream itself is
  // pushed via wsServer.broadcast({type:'claude:event'}, 'agents') from the
  // ClaudeCodeSessionManager bridge in server.ts; these handlers cover the
  // request/response control surface (connect-replay, send, interrupt).
  function handleClaudeMessage(client: ConnectedClient, message: { type: string; requestId?: number; [key: string]: any }): void {
    client.lastActivity = new Date();
    const sendResult = (type: string, data: any) => {
      send(client.id, { type, requestId: message.requestId, data } as any);
    };
    const sendError = (errorMessage: string, code: string) => {
      send(client.id, { type: 'error', error: errorMessage, message: errorMessage, code, requestId: message.requestId } as any);
    };

    // A replay read newest-first (see services/claudeSessions/replayPage): the
    // connect sends the tail, `claude:history` each page before it. A client
    // that does not ask gets the whole replay in the connect, as it always did.
    const sendHistory = (page: ReplayPage | undefined) => {
      if (!page) sendResult('claude:history:result', { success: false, error: 'Session not found' });
      else sendResult('claude:history:result', { success: true, events: page.events, earlier: page.earlier });
    };

    // The conversation from before the replay, from the CLI's transcript (see
    // services/claudeSessions/transcriptArchive). `unavailable`: there is no
    // transcript to read it from — the reader is told the rest is not on
    // screen rather than offered a read that cannot succeed.
    const sendArchive = (read: ClaudeArchiveRead | undefined) => {
      if (!read) sendResult('claude:archive:result', { success: false, error: 'Session not found' });
      else if (read.kind === 'unavailable') sendResult('claude:archive:result', { success: false, unavailable: true, error: 'The earlier conversation is not on file' });
      else sendResult('claude:archive:result', { success: true, events: read.page.events, earlier: read.page.earlier });
    };

    // The person's messages from before what the reader holds, for the chat
    // view's jump rail (services/conversationOutline): the same transcript the
    // archive reads, a few KB of it.
    const sendOutline = (cursor: TranscriptArchiveCursor | null, read: (cursor: TranscriptArchiveCursor) => Promise<ConversationOutlineRead | undefined>) => {
      if (!cursor) {
        sendResult('claude:outline:result', { success: false, error: 'An outline read needs a message or an offset to read back from' });
        return;
      }
      read(cursor).then(
        (outline) => {
          if (!outline) sendResult('claude:outline:result', { success: false, error: 'Session not found' });
          else if (outline.kind === 'unavailable') sendResult('claude:outline:result', { success: false, unavailable: true, error: 'The earlier conversation is not on file' });
          else sendResult('claude:outline:result', { success: true, entries: outline.entries });
        },
        (err: unknown) => sendResult('claude:outline:result', { success: false, error: err instanceof Error ? err.message : String(err) }),
      );
    };

    if (!client.authenticated) {
      sendError('Not authenticated', 'NOT_AUTHENTICATED');
      return;
    }
    if (!claudeCodeManager) {
      sendError('Claude Code not available', 'NOT_AVAILABLE');
      return;
    }

    const sessionId: string | undefined = message.sessionId;
    // A chat send the client named. A retry of one already delivered is
    // answered from the ledger before the session is looked up: delivering it
    // may have retired the session it was addressed to (a mirror the chat took
    // over), and the retry must hear the first delivery's answer, not "Session
    // not found" — which would read as "never sent". Only the sender knows the
    // name (a fresh UUID), so the recall reveals nothing to anyone else.
    const messageId = message.type === 'claude:send' && isClientMessageId(message.messageId) ? message.messageId : undefined;
    // `recall`: the client's probe after a lost answer — no content, just
    // "did a send by this name arrive?" — so a large picture is not uploaded
    // again to learn that it already was. `unrecorded`: none did.
    if (sessionId && messageId) {
      const earlier = sendLedger.recall(sessionId, messageId);
      if (earlier) {
        void earlier.then((outcome) => sendResult('claude:send:result', outcome));
        return;
      }
      if (message.recall === true) {
        sendResult('claude:send:result', { success: false, unrecorded: true });
        return;
      }
    }
    /** Deliver a send — once per name — and answer with how it went. */
    const answerSend = (deliver: () => SendOutcome | Promise<SendOutcome>): void => {
      const failure = (err: unknown): SendOutcome => ({ success: false, ...deliveryFailure(err) });
      const outcome = sessionId && messageId
        ? sendLedger.deliverOnce(sessionId, messageId, deliver, failure)
        : Promise.resolve().then(deliver).catch(failure);
      void outcome.then((result) => sendResult('claude:send:result', result));
    };
    // One frame vocabulary, two backends: the instance id says which coder
    // chat holds the session. Codex has no questions; those frames are
    // answered plainly below, and a Codex mirror refuses writes as a Claude
    // one does.
    const codexSession = sessionId ? codexChatManager?.getSession(sessionId) : undefined;
    const session = sessionId ? (claudeCodeManager.getSession(sessionId) ?? codexSession) : undefined;
    if (!sessionId || !session) {
      // The fire-and-forget signals (no requestId, no result) are silent on an
      // unknown session: a composer keeps signalling while a stale instance is
      // still on screen, and nothing to attribute to is not an error to report.
      // Everything else needs a live session.
      if (FIRE_AND_FORGET_CLAUDE_MESSAGES.has(message.type)) return;
      sendError('Session not found', 'SESSION_NOT_FOUND');
      return;
    }
    // Reading a conversation (connect, its history, the transcript before it, leaving it) is anyone's who may read the
    // job (a teammate with "See everyone's jobs", a reader of a shared browser job); stopping its turn is the team's;
    // everything that sends to the coder stays interact_agent (a browser job: its member's alone).
    const readsOnly = message.type === 'claude:connect' || message.type === 'claude:history' || message.type === 'claude:archive' || message.type === 'claude:outline' || message.type === 'claude:task_output' || message.type === 'claude:agent_transcript' || message.type === 'claude:disconnect';
    const stops = wsAttempt(message.type) === 'stop';
    const allowed = stops ? checkAgentPermissionToStop(client, session.agentId, 'interact_agent') : checkAgentPermission(client, session.agentId, 'interact_agent');
    if (!allowed && !(readsOnly && mayRead(client, session.agentId))) {
      sendError('Permission denied', 'PERMISSION_DENIED');
      return;
    }

    if (codexSession && codexChatManager) {
      switch (message.type) {
        case 'claude:connect': {
          const replay = codexChatManager.getReplay(sessionId, replayPageOf(message.paged));
          sendResult('claude:connect:result', {
            success: true,
            events: replay?.events ?? [],
            earlier: replay?.earlier ?? null,
            authRequired: replay?.authRequired ?? false,
            exited: replay?.exited ?? false,
            claudeSessionId: replay?.claudeSessionId,
            cwd: replay?.cwd,
            resumed: replay?.resumed ?? false,
            kind: replay?.kind ?? 'process',
            terminalId: replay?.terminalId ?? null,
            settings: replay?.settings ?? null,
            coder: 'codex',
          });
          return;
        }
        case 'claude:send': {
          let content: string | ClaudeUserContentBlock[] | null = null;
          if (Array.isArray(message.content)) {
            content = sanitizeUserContent(message.content);
            if (!content) {
              sendResult('claude:send:result', { success: false, error: 'Unsupported message content' });
              return;
            }
          } else if (typeof message.text === 'string' && message.text.trim()) {
            content = message.text;
          }
          if (!content) {
            sendResult('claude:send:result', { success: false, error: 'Empty message' });
            return;
          }
          const text = content;
          answerSend(() => {
            const ok = codexChatManager.write(sessionId, text, { messageId });
            const backingJobId = ok ? jobBehindCodexSession(codexSession) : null;
            if (backingJobId) jobActivityMonitor?.onUserInput(backingJobId, 'chat');
            return { success: ok, delivered: 'process' };
          });
          return;
        }
        case 'claude:user_input': {
          const backingJobId = jobBehindCodexSession(codexSession);
          if (backingJobId) jobActivityMonitor?.onUserInput(backingJobId, 'chat');
          return;
        }
        case 'claude:history':
          sendHistory(codexChatManager.getHistory(sessionId, ...historyPageOf(message.before)));
          return;
        case 'claude:archive': {
          const cursor = archiveCursorOf(message as { anchor?: unknown; through?: unknown; before?: unknown });
          if (!cursor) {
            sendResult('claude:archive:result', { success: false, error: 'An archive read needs a message or an offset to read back from' });
            return;
          }
          // The thread before what the session holds, from its rollout (CodexChatSessionManager.getArchive).
          sendArchive(codexChatManager.getArchive(sessionId, cursor, ARCHIVE_PAGE_BYTES));
          return;
        }
        case 'claude:outline':
          sendOutline(archiveCursorOf(message as { anchor?: unknown; through?: unknown; before?: unknown }), (cursor) => codexChatManager.getOutline(sessionId, cursor));
          return;
        case 'claude:answer': {
          // Codex blocks a turn on an ask — a question, or an approval (may this command run, this patch be
          // applied): the frame's forms are in codexAnswerFrame.ts.
          if (codexSession.kind === 'mirror') {
            sendResult('claude:answer:result', { success: false, error: 'This conversation is driven by a terminal' });
            return;
          }
          const ok = answerCodexAsk(codexChatManager, sessionId, message);
          sendResult('claude:answer:result', { success: ok, ...(ok ? {} : { error: 'That question is no longer open' }) });
          return;
        }
        // Codex's settings are live (every turn states them): the sandbox
        // mode rides in the permission-mode frame, the model and effort in
        // their own. The manager validates against the CLI's own vocabulary.
        case 'claude:set_permission_mode':
          codexChatManager
            .setPermissionMode(sessionId, typeof message.mode === 'string' ? message.mode : '')
            .then((settings) => sendResult('claude:set_permission_mode:result', { success: true, settings }))
            .catch((err: Error) => sendResult('claude:set_permission_mode:result', { success: false, error: err.message }));
          return;
        case 'claude:set_model':
          codexChatManager
            .setModel(sessionId, typeof message.model === 'string' ? message.model.trim() : '')
            .then((settings) => sendResult('claude:set_model:result', { success: true, settings }))
            .catch((err: Error) => sendResult('claude:set_model:result', { success: false, error: err.message }));
          return;
        case 'claude:set_effort':
          codexChatManager
            .setEffort(sessionId, typeof message.effort === 'string' ? message.effort : '')
            .then((settings) => sendResult('claude:set_effort:result', { success: true, settings }))
            .catch((err: Error) => sendResult('claude:set_effort:result', { success: false, error: err.message }));
          return;
        case 'claude:interrupt':
          sendResult('claude:interrupt:result', { success: codexChatManager.interrupt(sessionId) });
          return;
        case 'claude:withdraw':
          sendResult('claude:withdraw:result', {
            success: true,
            withdrawn: typeof message.uuid === 'string' && !!message.uuid && codexChatManager.withdraw(sessionId, message.uuid),
          });
          return;
        case 'claude:recheck_sign_in':
          sendResult('claude:recheck_sign_in:result', { success: codexChatManager.recheckSignIn(sessionId) });
          return;
        case 'claude:retry_held':
          // "Retry now" on the capacity card: the turn the RunHQ pool refused for want of room.
          sendResult('claude:retry_held:result', codexChatManager.retryUsageHeld(sessionId)
            ? { success: true }
            : { success: false, error: 'Nothing to send again — type a message to carry on.' });
          return;
        case 'claude:task_output':
          sendResult('claude:task_output:result', { success: false, error: 'Codex does not run background tasks' });
          return;
        case 'claude:agent_transcript':
          sendResult('claude:agent_transcript:result', { success: false, error: 'Codex does not run background tasks' });
          return;
        case 'claude:stop_task':
          sendResult('claude:stop_task:result', { success: false, error: 'Codex does not run background tasks' });
          return;
        // `codex exec` runs no slash commands and has no file index to ask.
        case 'claude:commands':
          sendResult('claude:commands:result', { success: true, commands: [] });
          return;
        case 'claude:file_suggestions':
          sendResult('claude:file_suggestions:result', { success: false, error: 'Codex has no file suggestions' });
          return;
        case 'claude:disconnect':
          return;
        default:
          sendError(`Unknown claude message: ${message.type}`, 'UNKNOWN_MESSAGE');
          return;
      }
    }

    switch (message.type) {
      case 'claude:connect': {
        const replay = claudeCodeManager.getReplay(sessionId, replayPageOf(message.paged));
        sendResult('claude:connect:result', {
          success: true,
          events: replay?.events ?? [],
          // Set when the client asked for the newest page first: the rest is
          // read with `claude:history`, from this sequence back.
          earlier: replay?.earlier ?? null,
          authRequired: replay?.authRequired ?? false,
          exited: replay?.exited ?? false,
          // The conversation identity travels with the connect reply so a
          // client that missed the `runhq:session` event (replay trimmed, late
          // join) can still offer the terminal handoff.
          claudeSessionId: replay?.claudeSessionId,
          cwd: replay?.cwd,
          resumed: replay?.resumed ?? false,
          // A mirror has no composer: the conversation's writer is a terminal.
          kind: replay?.kind ?? 'process',
          terminalId: replay?.terminalId ?? null,
          settings: replay?.settings ?? null,
          // Rewind / fork / side question: what this process can do about its past.
          capabilities: replay?.capabilities ?? null,
          coder: 'claude',
        });
        break;
      }
      case 'claude:history':
        sendHistory(claudeCodeManager.getHistory(sessionId, ...historyPageOf(message.before)));
        break;
      case 'claude:archive': {
        const cursor = archiveCursorOf(message as { anchor?: unknown; through?: unknown; before?: unknown });
        if (!cursor) {
          sendResult('claude:archive:result', { success: false, error: 'An archive read needs a message or an offset to read back from' });
          break;
        }
        sendArchive(claudeCodeManager.getArchive(sessionId, cursor, ARCHIVE_PAGE_BYTES));
        break;
      }
      case 'claude:outline':
        sendOutline(archiveCursorOf(message as { anchor?: unknown; through?: unknown; before?: unknown }), (cursor) => claudeCodeManager.getOutline(sessionId, cursor));
        break;
      case 'claude:send': {
        // Either plain text, or the blocks the composer builds (text + base64
        // images — the shape the CLI accepts as a user turn).
        let content: string | ClaudeUserContentBlock[] | null = null;
        if (Array.isArray(message.content)) {
          content = sanitizeUserContent(message.content);
          if (!content) {
            sendResult('claude:send:result', { success: false, error: 'Unsupported message content' });
            break;
          }
          if (!content.some((b) => (b.type === 'text' && b.text.trim()) || b.type === 'image')) content = null;
        } else if (typeof message.text === 'string' && message.text.trim()) {
          content = message.text;
        }
        if (!content) {
          sendResult('claude:send:result', { success: false, error: 'Empty message' });
          break;
        }
        // A mirror has no process of its own: its conversation is being driven
        // by a `claude` in a terminal. The message is typed into that coder
        // (never destructive — a turn in flight queues it), or, when nothing
        // holds it there any more, the chat takes the conversation over and
        // the message goes to the process it just started. Either way the
        // person only typed. See services/claudeSessions/terminalChatDelivery.
        if (session.kind === 'mirror') {
          const deliveryDeps = terminalDeliveryDeps();
          if (!deliveryDeps) {
            sendResult('claude:send:result', { success: false, error: 'Claude Code not available' });
            break;
          }
          const typed = content;
          answerSend(async () => ({
            success: true,
            ...(await sendToTerminalConversation(deliveryDeps, { agentId: session.agentId, instanceId: sessionId, content: typed, messageId })),
          }));
          break;
        }
        const text = content;
        answerSend(() => {
          const ok = claudeCodeManager.write(sessionId, text, { messageId });
          // Into a job's chat, this is the person engaging with the job — what
          // a keystroke into its terminal is for a terminal coder.
          const backingJobId = ok ? jobBehindClaudeSession(session) : null;
          if (backingJobId) jobActivityMonitor?.onUserInput(backingJobId, 'chat');
          return { success: ok };
        });
        break;
      }
      case 'claude:user_input': {
        // The person is TYPING into the chat composer — the keystroke, before
        // any send. A terminal coder shows "working" from the first key
        // (`terminal:user_input`, from xterm.onKey); this is the same signal
        // for the chat surface, so a job does not sit on the needs_help icon
        // while its person is mid-sentence. Fire-and-forget on the client's
        // side: no result, and nothing to attribute to is not an error.
        const backingJobId = jobBehindClaudeSession(session);
        if (backingJobId) jobActivityMonitor?.onUserInput(backingJobId, 'chat');
        break;
      }
      case 'claude:answer': {
        // Answering the CLI's interactive question. Not a message: the turn is
        // blocked on a `can_use_tool` control request and only a
        // `control_response` unblocks it (see claudeSessions/questionAsk.ts).
        if (session.kind === 'mirror') {
          sendResult('claude:answer:result', { success: false, error: 'This conversation is driven by a terminal' });
          break;
        }
        const toolUseId = typeof message.toolUseId === 'string' && message.toolUseId ? message.toolUseId : null;
        if (message.dismiss === true) {
          sendResult('claude:answer:result', { success: claudeCodeManager.answerAsk(sessionId, toolUseId, 'dismiss') });
          break;
        }
        const answers = sanitizeQuestionAnswers(message.answers);
        const response = typeof message.response === 'string' ? message.response : undefined;
        const ok = claudeCodeManager.answerAsk(sessionId, toolUseId, { answers, response });
        sendResult('claude:answer:result', { success: ok, ...(ok ? {} : { error: 'That question is no longer open' }) });
        break;
      }
      case 'claude:approve': {
        // Answering a permission ask the CLI holds a turn on (a tool call the
        // mode does not allow by itself): allow it, allow it always (the CLI's
        // own suggested rule), or refuse it — with what to do instead, when
        // the person typed it. See claudeSessions/toolApproval.ts.
        if (session.kind === 'mirror') {
          sendResult('claude:approve:result', { success: false, error: 'This conversation is driven by a terminal' });
          break;
        }
        if (!isClaudeApprovalDecision(message.decision)) {
          sendResult('claude:approve:result', { success: false, error: 'Unknown decision' });
          break;
        }
        const toolUseId = typeof message.toolUseId === 'string' && message.toolUseId ? message.toolUseId : null;
        const feedback = typeof message.feedback === 'string' ? message.feedback.slice(0, 8_000) : undefined;
        const answered = claudeCodeManager.answerApproval(sessionId, toolUseId, message.decision, feedback);
        sendResult('claude:approve:result', answered.ok ? { success: true } : { success: false, error: answered.error });
        break;
      }
      case 'claude:rewind': {
        // Back to before one of the person's messages: the code, the
        // conversation, or both (a dry run says what the code half changes).
        // The conversation half ends this process; the pane relaunches the
        // conversation, which continues from the point.
        if (session.kind === 'mirror') {
          sendResult('claude:rewind:result', { success: false, error: 'Take the conversation over to rewind it' });
          break;
        }
        if (typeof message.userMessageId !== 'string' || !message.userMessageId || !isClaudeRewindRestore(message.restore)) {
          sendResult('claude:rewind:result', { success: false, error: 'A rewind needs a message and what to restore' });
          break;
        }
        claudeCodeManager
          .rewind(sessionId, { userMessageId: message.userMessageId, restore: message.restore, dryRun: message.dryRun === true })
          .then((outcome) => sendResult('claude:rewind:result', { success: true, ...outcome }))
          .catch((err: Error) => sendResult('claude:rewind:result', {
            success: false,
            error: err instanceof ClaudeBranchError || err instanceof ClaudeControlError ? err.message : `Could not rewind: ${err.message}`,
          }));
        break;
      }
      case 'claude:fork': {
        // A new conversation from this one — the whole of it, or up to just
        // before one of the person's messages. The answer is the new
        // conversation's id; the pane opens it like any other.
        const userMessageId = typeof message.userMessageId === 'string' && message.userMessageId ? message.userMessageId : undefined;
        try {
          sendResult('claude:fork:result', { success: true, ...claudeCodeManager.prepareFork(sessionId, { userMessageId }) });
        } catch (err) {
          sendResult('claude:fork:result', { success: false, error: err instanceof ClaudeBranchError ? err.message : `Could not fork: ${(err as Error).message}` });
        }
        break;
      }
      case 'claude:side_open': {
        // A side question beside this conversation (the terminal's /btw): a
        // throwaway fork the side panel writes to and closes.
        try {
          sendResult('claude:side_open:result', { success: true, instanceId: claudeCodeManager.openSide(sessionId) });
        } catch (err) {
          sendResult('claude:side_open:result', { success: false, error: err instanceof ClaudeBranchError ? err.message : `Could not open a side question: ${(err as Error).message}` });
        }
        break;
      }
      case 'claude:side_close': {
        // Only a side question: a conversation is closed with its pane.
        void claudeCodeManager.closeSide(sessionId).then((closed) => sendResult(
          'claude:side_close:result',
          closed ? { success: true } : { success: false, error: 'Not a side question' },
        ));
        break;
      }
      case 'claude:set_permission_mode': {
        // The list mirrors `claude --help`; the CLI's own answer decides.
        if (!isClaudePermissionMode(message.mode)) {
          sendResult('claude:set_permission_mode:result', { success: false, error: 'Unknown permission mode' });
          break;
        }
        claudeCodeManager
          .setPermissionMode(sessionId, message.mode)
          .then((settings) => sendResult('claude:set_permission_mode:result', { success: true, settings }))
          .catch((err: Error) => sendResult('claude:set_permission_mode:result', { success: false, error: err.message }));
        break;
      }
      case 'claude:set_model': {
        const model = typeof message.model === 'string' ? message.model.trim() : '';
        if (!model || model.length > 100) {
          sendResult('claude:set_model:result', { success: false, error: 'Invalid model' });
          break;
        }
        claudeCodeManager
          .setModel(sessionId, model)
          .then((settings) => sendResult('claude:set_model:result', { success: true, settings }))
          .catch((err: Error) => sendResult('claude:set_model:result', { success: false, error: err.message }));
        break;
      }
      case 'claude:set_effort': {
        // Claude's effort is a spawn-time flag; the client re-attaches with it
        // (`onRestartWith`). Only Codex changes it in place.
        sendResult('claude:set_effort:result', { success: false, error: 'Effort is set when Claude starts; re-attach to change it' });
        break;
      }
      case 'claude:interrupt': {
        // Same split as send: a mirror stops the turn the way a person at that
        // terminal would — ESC into the TUI, which cancels the step and leaves
        // the conversation (and the process) alive.
        if (session.kind === 'mirror') {
          const deliveryDeps = terminalDeliveryDeps();
          const stopped = deliveryDeps
            ? interruptTerminalConversation(deliveryDeps, { agentId: session.agentId, instanceId: sessionId })
            : false;
          sendResult('claude:interrupt:result', { success: stopped });
          break;
        }
        const ok = claudeCodeManager.interrupt(sessionId);
        sendResult('claude:interrupt:result', { success: ok });
        break;
      }
      case 'claude:commands': {
        // The composer's `/` menu: what this CLI can run, with descriptions.
        sendResult('claude:commands:result', { success: true, commands: claudeCodeManager.slashCommands(sessionId) ?? [] });
        break;
      }
      case 'claude:file_suggestions': {
        // The composer's `@` menu, from the CLI's own file index. A mirror's
        // composer is closed; its terminal's TUI completes `@` itself.
        if (session.kind === 'mirror') {
          sendResult('claude:file_suggestions:result', { success: false, error: 'This conversation is driven by a terminal' });
          break;
        }
        claudeCodeManager
          .fileSuggestions(sessionId, typeof message.query === 'string' ? message.query : '')
          .then((paths) => sendResult('claude:file_suggestions:result', { success: true, paths }))
          .catch((err: Error) => sendResult('claude:file_suggestions:result', { success: false, error: err.message }));
        break;
      }
      case 'claude:withdraw': {
        // Taking a queued message back into the composer. A mirror's queue is
        // the terminal TUI's own, which only that TUI can edit.
        if (session.kind === 'mirror') {
          sendResult('claude:withdraw:result', { success: false, error: 'This conversation is driven by a terminal' });
          break;
        }
        if (typeof message.uuid !== 'string' || !message.uuid) {
          sendResult('claude:withdraw:result', { success: false, error: 'Missing message id' });
          break;
        }
        claudeCodeManager
          .withdraw(sessionId, message.uuid)
          .then((withdrawn) => sendResult('claude:withdraw:result', { success: true, withdrawn }))
          .catch((err: Error) => sendResult('claude:withdraw:result', { success: false, error: err.message }));
        break;
      }
      case 'claude:retry_held': {
        // "Retry now" on the usage-limit card: send again what the session
        // holds for a limit (ClaudeCodeSessionManager.retryHeld). Same gate as
        // a send — it is the person's own refused message going out again.
        if (session.kind === 'mirror') {
          sendResult('claude:retry_held:result', { success: false, error: 'This conversation is driven by a terminal' });
          break;
        }
        sendResult('claude:retry_held:result', { success: claudeCodeManager.retryHeld(sessionId) });
        break;
      }
      case 'claude:task_output':
      case 'claude:stop_task': {
        // A background shell's output tail, and stopping one background task
        // (ClaudeCodeSessionManager.taskOutput / stopTask). Both are control
        // requests to the process; a mirror's tasks belong to its terminal.
        const resultType = `${message.type}:result`;
        if (session.kind === 'mirror') {
          sendResult(resultType, { success: false, error: 'This conversation is driven by a terminal' });
          break;
        }
        const taskId = typeof message.taskId === 'string' && message.taskId.length <= 200 ? message.taskId : '';
        if (!taskId) {
          sendResult(resultType, { success: false, error: 'Missing task id' });
          break;
        }
        const done = message.type === 'claude:task_output'
          ? claudeCodeManager.taskOutput(sessionId, taskId).then((output) => sendResult(resultType, { success: true, ...output }))
          : claudeCodeManager.stopTask(sessionId, taskId).then(() => sendResult(resultType, { success: true }));
        done.catch((err: Error) => sendResult(resultType, { success: false, error: err.message }));
        break;
      }
      case 'claude:agent_transcript': {
        // A subagent's own conversation, read from its transcript
        // (ClaudeCodeSessionManager.getAgentTranscript): the newest page, or
        // what it did since \`after\`. A file read — a mirror's agents and an
        // ended agent's work are as readable as a running process's.
        const agentId = typeof message.agentId === 'string' ? message.agentId : '';
        if (!isValidAgentId(agentId)) {
          sendResult('claude:agent_transcript:result', { success: false, error: 'Missing agent id' });
          break;
        }
        const after = typeof message.after === 'number' ? message.after : null;
        try {
          const read = claudeCodeManager.getAgentTranscript(sessionId, agentId, after);
          if (!read) sendResult('claude:agent_transcript:result', { success: false, error: 'Session not found' });
          else if (read.kind === 'unavailable') sendResult('claude:agent_transcript:result', { success: false, unavailable: true, error: 'This conversation is not on file' });
          else sendResult('claude:agent_transcript:result', { success: true, ...read.read });
        } catch (err) {
          sendResult('claude:agent_transcript:result', { success: false, error: err instanceof Error ? err.message : String(err) });
        }
        break;
      }
      case 'claude:recheck_sign_in': {
        // A Claude process that met the sign-in gate is restarted by the pane
        // instead (its refused message is re-sent by the process that resumes).
        sendResult('claude:recheck_sign_in:result', { success: false, error: 'Claude re-checks its sign-in by restarting' });
        break;
      }
      case 'claude:disconnect': {
        // Client stopped viewing. Broadcast is subscription-based, so there is
        // no per-client bookkeeping to undo; accept silently.
        break;
      }
      default: {
        sendError(`Unknown claude message: ${message.type}`, 'UNKNOWN_MESSAGE');
      }
    }
  }

  // Handle terminal messages separately (not in ClientMessage type)
  async function handleTerminalMessage(client: ConnectedClient, message: { type: string; requestId?: number; [key: string]: any }): Promise<void> {
    client.lastActivity = new Date();

    const sendResult = (type: string, data: any) => {
      send(client.id, { type, requestId: message.requestId, data } as any);
    };

    const sendError = (errorMessage: string, code: string) => {
      // Include both 'error' and 'message' for client compatibility
      send(client.id, { type: 'error', error: errorMessage, message: errorMessage, code, requestId: message.requestId } as any);
    };

    switch (message.type) {
      case 'terminal:create': {
        if (!client.authenticated) {
          sendError('Not authenticated', 'NOT_AUTHENTICATED');
          return;
        }
        if (!terminalManager) {
          sendError('Terminal not available', 'NOT_AVAILABLE');
          return;
        }

        const agentId = message.agentId;
        if (!checkAgentPermission(client, agentId, 'interact_agent')) {
          sendError('Permission denied', 'PERMISSION_DENIED');
          return;
        }

        try {
          // What this agent's terminals run (a private job: only what it was created with — services/agentLaunch.ts).
          const launch = resolveAgentLaunch(agentId, { channelService, jobService, projectService, jobPrivacy: deps.privacy?.launchOf ? { launchOf: deps.privacy.launchOf.bind(deps.privacy) } : null });
          const { project, agentConfig, slotMode } = launch;
          const activeJob = launch.backingJob ?? undefined;
          const defaultCwd = message.cwd || project?.startingFolder || agentConfig?.startingFolder || undefined;

          const shouldReconcile = message.reconcile === true || message.ensureOne === true;

          if (shouldReconcile) {
            // A project workspace's terminal definitions live in project.tabs
            // (post preview->tabs migration), NOT in the files-channel owner's
            // agentConfig (which is empty). Prefer the project's tab terminals;
            // fall back to the channel-backed previewStartCommands path for
            // legacy preview channels. tab.id is preserved as the commandId so
            // the client's tab->session binding (session.commandId === tab.id)
            // matches. Mirror of the HTTP /instances reconcile fix — the client
            // uses THIS WebSocket path, so the fix must live here too.
            // In slot mode the preview slot owns these processes and already
            // runs them. Spawn NOTHING here — including the legacy fallbacks,
            // which an empty tab list would otherwise unlock and which would
            // start a second dev stack outside the slot just the same.
            const commandsToSpawn = launch.reconcileCommands;

            // No commands configured — ensureOne returns any existing terminal
            // or creates one blank session with no startup command.
            if (commandsToSpawn.length === 0) {
              // Slot mode reuses an existing terminal rather than creating a
              // fresh blank one on every reconcile.
              if (message.ensureOne || slotMode) {
                const existing = terminalManager.getSessionsForAgent(agentId);
                if (existing.length > 0) {
                  console.log(`[WS] terminal:create ensureOne — returning existing ${existing[0].id}`);
                  sendResult('terminal:created', { sessionId: existing[0].id, agentId });
                  return;
                }
              }
              const sessionId = terminalManager.createSession(agentId, {
                cwd: defaultCwd,
                cols: message.cols,
                rows: message.rows,
                jobId: activeJob?.id,
                source: 'ws:terminal-create',
              });
              const session = terminalManager.getSession(sessionId);
              const instance = {
                instanceId: sessionId,
                modalityType: 'terminal',
                label: session?.label ?? 'terminal_unknown',
                commandId: undefined as string | undefined,
                createdAt: session?.createdAt || Date.now(),
                lastActivityAt: session?.lastActivityAt || Date.now(),
                state: { cwd: session?.cwd || '~' },
              };
              eventBus?.emit('instance:created', agentId, instance);
              sendResult('terminal:created', { sessionId, agentId });
              return;
            }

            // Commands to spawn (preview array OR synthesized legacy).
            const existingAll = terminalManager.getSessionsForAgent(agentId);
            const byCommandId = new Map<string, string>();
            for (const s of existingAll) {
              if (s.commandId) byCommandId.set(s.commandId, s.id);
            }

            const createdIds: string[] = [];
            for (const cmd of commandsToSpawn) {
              if (byCommandId.has(cmd.id)) continue;
              const sessionId = terminalManager.createSession(agentId, {
                cwd: defaultCwd,
                cols: message.cols,
                rows: message.rows,
                jobId: activeJob?.id,
                source: 'ws:terminal-create',
                label: cmd.name,
                commandId: cmd.id,
              });
              setTimeout(() => {
                if (!terminalManager.hasSession(sessionId)) return;
                terminalManager.write(sessionId, cmd.command.replace(/\r?\n/g, '\r') + '\r');
              }, 500);
              const session = terminalManager.getSession(sessionId);
              const instance = {
                instanceId: sessionId,
                modalityType: 'terminal',
                label: session?.label ?? cmd.name ?? 'terminal_unknown',
                commandId: cmd.id,
                createdAt: session?.createdAt || Date.now(),
                lastActivityAt: session?.lastActivityAt || Date.now(),
                state: { cwd: session?.cwd || '~' },
              };
              eventBus?.emit('instance:created', agentId, instance);
              createdIds.push(sessionId);
            }

            const primarySessionId = byCommandId.get(commandsToSpawn[0].id) ?? createdIds[0];
            sendResult('terminal:created', { sessionId: primarySessionId, agentId });
            return;
          }

          // Non-reconcile path: single blank terminal, no startup command.
          // Used by the "+" button in the BrowserView tab bar.
          const sessionId = terminalManager.createSession(agentId, {
            cwd: defaultCwd,
            cols: message.cols,
            rows: message.rows,
            jobId: activeJob?.id,
            source: 'ws:terminal-create',
          });

          const session = terminalManager.getSession(sessionId);
          console.log(`[WS] terminal:create (blank) created ${sessionId}, total sessions: ${terminalManager.getSessionCount()}`);

          const instance = {
            instanceId: sessionId,
            modalityType: 'terminal',
            label: session?.label ?? 'terminal_unknown',
            commandId: undefined as string | undefined,
            createdAt: Date.now(),
            lastActivityAt: Date.now(),
            state: { cwd: session?.cwd || '~' },
          };
          eventBus?.emit('instance:created', agentId, instance);
          sendResult('terminal:created', { sessionId, agentId });
        } catch (error) {
          console.error(`[WS] terminal:create failed:`, error);
          sendError(`Failed to create terminal: ${error instanceof Error ? error.message : String(error)}`, 'CREATE_FAILED');
        }
        break;
      }

      case 'terminal:connect': {
        if (!client.authenticated) {
          sendError('Not authenticated', 'NOT_AUTHENTICATED');
          return;
        }
        if (!terminalManager) {
          sendError('Terminal not available', 'NOT_AVAILABLE');
          return;
        }

        const sessionId = message.sessionId;
        console.log(`[WS] terminal:connect for ${sessionId}, total sessions: ${terminalManager.getSessionCount()}`);
        const session = terminalManager.getSession(sessionId);

        if (!session) {
          console.log(`[WS] terminal:connect FAILED - session ${sessionId} not found`);
          sendResult('terminal:connect:result', { success: false, error: 'Session not found' });
          return;
        }
        // A teammate reading a private job its member shared watches its output, and nothing more: not a viewer that
        // sizes the PTY (the smallest viewer wins), never one that types (terminal:write stays interact_agent).
        const access = authorizeTerminal(client, session, 'read');
        if (!access.ok) {
          sendError('Permission denied', 'PERMISSION_DENIED');
          return;
        }
        const readOnly = access.readOnly;

        // Register this client as a viewer of this terminal session, at the
        // size it sent with the connect (or the PTY's, for a client that has
        // not measured itself yet).
        if (!readOnly) {
          if (!terminalClientDims.has(sessionId)) {
            terminalClientDims.set(sessionId, new Map());
          }
          const viewerCols = Number.isInteger(message.cols) && message.cols > 0 ? message.cols : session.cols;
          const viewerRows = Number.isInteger(message.rows) && message.rows > 0 ? message.rows : session.rows;
          terminalClientDims.get(sessionId)!.set(client.id, { cols: viewerCols, rows: viewerRows });
        }

        // The current screen, not the raw byte history — at the PTY's size as
        // it is now, which is exact (the model reflowed through a resize is
        // not: the serializer's wrapped-row trick strays on ~3% of reflowed
        // scrollback rows, measured). Delivered inside the callback so no
        // output batch can slip out between the snapshot and the client
        // receiving it (see getScreenSnapshot's contract).
        const state = terminalManager.getState(sessionId);
        const delivered = await terminalManager.getScreenSnapshot(sessionId, (snapshot) => {
          sendResult('terminal:connect:result', {
            success: true,
            outputBuffer: snapshot.data,
            state,
            cols: snapshot.cols,
            rows: snapshot.rows,
            // Every PTY size change from here on reaches this viewer as
            // `terminal:resized`, in the output stream — whoever caused it,
            // however many viewers there are — so the client sizes its xterm
            // from the snapshot and those alone. (Older servers announced only
            // when several viewers shared the PTY; their clients sized locally.)
            announcesResize: true,
          });
        });
        if (!delivered) {
          sendResult('terminal:connect:result', { success: false, error: 'Session not found' });
          break;
        }

        // Then size the PTY for its viewers (the smallest wins) in the same
        // exchange — no second round trip from the client. Every viewer,
        // this one included, follows through `terminal:resized`: it writes
        // the snapshot at the size above and reflows on that event, exactly
        // as it does when another viewer resizes the PTY.
        const sharedDims = getSharedTerminalDims(sessionId);
        if (sharedDims && (sharedDims.cols !== session.cols || sharedDims.rows !== session.rows)) {
          terminalManager.resize(sessionId, sharedDims.cols, sharedDims.rows);
        }
        break;
      }

      case 'terminal:write': {
        if (!client.authenticated) {
          sendError('Not authenticated', 'NOT_AUTHENTICATED');
          return;
        }
        if (!terminalManager) {
          sendError('Terminal not available', 'NOT_AVAILABLE');
          return;
        }

        const sessionId = message.sessionId;
        const writeSession = terminalManager.getSession(sessionId);
        if (writeSession && !authorizeTerminal(client, writeSession, 'type').ok) {
          sendError('Permission denied', 'PERMISSION_DENIED');
          return;
        }
        const data = message.data;
        const success = terminalManager.write(sessionId, data);

        // NOTE: terminal:write is a unified byte pipe to the PTY. It carries
        // BOTH real user keystrokes AND xterm-generated auto-responses to PTY
        // queries (cursor position \x1b[r;cR, focus reports \x1b[I/\x1b[O,
        // mouse reports, …). The two are indistinguishable from the server's
        // side by inspecting bytes, and any allow-list filter regresses every
        // time xterm or a shell prompt adds a new query. So we DO NOT infer
        // user engagement from terminal:write. Real user keystrokes/paste are
        // signalled by the client via the explicit `terminal:user_input`
        // message — see that handler below.

        if (message.requestId) {
          sendResult('terminal:write:result', { success });
        }
        break;
      }

      case 'terminal:user_input': {
        // Explicit "real user keystroke or paste happened" signal from the
        // client. Sent on xterm's onKey() events and from the explicit paste
        // handlers (which the client knows are user-initiated). This is the
        // ONLY input path that flips a sticky needs_help/completed/idle job
        // back to working — the volume gate in evaluateJob handles non-
        // keystroke activity (streaming, dev server logs, etc.) and would
        // never trigger on a single keystroke's echo bytes.
        if (!client.authenticated) {
          sendError('Not authenticated', 'NOT_AUTHENTICATED');
          return;
        }
        if (!terminalManager || !jobActivityMonitor) {
          // No-op: nothing to attribute to. Don't error — this is best-effort
          // status nudging; the user's actual keystrokes still reach the PTY
          // through terminal:write regardless of this signal.
          return;
        }
        const session = terminalManager.getSession(message.sessionId);
        if (!session) return;
        if (!authorizeTerminal(client, session, 'type').ok) {
          sendError('Permission denied', 'PERMISSION_DENIED');
          return;
        }
        if (session.jobId) {
          jobActivityMonitor.onUserInput(session.jobId, 'terminal');
        }
        break;
      }

      case 'terminal:resize': {
        if (!client.authenticated) {
          sendError('Not authenticated', 'NOT_AUTHENTICATED');
          return;
        }
        if (!terminalManager) {
          sendError('Terminal not available', 'NOT_AVAILABLE');
          return;
        }

        const sessionId = message.sessionId;
        const resizeSession = terminalManager.getSession(sessionId);
        if (resizeSession && !authorizeTerminal(client, resizeSession, 'act').ok) {
          sendError('Permission denied', 'PERMISSION_DENIED');
          return;
        }
        const cols = message.cols;
        const rows = message.rows;

        // Update this client's dimensions for the session
        if (!terminalClientDims.has(sessionId)) {
          terminalClientDims.set(sessionId, new Map());
        }
        terminalClientDims.get(sessionId)!.set(client.id, { cols, rows });

        // Resize PTY to the min dimensions across all connected clients
        const sharedDims = getSharedTerminalDims(sessionId);
        const effectiveCols = sharedDims ? sharedDims.cols : cols;
        const effectiveRows = sharedDims ? sharedDims.rows : rows;
        // A change reaches every viewer, this one included, as `terminal:resized`.
        const success = terminalManager.resize(sessionId, effectiveCols, effectiveRows);

        if (message.requestId) {
          sendResult('terminal:resize:result', { success });
        }
        break;
      }

      case 'terminal:disconnect': {
        // Client stopped viewing this terminal (tab switch, unmount, etc.)
        // Remove their dimension entry so stale dims don't constrain the min for other viewers.
        if (!client.authenticated || !terminalManager) break;

        const disconnectSessionId = message.sessionId;
        const dims = terminalClientDims.get(disconnectSessionId);
        if (dims && dims.has(client.id)) {
          dims.delete(client.id);
          if (dims.size === 0) {
            terminalClientDims.delete(disconnectSessionId);
          } else {
            // Recalculate shared dims with remaining clients
            const sharedDims = getSharedTerminalDims(disconnectSessionId);
            if (sharedDims) terminalManager.resize(disconnectSessionId, sharedDims.cols, sharedDims.rows);
          }
        }
        break;
      }

      case 'terminal:close': {
        if (!client.authenticated) {
          sendError('Not authenticated', 'NOT_AUTHENTICATED');
          return;
        }
        if (!terminalManager) {
          return;
        }

        const sessionId = message.sessionId;
        const closeSession = terminalManager.getSession(sessionId);
        if (closeSession && !authorizeTerminal(client, closeSession, 'act').ok) {
          sendError('Permission denied', 'PERMISSION_DENIED');
          return;
        }
        terminalManager.close(sessionId);
        terminalClientDims.delete(sessionId);

        if (message.requestId) {
          sendResult('terminal:close:result', { success: true });
        }
        break;
      }

      case 'terminal:uploadImage': {
        console.log('[WS] terminal:uploadImage handler called, checking auth...');
        if (!client.authenticated) {
          console.log('[WS] terminal:uploadImage: NOT AUTHENTICATED');
          sendError('Not authenticated', 'NOT_AUTHENTICATED');
          return;
        }
        if (!terminalManager) {
          console.log('[WS] terminal:uploadImage: NO TERMINAL MANAGER');
          sendError('Terminal not available', 'NOT_AVAILABLE');
          return;
        }
        if (!fileService) {
          console.log('[WS] terminal:uploadImage: NO FILE SERVICE');
          sendError('File service not available', 'NOT_AVAILABLE');
          return;
        }
        console.log('[WS] terminal:uploadImage: all checks passed, processing...');

        const sessionId = message.sessionId;
        const imageData = message.imageData; // base64 encoded
        const mimeType = message.mimeType || 'image/png';

        // Get the agent ID from the terminal session
        const session = terminalManager.getSession(sessionId);
        if (!session) {
          sendResult('terminal:uploadImage:result', { success: false, error: 'Session not found' });
          return;
        }
        if (!authorizeTerminal(client, session, 'type').ok) {
          sendError('Permission denied', 'PERMISSION_DENIED');
          return;
        }

        try {
          // Generate a unique filename based on timestamp
          const ext = mimeType === 'image/jpeg' ? 'jpg' : 'png';
          const filename = `pasted-image-${Date.now()}.${ext}`;
          const filePath = `uploads/${filename}`;

          // Write the image to the agent's server
          const absolutePath = await fileService.writeBinaryFile(session.agentId, filePath, imageData);

          console.log(`[WS] Uploaded image for terminal ${sessionId} -> ${absolutePath}`);
          sendResult('terminal:uploadImage:result', { success: true, path: absolutePath });
        } catch (error) {
          console.error(`[WS] terminal:uploadImage failed:`, error);
          sendResult('terminal:uploadImage:result', {
            success: false,
            error: error instanceof Error ? error.message : String(error)
          });
        }
        break;
      }

      default:
        sendError('Unknown terminal message type', 'UNKNOWN_TYPE');
    }
  }

  /**
   * The WebSocket side of the deny-by-default rule (http/privacyGuard.ts): every id a frame carries under a known key
   * (its fields and a few levels in), and any private job's id in its text outside its words (WS_PRIVACY `prose`), is
   * resolved to the browser jobs it may be, and the frame is refused unless the client's member may do what the frame
   * is (WS_ATTEMPTS: read, stop, or act — a refused act is reported) to each — or its handler is registered as deciding
   * those ids itself (WS_PRIVACY `owns`).
   */
  function framePrivacyRefusal(client: ConnectedClient, frame: { type: string; [key: string]: unknown }): string | null {
    const p = deps.privacy;
    if (!p?.hasPrivateJobs?.() || !p.canAct || !p.privateJobOf) return null;
    // The shared handlers' class, or the edition's for a type it handles itself.
    const privacyClass = Object.hasOwn(WS_PRIVACY, frame.type) ? WS_PRIVACY[frame.type] : editionPrivacyOf(deps.editionMessages, frame.type);
    const owns = ownedKinds(privacyClass);
    if (owns === 'all') return null;
    const door = wsAttempt(frame.type);
    const guard = {
      hasPrivateJobs: () => true,
      canSee: (u: string | null | undefined, jobId: string) => p.canSee?.(u, jobId) ?? false,
      canStop: (u: string | null | undefined, jobId: string) => p.canStop?.(u, jobId) ?? false,
      canAct: p.canAct.bind(p),
      privateJobOf: p.privateJobOf.bind(p),
      privateJobsOfTodo: (id: string | null | undefined) => p.privateJobsOfTodo?.(id) ?? [],
      privateJobsOnBranch: (b: string | null | undefined) => p.privateJobsOnBranch?.(b) ?? [],
      privateJobOfMessage: (m: string | null | undefined) => p.privateJobOfMessage?.(m) ?? null,
    };
    const named: Array<[GuardedIdKind, string]> = [];
    // Any private job's unguessable id anywhere in the frame, under whatever key — but in the words a person wrote
    // (WS_PRIVACY `prose`: a message's text), where naming a job is mentioning it.
    const text = scannedText(frame, proseFields(privacyClass));
    for (const { token } of p.privateContentTokens?.() ?? []) if (text.includes(token)) named.push(['content', token]);
    try {
      walkIds(frame, (key, value) => {
        const kind = kindOfKey(key);
        if (!kind) return;
        for (const v of Array.isArray(value) ? value : [value]) {
          if (typeof v === 'string' || typeof v === 'number') named.push([kind, String(v)]);
        }
      });
    } catch {
      // Nested past what the guard walks: it cannot be told apart from a private job's, so it is refused.
      return 'This message nests too deep to be checked for a teammate’s private job.';
    }
    for (const [kind, value] of named) {
      if (owns.includes(kind)) continue;
      for (const jobId of privateJobsOf({ privacy: guard }, kind, value)) {
        if (!mayDo(guard, client.userId ?? null, jobId, door)) return refusalOf(door);
      }
    }
    return null;
  }

  async function handleMessage(client: ConnectedClient, data: string): Promise<void> {
    // Parse as generic object first to handle terminal messages which aren't in ClientMessage type
    const rawMessage = safeJsonParse<{ type: string; requestId?: number; [key: string]: any }>(data);
    if (!rawMessage) {
      send(client.id, { type: 'error', message: 'Invalid JSON', code: 'INVALID_JSON' });
      return;
    }

    // Deny by default (http/privacyRegistry.ts WS_PRIVACY): a frame naming a private job's content is refused to anyone
    // who may not act on that job, unless its handler decides that id itself.
    const privateRefusal = framePrivacyRefusal(client, rawMessage);
    if (privateRefusal) {
      send(client.id, { type: 'error', message: privateRefusal, code: 'JOB_PRIVATE', requestId: rawMessage.requestId } as any);
      return;
    }

    // Handle terminal messages before typed switch (terminal types not in ClientMessage)
    if (rawMessage.type.startsWith('terminal:')) {
      console.log(`[WS] Routing terminal message: ${rawMessage.type}, requestId: ${rawMessage.requestId}, authenticated: ${client.authenticated}`);
      await handleTerminalMessage(client, rawMessage);
      return;
    }

    // Handle Claude Code (stream-json) messages before typed switch.
    if (rawMessage.type.startsWith('claude:')) {
      handleClaudeMessage(client, rawMessage);
      return;
    }

    // Handle role messages before typed switch (role types not in ClientMessage)
    if (rawMessage.type.startsWith('role:')) {
      if (!client.authenticated) {
        send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' } as any);
        return;
      }
      if (!roleService || !serverId) {
        send(client.id, { type: 'error', message: 'Roles not available', code: 'NOT_AVAILABLE' } as any);
        return;
      }

      if (rawMessage.type === 'role:list') {
        const roles = roleService.listRoles(serverId);
        const userRoleAssignments = roleService.getAllUserRoleAssignments(serverId);
        send(client.id, { type: 'role:list', roles, userRoles: userRoleAssignments } as any);
      }
      return;
    }

    // The chat dock. Neither handler awaits the turn: the
    // per-client message queue would otherwise stall on the very
    // `assistant:tool_result` the turn is waiting for.
    if (rawMessage.type.startsWith('assistant:')) {
      if (!client.authenticated) {
        send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' } as any);
        return;
      }
      if (!deps.assistantService) {
        send(client.id, { type: 'error', message: 'Assistant not available', code: 'NOT_AVAILABLE' } as any);
        return;
      }
      if (rawMessage.type === 'assistant:send') {
        const { text, context } = rawMessage as { text?: unknown; context?: unknown };
        const trimmed = typeof text === 'string' ? text.trim() : '';
        if (trimmed.length === 0 || trimmed.length > 4000) {
          send(client.id, { type: 'error', message: 'Message must be between 1 and 4000 characters', code: 'ASSISTANT_ERROR' } as any);
          return;
        }
        void deps.assistantService.runTurn({
          requester: assistantRequester(client),
          source: { kind: 'direct', context: parseAssistantContext(context) },
          text: trimmed,
        }).catch((err) => console.error('[WS] assistant turn failed:', err));
      } else if (rawMessage.type === 'assistant:tool_result') {
        const { turnId, toolUseId, ok, result } = rawMessage as { turnId?: unknown; toolUseId?: unknown; ok?: unknown; result?: unknown };
        if (typeof turnId !== 'string' || typeof toolUseId !== 'string') return;
        // Only the client the call was sent to can answer it — the bridge
        // keys on (turn, call), and the turn was started from this socket.
        deps.assistantService.resolveClientTool(turnId, toolUseId, ok === true, result);
      }
      return;
    }

    // Handle chat messages before typed switch (chat types not in ClientMessage)
    if (rawMessage.type.startsWith('chat:')) {
      if (!client.authenticated) {
        send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' } as any);
        return;
      }
      if (!channelService) {
        send(client.id, { type: 'error', message: 'Chat not available', code: 'NOT_AVAILABLE' } as any);
        return;
      }

      if (rawMessage.type === 'chat:send') {
        const { channelId, content, attachments, context } = rawMessage as { channelId: string; content: string; attachments?: ChatMessageAttachment[]; context?: unknown; type: string };
        // What the SENDER was looking at. It situates an agent turn below and
        // nothing else: it is never stored on the message nor broadcast, since
        // it describes one person's screen, not the room's.
        const viewing = parseAssistantContext(context);

        // Permission check
        if (!checkChannelPermission(client, channelId, 'send_messages')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' } as any);
          return;
        }

        try {
          const message = channelService.addChatMessage(
            channelId,
            client.userId || 'anonymous',
            client.userName || client.userEmail || 'Anonymous',
            content,
            attachments ? { attachments } : undefined,
          );
          broadcast({ type: 'chat:message', channelId, message } as any, 'chat');

          // Live-chat bridge: surface this human message on the bus so the
          // live-chat bridge can (for coding agents) drive the coder PTY via the
          // chat-message trigger and mirror the message to the widget live
          // session. Non-coding channels are a no-op (gated on the trigger).
          deps.eventBus?.emit('chat:human-message', {
            channelId,
            text: content,
            userId: client.userId || 'anonymous',
            userName: client.userName || client.userEmail || 'Anonymous',
            messageId: message.id,
          });

          // Mid-run chat injection: if a workflow is running for this channel's
          // job, append the user message to the active agent loop's conversation.
          // Fire-and-forget — chat persistence already happened above; failure
          // here should not block the user's message from appearing in the UI.
          if (deps.workflowEngine && jobService) {
            try {
              const jobs = jobService.listByChannel(channelId);
              for (const job of jobs) {
                if (deps.workflowEngine.appendToActiveLoop(job.id, content, client.userId ?? null)) {
                  break; // only one active loop per job; stop after first hit
                }
              }
            } catch (err) {
              console.error('[WS] workflow appendToActiveLoop error:', err);
            }
          }

          // Fire-and-forget: trigger group chat coordinator for human messages
          if (deps.groupChatService) {
            try {
              deps.groupChatService.onNewMessage(channelId, message);
            } catch (err) {
              console.error('[WS] GroupChatService.onNewMessage error:', err);
            }
          }

          // @mentions → the BE notification platform. Best-effort inside the
          // notifier; a notification outage never fails the send.
          if (deps.chatMentionNotifier) {
            const channel = channelService.get(channelId);
            if (channel) deps.chatMentionNotifier.onMessage(channel, message);
          }

          // `/agent …` summons the room's agent (the one stored on the room,
          // else the server's default) into the room; in an AGENT CHAT room
          // (born from the pane's Agent Chat, `assistant` feature) every
          // message does. The message is already persisted and broadcast
          // above (everyone sees it); the agent replies in the room. NOT
          // awaited: socket messages are processed one at a time
          // per client, and the turn needs this client's
          // `assistant:tool_result` replies to make progress.
          const command = parseAssistantCommand(content);
          const agentChat = !command && (() => { const ch = channelService.get(channelId); return !!ch && isAgentChatRoom(ch); })();
          if ((command || agentChat) && deps.assistantService) {
            void deps.assistantService.runTurn({
              requester: assistantRequester(client),
              source: { kind: 'room', channelId, context: viewing },
              text: command ? command.instruction : content,
            }).catch((err) => console.error('[WS] assistant room turn failed:', err));
          }
        } catch (error) {
          send(client.id, { type: 'error', message: error instanceof Error ? error.message : 'Failed to send message', code: 'CHAT_ERROR' } as any);
        }
      } else if (rawMessage.type === 'chat:get_history') {
        const { channelId, before, limit } = rawMessage as { channelId: string; before?: string; limit?: number; type: string };

        // Permission check
        if (!checkChannelPermission(client, channelId, 'view_channel')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' } as any);
          return;
        }

        const messages = channelService.getChatMessages(channelId, {
          before: before ? new Date(before) : undefined,
          limit: limit ?? 50,
        });
        const hasMore = messages.length === (limit ?? 50);
        send(client.id, { type: 'chat:history', channelId, messages, hasMore } as any);
      } else if (rawMessage.type === 'chat:edit') {
        const { messageId, content } = rawMessage as { messageId: string; content: string; type: string };

        // Editing is a write — apply the same gate as sending. A muted user
        // (send_messages: false, view_channel: true) must not be able to
        // rewrite their old messages on a channel where they are now muted.
        // The service additionally enforces authorship.
        const channelId = messageChannelFor(client, messageId, 'send_messages');
        if (!channelId) {
          send(client.id, MESSAGE_REFUSED as any);
          return;
        }

        try {
          const message = channelService.editChatMessage(
            messageId,
            content,
            client.userId || 'anonymous',
          );
          broadcast({ type: 'chat:message_updated', message } as any, 'chat');
        } catch (error) {
          send(client.id, { type: 'error', message: error instanceof Error ? error.message : 'Failed to edit message', code: 'CHAT_ERROR' } as any);
        }
      } else if (rawMessage.type === 'chat:delete') {
        const { messageId } = rawMessage as { messageId: string; type: string };

        // Deleting is acting on the channel: its message (resolved to its channel, the private-job rule included) must
        // be one this member may at least view, and never another member's private job's, shared or not. No owner
        // shortcut: RoleService's own owner bypass applies, after the private-job rule.
        const channelId = messageChannelFor(client, messageId, 'view_channel');
        if (!channelId || (deps.privacy?.accessOf?.(channelId, client.userId ?? null) ?? 'all') !== 'all') {
          send(client.id, MESSAGE_REFUSED as any);
          return;
        }
        // Compute admin against the actual channelId so channel-specific deny
        // overrides on manage_messages are respected.
        const isAdmin = checkChannelPermission(client, channelId, 'manage_messages');

        try {
          const message = channelService.deleteChatMessage(
            messageId,
            client.userId || 'anonymous',
            isAdmin,
          );
          broadcast({ type: 'chat:message_deleted', message } as any, 'chat');
        } catch (error) {
          send(client.id, { type: 'error', message: error instanceof Error ? error.message : 'Failed to delete message', code: 'CHAT_ERROR' } as any);
        }
      }
      return;
    }

    const message = rawMessage as ClientMessage;
    if (!message) {
      send(client.id, { type: 'error', message: 'Invalid JSON', code: 'INVALID_JSON' });
      return;
    }

    client.lastActivity = new Date();

    // The edition's own messages (ws/editionMessages.ts), from an authenticated member only.
    const editionMessages = deps.editionMessages;
    if (editionMessages && editionPrivacyOf(editionMessages, message.type)) {
      if (!client.authenticated || !client.userId) {
        send(client.id, { type: 'error', message: 'Not available', code: 'NOT_AVAILABLE' });
        return;
      }
      await editionMessages.handle({
        id: client.id,
        userId: client.userId,
        send: (frame) => { if (client.ws.readyState === WebSocket.OPEN) client.ws.send(JSON.stringify(frame)); },
        sendError: (text, code) => send(client.id, { type: 'error', message: text, code }),
      }, message as unknown as { type: string } & Record<string, unknown>);
      return;
    }

    switch (message.type) {
      case 'auth': {
        if (client.authenticated) {
          break;
        }
        if (onAuthenticate) {
          const result = await onAuthenticate(message.token, client.network);
          if (result.reason === 'network' && result.network) {
            refuseForNetwork(client, result.network);
            break;
          }
          if (result.success) watchNetwork(client, result);
          client.authenticated = result.success;
          client.authToken = result.success && typeof message.token === 'string' ? message.token : null;
          client.userId = result.userId ?? null;
          client.userName = result.userName ?? null;
          client.userEmail = result.userEmail ?? null;
          client.isOwner = result.isOwner ?? false;

          send(client.id, {
            type: 'auth:result',
            success: result.success,
            userId: result.userId,
            serverId: (result as any).serverId,
            isOwner: client.isOwner,
            error: result.error,
          });
        } else {
          // No auth configured - auto-authenticate
          client.authenticated = true;
          client.userId = 'anonymous';
          send(client.id, { type: 'auth:result', success: true, userId: 'anonymous' });
        }

        // Broadcast presence update
        if (client.authenticated) {
          broadcast({ type: 'presence:update', users: getConnectedUsers() });
        }
        break;
      }

      /**
       * A fresh token for the session this socket already holds.
       *
       * Server-session tokens are short-lived and the client refreshes them on
       * a timer. The socket used to keep whatever token it connected with for
       * its whole life, so everything the server does on the user's behalf with
       * that token — the assistant's cloud reads above all — died silently once
       * the original expired, and the only cure was a reconnect.
       *
       * This swaps the credential and NOTHING else: an unauthenticated socket
       * must still go through `auth`, and a token for a different user is
       * refused outright rather than allowed to re-identify a live socket.
       */
      case 'auth:refresh': {
        if (!client.authenticated || !onAuthenticate) break;
        const token = typeof message.token === 'string' ? message.token : null;
        if (!token) break;

        const result = await onAuthenticate(token, client.network);
        if (result.reason === 'network' && result.network) {
          // Not a failed refresh but a verdict: the session may no longer be
          // used from this address (its new token carries a narrower
          // allowlist, or a bypass ended). Keeping the old token would keep a
          // refused session alive.
          refuseForNetwork(client, result.network);
          break;
        }
        if (!result.success) {
          // Keep the existing token: it may still have life left, and dropping
          // a working session over one failed refresh is the worse outcome.
          console.warn(`[WS] auth:refresh rejected for ${client.id} — keeping the current token`);
          break;
        }
        if ((result.userId ?? null) !== client.userId) {
          console.warn(`[WS] auth:refresh for ${client.id} names a different user — refused`);
          break;
        }

        client.authToken = token;
        client.credential = result.credential ?? client.credential;
        client.isOwner = result.isOwner ?? client.isOwner;
        break;
      }

      case 'presence:set_name': {
        // Allow clients to update their display name after connect (e.g., when cloud auth loads later)
        if (client.authenticated && message.userName) {
          client.userName = String(message.userName).slice(0, 64);
          broadcast({ type: 'presence:update', users: getConnectedUsers() });
        }
        break;
      }

      case 'presence:set_focus': {
        if (client.authenticated) {
          // Update ALL connections from this user so deduplication picks the right focus
          const newChannelFocus = message.channelId || null;
          const newJobFocus = message.jobId || null;
          for (const c of clients.values()) {
            if (c.userId === client.userId) {
              c.focusedChannelId = newChannelFocus;
              c.focusedJobId = newJobFocus;
            }
          }
          broadcast({ type: 'presence:update', users: getConnectedUsers() });
        }
        break;
      }

      case 'subscribe': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        for (const channel of message.channels) {
          client.subscriptions.add(channel);
        }
        send(client.id, { type: 'subscribed', channels: message.channels });
        break;
      }

      case 'unsubscribe': {
        for (const channel of message.channels) {
          client.subscriptions.delete(channel);
        }
        send(client.id, { type: 'unsubscribed', channels: message.channels });
        break;
      }

      case 'workflow:state:subscribe': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!deps.workflowStateChannel) {
          send(client.id, { type: 'error', message: 'Workflow state channel not available', code: 'NOT_AVAILABLE' });
          return;
        }
        const ok = deps.workflowStateChannel.subscribe(client.id, message.channelId, message.lastSeenSeq ?? []);
        if (!ok) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
        }
        break;
      }

      case 'workflow:state:unsubscribe': {
        if (!deps.workflowStateChannel) return;
        deps.workflowStateChannel.unsubscribe(client.id, message.channelId);
        break;
      }

      case 'ping': {
        send(client.id, { type: 'pong' });
        break;
      }

      // =========================================================================
      // Agent operations
      // =========================================================================

      case 'agent:create': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkServerPermission(client, 'manage_agent')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        const agent = agentService.create(message.data, client.userId ?? undefined);
        broadcast({ type: 'agent:created', agent }, 'agents');
        eventBus?.emit('agent:change',agent, 'created');
        break;
      }

      case 'agent:update': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        const updateExisting = agentService.get(message.agentId);
        if (!updateExisting) {
          send(client.id, { type: 'error', message: 'Agent not found', code: 'NOT_FOUND' });
          return;
        }
        if (!checkAgentPermission(client, updateExisting.id, 'manage_agent', updateExisting.categoryId)) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        const agent = agentService.update(message.agentId, message.data);
        if (!agent) {
          send(client.id, { type: 'error', message: 'Agent not found', code: 'NOT_FOUND' });
          return;
        }
        broadcast({ type: 'agent:updated', agent }, 'agents');
        eventBus?.emit('agent:change',agent, 'updated');
        break;
      }

      case 'agent:delete': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        const existing = agentService.get(message.agentId);
        if (!existing) {
          send(client.id, { type: 'error', message: 'Agent not found', code: 'NOT_FOUND' });
          return;
        }
        if (!checkAgentPermission(client, existing.id, 'delete_agent', existing.categoryId)) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        const deleted = agentService.delete(message.agentId);
        if (!deleted) {
          send(client.id, { type: 'error', message: 'Agent cannot be deleted', code: 'FORBIDDEN' });
          return;
        }
        broadcast({ type: 'agent:deleted', agentId: message.agentId }, 'agents');
        eventBus?.emit('agent:change',existing, 'deleted');
        break;
      }

      case 'agent:start': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        const startExisting = agentService.get(message.agentId);
        if (startExisting && !checkAgentPermission(client, startExisting.id, 'interact_agent', startExisting.categoryId)) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        // Optionally update objective if prompt provided
        if (message.prompt) {
          agentService.update(message.agentId, { objective: message.prompt });
        }
        const agent = agentService.start(message.agentId);
        if (!agent) {
          send(client.id, { type: 'error', message: 'Agent not found', code: 'NOT_FOUND' });
          return;
        }
        broadcast({ type: 'agent:updated', agent }, 'agents');
        eventBus?.emit('agent:change',agent, 'updated');
        break;
      }

      case 'agent:stop': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        const stopExisting = agentService.get(message.agentId);
        if (stopExisting && !checkAgentPermission(client, stopExisting.id, 'interact_agent', stopExisting.categoryId)) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        const agent = agentService.stop(message.agentId);
        if (!agent) {
          send(client.id, { type: 'error', message: 'Agent not found', code: 'NOT_FOUND' });
          return;
        }
        broadcast({ type: 'agent:updated', agent }, 'agents');
        eventBus?.emit('agent:change',agent, 'updated');
        break;
      }

      case 'agent:viewed': {
        // Status tracking now handled by JobActivityMonitor
        break;
      }


      // =========================================================================
      // Unified channel operations
      // =========================================================================

      case 'channel:create': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkServerPermission(client, 'manage_channel')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        if (!channelService) {
          send(client.id, { type: 'error', message: 'Channel service not available', code: 'NOT_AVAILABLE' });
          return;
        }
        const channel = channelService.create(message.data, client.userId ?? undefined, client.userName ?? undefined);
        broadcast({ type: 'channel:created', channel }, 'agents');
        // Broadcast auto-linked agent membership as one frame of ids (the
        // client holds every channel object already; see server.ts).
        if (channel.enabledFeatures.includes('agent')) {
          const linkedChatIds = channelService.getChannelsForAgent(channel.id);
          if (linkedChatIds.length > 0) {
            broadcast({ type: 'channel:agent_added', channelIds: linkedChatIds, agentChannelIds: [channel.id] }, 'agents');
          }
        } else if (channel.enabledFeatures.includes('chat')) {
          const agentIds = channelService.getAgentIdsInChannel(channel.id);
          if (agentIds.length > 0) {
            broadcast({ type: 'channel:agent_added', channelIds: [channel.id], agentChannelIds: agentIds }, 'agents');
          }
        }
        break;
      }

      case 'channel:update': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkChannelPermission(client, message.channelId, 'manage_channel')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        if (!channelService) {
          send(client.id, { type: 'error', message: 'Channel service not available', code: 'NOT_AVAILABLE' });
          return;
        }
        const channel = channelService.update(message.channelId, message.data);
        if (!channel) {
          send(client.id, { type: 'error', message: 'Channel not found', code: 'NOT_FOUND' });
          return;
        }
        broadcast({ type: 'channel:updated', channel }, 'agents');
        break;
      }

      case 'channel:delete': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkChannelPermission(client, message.channelId, 'manage_channel')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        if (!channelService) {
          send(client.id, { type: 'error', message: 'Channel service not available', code: 'NOT_AVAILABLE' });
          return;
        }
        const existing = channelService.get(message.channelId);
        if (!existing) {
          send(client.id, { type: 'error', message: 'Channel not found', code: 'NOT_FOUND' });
          return;
        }
        const deleted = channelService.delete(message.channelId);
        if (!deleted) {
          send(client.id, { type: 'error', message: 'Channel cannot be deleted', code: 'FORBIDDEN' });
          return;
        }
        broadcast({ type: 'channel:deleted', channelId: message.channelId }, 'agents');
        break;
      }

      case 'channel:add_agent': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkChannelPermission(client, message.channelId, 'manage_channel')) {
          send(client.id, { type: 'error', message: 'You do not have permission to manage this channel', code: 'FORBIDDEN' });
          return;
        }
        if (!channelService) {
          send(client.id, { type: 'error', message: 'Channel service not available', code: 'NOT_AVAILABLE' });
          return;
        }
        const channel = channelService.get(message.channelId);
        if (!channel) {
          send(client.id, { type: 'error', message: 'Channel not found', code: 'NOT_FOUND' });
          return;
        }
        // The agent too: one this member may not interact with is not theirs to put in a room, and a private job's
        // agent is no room's member at all, its own member's either (ChannelService.setPrivateAgents).
        if (!checkAgentPermission(client, message.agentChannelId, 'interact_agent') || deps.privacy?.privateJobOf?.(message.agentChannelId)) {
          send(client.id, { type: 'error', message: 'This agent cannot be added to a room', code: 'FORBIDDEN' });
          return;
        }
        const added = channelService.addAgentToChannel(message.channelId, message.agentChannelId);
        if (!added) {
          send(client.id, { type: 'error', message: 'Could not add agent to channel', code: 'FAILED' });
          return;
        }
        // Auto-enable 'agents' feature if not present
        if (!channel.enabledFeatures.includes('agents')) {
          const newFeatures = [...channel.enabledFeatures, 'agents'] as Channel['enabledFeatures'];
          channelService.update(message.channelId, { enabledFeatures: newFeatures });
          const updatedChannel = channelService.get(message.channelId);
          if (updatedChannel) {
            broadcast({ type: 'channel:updated', channel: updatedChannel }, 'agents');
          }
        }
        broadcast({ type: 'channel:agent_added', channelIds: [message.channelId], agentChannelIds: [message.agentChannelId] }, 'agents');
        break;
      }

      case 'channel:remove_agent': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkChannelPermission(client, message.channelId, 'manage_channel')) {
          send(client.id, { type: 'error', message: 'You do not have permission to manage this channel', code: 'FORBIDDEN' });
          return;
        }
        if (!channelService) {
          send(client.id, { type: 'error', message: 'Channel service not available', code: 'NOT_AVAILABLE' });
          return;
        }
        const channel = channelService.get(message.channelId);
        if (!channel) {
          send(client.id, { type: 'error', message: 'Channel not found', code: 'NOT_FOUND' });
          return;
        }
        const removed = channelService.removeAgentFromChannel(message.channelId, message.agentChannelId);
        if (!removed) {
          send(client.id, { type: 'error', message: 'Could not remove agent from channel', code: 'FAILED' });
          return;
        }
        // Auto-remove 'agents' feature if no agents remain
        const remainingAgents = channelService.getAgentsInChannel(message.channelId);
        if (remainingAgents.length === 0 && channel.enabledFeatures.includes('agents')) {
          const newFeatures = channel.enabledFeatures.filter(f => f !== 'agents') as Channel['enabledFeatures'];
          channelService.update(message.channelId, { enabledFeatures: newFeatures });
          const updatedChannel = channelService.get(message.channelId);
          if (updatedChannel) {
            broadcast({ type: 'channel:updated', channel: updatedChannel }, 'agents');
          }
        }
        broadcast({ type: 'channel:agent_removed', channelId: message.channelId, agentChannelId: message.agentChannelId }, 'agents');
        break;
      }

      // =========================================================================
      // Category operations
      // =========================================================================

      case 'category:create': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkServerPermission(client, 'manage_category')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        const category = agentService.createCategory(message.data);
        broadcast({ type: 'category:created', category }, 'agents');
        broadcast({ type: 'group:created', group: category }, 'agents'); // Backward compat
        break;
      }

      case 'category:update': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkServerPermission(client, 'manage_category')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        const category = agentService.updateCategory(message.categoryId, message.data);
        if (!category) {
          send(client.id, { type: 'error', message: 'Category not found', code: 'NOT_FOUND' });
          return;
        }
        broadcast({ type: 'category:updated', category }, 'agents');
        broadcast({ type: 'group:updated', group: category }, 'agents');
        break;
      }

      case 'category:delete': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkServerPermission(client, 'manage_category')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        const existingCat = agentService.getCategory(message.categoryId);
        if (!existingCat) {
          send(client.id, { type: 'error', message: 'Category not found', code: 'NOT_FOUND' });
          return;
        }
        const deleted = agentService.deleteCategory(message.categoryId);
        if (!deleted) {
          send(client.id, { type: 'error', message: 'Cannot delete the last category', code: 'LAST_CATEGORY' });
          return;
        }
        broadcast({ type: 'category:deleted', categoryId: message.categoryId }, 'agents');
        broadcast({ type: 'group:deleted', groupId: message.categoryId }, 'agents');
        break;
      }

      // =========================================================================
      // Group operations (backward compat, delegates to category)
      // =========================================================================

      case 'group:create': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkServerPermission(client, 'manage_category')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        const group = agentService.createCategory(message.data);
        broadcast({ type: 'category:created', category: group }, 'agents');
        broadcast({ type: 'group:created', group }, 'agents');
        break;
      }

      case 'group:update': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkServerPermission(client, 'manage_category')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        const group = agentService.updateCategory(message.groupId, message.data);
        if (!group) {
          send(client.id, { type: 'error', message: 'Group not found', code: 'NOT_FOUND' });
          return;
        }
        broadcast({ type: 'category:updated', category: group }, 'agents');
        broadcast({ type: 'group:updated', group }, 'agents');
        break;
      }

      case 'group:delete': {
        if (!client.authenticated) {
          send(client.id, { type: 'error', message: 'Not authenticated', code: 'NOT_AUTHENTICATED' });
          return;
        }
        if (!checkServerPermission(client, 'manage_category')) {
          send(client.id, { type: 'error', message: 'Permission denied', code: 'PERMISSION_DENIED' });
          return;
        }
        const existing = agentService.getCategory(message.groupId);
        if (!existing) {
          send(client.id, { type: 'error', message: 'Group not found', code: 'NOT_FOUND' });
          return;
        }
        agentService.deleteCategory(message.groupId);
        broadcast({ type: 'category:deleted', categoryId: message.groupId }, 'agents');
        broadcast({ type: 'group:deleted', groupId: message.groupId }, 'agents');
        break;
      }

      default:
        send(client.id, { type: 'error', message: 'Unknown message type', code: 'UNKNOWN_TYPE' });
    }
  }

  // Process queued messages sequentially to prevent race conditions
  async function processMessageQueue(client: ConnectedClient): Promise<void> {
    if (client.processingMessages) return;
    client.processingMessages = true;

    while (client.messageQueue.length > 0) {
      const data = client.messageQueue.shift()!;
      try {
        await handleMessage(client, data);
      } catch (error) {
        console.error(`[WS] Error handling message from ${client.id}:`, error);
        send(client.id, { type: 'error', message: 'Internal error', code: 'INTERNAL_ERROR' });
      }
    }

    client.processingMessages = false;
  }

  wss.on('connection', async (ws: WebSocket, req: IncomingMessage) => {
    const clientId = generateClientId();
    const client: ConnectedClient = {
      id: clientId,
      ws,
      userId: null,
      userName: null,
      userEmail: null,
      isOwner: false,
      authenticated: false,
      authToken: null,
      network: networkContextOf(req),
      credential: null,
      subscriptions: new Set(),
      focusedChannelId: null,
      focusedJobId: null,
      connectedAt: new Date(),
      lastActivity: new Date(),
      messageQueue: [],
      processingMessages: false,
    };

    clients.set(clientId, client);
    console.log(`[WS] Client connected: ${clientId}`);

    // Auto-authenticate if token is provided in URL query params, or the upgrade carries the auth mode's own session.
    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    const urlToken = url.searchParams.get('token');
    const token = urlToken || deps.upgradeCredential?.(req) || null;
    if (onAuthenticate && token) {
      const result = await onAuthenticate(token || undefined, client.network);
      if (result.reason === 'network' && result.network) {
        // Closed with 4403 below; the handlers registered after this still
        // see the close (it lands after the closing handshake).
        refuseForNetwork(client, result.network);
      } else {
        if (result.success) watchNetwork(client, result);
        client.authenticated = result.success;
        client.authToken = result.success && urlToken ? token : null;
        client.userId = result.userId ?? null;
        // Use auth-provided name first, then client-provided name from URL (for when JWT doesn't include name)
        const clientUserName = url.searchParams.get('userName');
        client.userName = result.userName || clientUserName || null;
        client.userEmail = result.userEmail ?? null;
        client.isOwner = result.isOwner ?? false;

        console.log(`[WS] Auto-auth for ${clientId}: success=${result.success}, userId=${result.userId}, userName=${client.userName}`);

        // Send auth result to client
        send(clientId, {
          type: 'auth:result',
          success: result.success,
          userId: result.userId,
          serverId: (result as any).serverId,
          isOwner: client.isOwner,
          error: result.error,
        });

        // Broadcast presence update if authenticated
        if (client.authenticated) {
          broadcast({ type: 'presence:update', users: getConnectedUsers() });
        }
      }
    }

    ws.on('message', (data) => {
      // Queue message and process sequentially to prevent race conditions
      client.messageQueue.push(data.toString());
      processMessageQueue(client);
    });

    ws.on('close', async () => {
      // What the edition held for this client (a browser screen it watched) is let go.
      await deps.editionMessages?.disconnected({ id: client.id, userId: client.userId ?? null }).catch(() => {});
      // Clean up terminal dimension tracking and recalculate PTY sizes
      if (terminalManager) {
        for (const [sessionId, clientDims] of terminalClientDims) {
          if (clientDims.has(clientId)) {
            clientDims.delete(clientId);
            if (clientDims.size === 0) {
              terminalClientDims.delete(sessionId);
            } else {
              // Recalculate shared dims with remaining clients
              const sharedDims = getSharedTerminalDims(sessionId);
              if (sharedDims) terminalManager.resize(sessionId, sharedDims.cols, sharedDims.rows);
            }
          }
        }
      }

      try { deps.workflowStateChannel?.disconnect(clientId); } catch (err) {
        console.warn('[WS] workflowStateChannel.disconnect failed', err);
      }

      releaseNetwork(clientId);
      clients.delete(clientId);
      console.log(`[WS] Client disconnected: ${clientId}`);

      // Broadcast presence update
      broadcast({ type: 'presence:update', users: getConnectedUsers() });
    });

    ws.on('error', (error) => {
      console.error(`[WS] Client error ${clientId}:`, error);
      releaseNetwork(clientId);
      clients.delete(clientId);
      broadcast({ type: 'presence:update', users: getConnectedUsers() });
    });
  });

  async function close(): Promise<void> {
    terminalManager?.off('resized', broadcastTerminalResized);
    return new Promise((resolve) => {
      // Close all client connections
      for (const client of clients.values()) {
        client.ws.close();
      }
      clients.clear();

      wss.close(() => {
        resolve();
      });
    });
  }

  return {
    clients,
    broadcast,
    sendToUser,
    broadcastToAgentViewers,
    broadcastToPermitted,
    broadcastToRoomViewers,
    send,
    getConnectedUsers,
    close,
  };
}
