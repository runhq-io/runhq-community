/**
 * AssistantToolRegistry — every tool the assistant may call, as an
 * `AgentToolset` (capabilities/AgentToolset.ts) built from today's tools
 * adapted into capabilities (capabilities/adapters.ts):
 *
 *  - SERVER tools read the workspace here, filtered by the caller's
 *    permissions through the same RoleService the HTTP routes consult. They
 *    never mutate anything. The built-ins below are the workspace-wide
 *    reads; every module (`modules/`) brings its own, and the registry adds
 *    `get_project_readiness` over all of them.
 *  - CLIENT tools (declared once in the protocol, `ASSISTANT_CLIENT_TOOLS`)
 *    are the actions; the registry only knows their definitions and that
 *    they must be bridged to the requesting client.
 *  - NATIVE capabilities (`capabilities/`) are offered after the adapted
 *    server tools and before the browser tools, via `options.capabilities`.
 *
 * `definitions()` is what the model sees — narrowed to the actions that also
 * run without a browser when the turn is unattended; `isClientTool()` is how
 * the service decides where a call runs; `definition(name)` is where the
 * service reads a tool's `label` for the status line and the action log —
 * the metadata on the definition is the only place a tool is described.
 *
 * A server tool runs with a `ToolContext` (modules/types.ts): the caller,
 * their session token for cloud reads, the chat the turn is in, the workspace
 * reads, the cloud client and the server id. No two capabilities may share a
 * name — across ALL of them: built-ins, module tools, native capabilities and
 * browser tools alike. One shadowing another would silently change what the
 * model gets, so it throws at construction, where it is a programming error
 * and not a runtime surprise.
 */

import {
  ASSISTANT_CLIENT_TOOLS,
  READ_TOOL,
  type Channel,
  type ChatChannelMessage,
  type Job,
  type PermissionFlag,
  type Project,
  type Todo,
} from '@runhq/server-protocol';
import { renderMentionsAsText } from '@runhq/server-protocol';
import { AgentToolset } from './capabilities/AgentToolset.js';
import { fromClientTool, fromServerTool } from './capabilities/adapters.js';
import type { Capability } from './capabilities/types.js';
import { describeUploadMarkers } from './chatUploads.js';
import { readinessTool } from './modules/index.js';
import type { AssistantModule, ServerTool } from './modules/types.js';

/** Who is asking, resolved from their socket. */
export interface AssistantCaller {
  userId: string;
  userName: string;
  isOwner: boolean;
}

/** The slice of the workspace the server tools read. Narrow on purpose: it is what tests fake. */
export interface AssistantWorkspaceReads {
  serverName: () => string;
  listProjects: () => Project[];
  getProject: (projectId: string) => Project | null | undefined;
  listTasks: (filters: { projectId?: string; userId: string }) => Promise<Todo[]>;
  /** The jobs as `caller` may see them: a teammate's private job redacted (services/privacy/JobPrivacy.ts forViewer). */
  listJobs: (caller: AssistantCaller, projectId?: string) => Job[];
  getChannel: (channelId: string) => Channel | null | undefined;
  roomMessages: (channelId: string, limit: number) => ChatChannelMessage[];
  /** Display name for a member id — for rendering mentions in transcripts. */
  memberName: (userId: string) => string | undefined;
  hasServerPermission: (caller: AssistantCaller, permission: PermissionFlag) => boolean;
  hasChannelPermission: (caller: AssistantCaller, channelId: string, permission: PermissionFlag) => boolean;
}

export interface ServerToolResult {
  ok: boolean;
  result: unknown;
  /** Human one-liner for the action log. */
  summary: string;
}

/** What the registry needs beyond the workspace reads: the modules to advertise. */
export interface AssistantToolRegistryOptions {
  serverId: string;
  modules: AssistantModule[];
  /** Cross-module reads that belong to no single module (the cloud edition's `get_project_metrics`). */
  tools?: ServerTool[];
  /** Native capabilities (`capabilities/`), offered after the adapted server tools and before the browser tools. */
  capabilities?: readonly Capability[];
}

const MAX_ROOM_MESSAGES = 50;

function clampLimit(value: unknown, max: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : max;
  return Math.max(1, Math.min(max, n));
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export class AssistantToolRegistry extends AgentToolset {
  constructor(reads: AssistantWorkspaceReads, options: AssistantToolRegistryOptions) {
    super(
      [
        ...builtinServerTools(reads).map((t) => t.definition.name === 'read_room_messages'
          // Renamed to read_chat (capabilities/chats.ts). Kept callable, unlisted, so a
          // resumed CLI session replaying the old name still gets today's answer.
          ? fromServerTool(t, 'chats', { hidden: true })
          : fromServerTool(t, 'workspace')),
        ...options.modules.flatMap((m) => m.tools.map((t) => fromServerTool(t, m.id))),
        fromServerTool(readinessTool(options.modules), 'workspace'),
        ...(options.tools ?? []).map((t) => fromServerTool(t, 'workspace')),
        ...(options.capabilities ?? []),
        ...ASSISTANT_CLIENT_TOOLS.map(fromClientTool),
      ],
      { reads, serverId: options.serverId },
    );
  }
}

/** The workspace-wide reads every server has, before any module. */
export function builtinServerTools(r: AssistantWorkspaceReads): ServerTool[] {
  return [
    {
      definition: {
        name: 'get_workspace_overview',
        label: 'Reading the workspace',
        annotations: READ_TOOL,
        description:
          'The server and every project in it: ids, names, base branch, whether GitHub is linked, open task and active job counts. ' +
          'Call this first whenever you need a project id.',
        input_schema: { type: 'object', properties: {} },
      },
      run: async (_input, { caller }) => {
        const projects = r.listProjects();
        const jobs = r.listJobs(caller);
        const tasks = await r.listTasks({ userId: caller.userId }).catch(() => [] as Todo[]);
        const overview = {
          server: r.serverName(),
          you: { userId: caller.userId, name: caller.userName, isOwner: caller.isOwner, isAdmin: r.hasServerPermission(caller, 'administrator') },
          projects: projects.map((p) => ({
            id: p.id,
            name: p.name,
            baseBranch: p.baseBranch ?? null,
            github: p.github ? `${p.github.repoOwner}/${p.github.repoName}` : null,
            openTasks: tasks.filter((t) => (t.projectId ?? projectOfChannel(r, t.channelId)) === p.id && isOpenTask(t)).length,
            activeJobs: jobs.filter((j) => j.projectId === p.id && isActiveJob(j)).length,
            deployEnvironments: (p.deployConfig?.environments ?? []).map((e) => ({ id: e.id, name: e.name, branch: e.branch })),
          })),
        };
        return { ok: true, result: overview, summary: 'Read the workspace overview' };
      },
    },
    {
      definition: {
        name: 'read_room_messages',
        label: 'Reading the room',
        annotations: READ_TOOL,
        description: 'The most recent messages of a chat room (oldest first). `limit` ≤ 50. Requires access to the room.',
        input_schema: { type: 'object', properties: { channelId: { type: 'string' }, limit: { type: 'number' } }, required: ['channelId'] },
      },
      run: async (input, { caller, unattended }) => {
        const channelId = str(input.channelId);
        if (!channelId) return { ok: false, result: { error: 'channelId is required' }, summary: 'Missing room id' };
        const channel = r.getChannel(channelId);
        if (!channel) return { ok: false, result: { error: 'No such room' }, summary: 'Unknown room' };
        if (!r.hasChannelPermission(caller, channelId, 'view_channel')) {
          return { ok: false, result: { error: 'You cannot view this room' }, summary: 'Room not visible' };
        }
        const limit = clampLimit(input.limit, MAX_ROOM_MESSAGES);
        // Unattended, what members wrote only (R94), as the turn's own transcript is.
        const messages = r.roomMessages(channelId, limit).filter((m) => !unattended || isMemberAuthored(m, (id) => r.memberName(id) !== undefined)).map((m) => transcriptLine(m, r.memberName));
        return { ok: true, result: { room: channel.name, messages }, summary: `Read ${messages.length} message${messages.length === 1 ? '' : 's'} from #${channel.name}` };
      },
    },
  ];
}

/** One transcript line: `[time] Name: text`, with mentions rendered as @names. */
/**
 * A room line a MEMBER wrote — what an unattended turn may read of a room
 * (R94). A positive check (m-a): its author must be a member of this server
 * (the cloud member directory), and it must not be an agent's reply or an
 * automation's cause post. A visitor's line relayed into a job channel under
 * their external id, or a coder's reply posted as `agent`, is not a member's
 * however it is marked. An unknown author (a cold directory) is read as not a
 * member: the turn goes without the line rather than read one it cannot place.
 */
export function isMemberAuthored(m: ChatChannelMessage, isMember: (userId: string) => boolean): boolean {
  if (m.deleted || m.agentChannelId) return false;
  if ((m.metadata as { chatAutomation?: unknown } | null | undefined)?.chatAutomation === true) return false;
  return isMember(m.userId);
}

export function transcriptLine(m: ChatChannelMessage, memberName: (id: string) => string | undefined): string {
  const who = m.agentChannelId ? `${m.userName} (agent)` : m.userName;
  // Upload markers become what a reader sees there (`[image]`, `[file: x]`):
  // the model is never handed a storage ref, and the images of the turn's own
  // messages reach it as attachments instead.
  const text = m.deleted ? '(deleted)' : describeUploadMarkers(renderMentionsAsText(m.content, memberName));
  return `[${m.createdAt}] ${who}: ${text}`;
}

function isOpenTask(t: Todo): boolean {
  return t.status === 'pending' || t.status === 'planned' || t.status === 'in_progress';
}

function isActiveJob(j: Job): boolean {
  return j.status === 'working' || j.status === 'running' || j.status === 'queued' || j.status === 'needs_help';
}

function projectOfChannel(r: AssistantWorkspaceReads, channelId: string | undefined): string | null | undefined {
  return channelId ? r.getChannel(channelId)?.projectId : undefined;
}

function toMs(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return Date.parse(value) || 0;
  return 0;
}
