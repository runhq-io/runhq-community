/**
 * What an agent's terminals run — the one answer every terminal spawner asks (`POST /agents/:id/instances`, the
 * WebSocket's `terminal:create`, reinitialize / restart, a job's creation).
 *
 * A team agent runs its channel's settings (`agentConfig`: starting command, startup tools, preview commands) in its
 * project (the channel's, else its job's), whose tab commands come first. A private browser job
 * (services/privacy/JobPrivacy.ts) runs ONLY the launch it was created with (`JobPrivacy.launchOf`): its terminals sit
 * inside its member's own browser session, so nothing a teammate can edit afterwards — the channel's settings, its
 * `projectId`, the project's tabs and preview commands — may decide what runs there.
 */
import type { AgentConfig, Channel, Job, Project } from '@runhq/server-protocol';
import type { PrivateLaunch } from './privacy/JobPrivacy.js';
import { resolvePreviewCommands, legacyCommandId, type ResolvedPreviewCommand } from './resolvePreviewCommands.js';
import { commandsForTabReconcile, slotOwnsProcesses } from './projectTabs.js';

export interface AgentLaunchDeps {
  channelService?: { get(id: string): Channel | null | undefined } | null;
  jobService?: { listByChannel(channelId: string, opts?: { includeArchived?: boolean }): Job[] } | null;
  projectService?: { get(id: string): Project | null | undefined } | null;
  jobPrivacy?: { launchOf(id: string | null | undefined, jobProjectId?: string | null): PrivateLaunch | null } | null;
}

export interface AgentLaunch {
  channel: Channel | null;
  backingJob: Job | null;
  project: Project | null;
  /** The settings the agent's terminals run with (a private job's: its snapshot, nothing else). */
  agentConfig: AgentConfig | undefined;
  /** The private job's snapshot, when the agent is one. */
  privateLaunch: PrivateLaunch | null;
  /** The preview slot owns the project's processes: a reconcile spawns none. */
  slotMode: boolean;
  /**
   * The commands a reconcile keeps one terminal each for: the project's tab commands, else the channel's preview
   * commands, else its starting command. A private job: its own starting command only.
   */
  reconcileCommands: ResolvedPreviewCommand[];
}

export function resolveAgentLaunch(agentId: string, deps: AgentLaunchDeps): AgentLaunch {
  const channel = deps.channelService?.get(agentId) ?? null;
  const backingJob = deps.jobService?.listByChannel(agentId)?.[0] ?? null;
  const privateLaunch = deps.jobPrivacy?.launchOf(agentId, backingJob?.projectId ?? null) ?? null;

  if (privateLaunch) {
    const project = privateLaunch.projectId ? (deps.projectService?.get(privateLaunch.projectId) ?? null) : null;
    const agentConfig: AgentConfig = {
      ...(channel?.agentConfig ? pickModel(channel.agentConfig) : {}),
      startupTools: privateLaunch.startupTools,
      startingCommand: privateLaunch.startingCommand,
      jobStartCommand: privateLaunch.jobStartCommand,
      startingFolder: privateLaunch.startingFolder,
    };
    const start = (privateLaunch.startingCommand ?? '').trim();
    return {
      channel,
      backingJob,
      project,
      agentConfig,
      privateLaunch,
      slotMode: false,
      reconcileCommands: start ? [{ id: legacyCommandId(agentId), command: start }] : [],
    };
  }

  const projectId = channel?.projectId || backingJob?.projectId;
  const project = projectId ? (deps.projectService?.get(projectId) ?? null) : null;
  const agentConfig = channel?.agentConfig ?? undefined;
  const slotMode = slotOwnsProcesses(project);
  let reconcileCommands: ResolvedPreviewCommand[] = [];
  if (!slotMode) {
    const projectTabCmds = commandsForTabReconcile(project);
    const resolved = projectTabCmds.length > 0 ? projectTabCmds : resolvePreviewCommands(agentId, agentConfig);
    const legacyAgentStart = (agentConfig?.startingCommand ?? '').trim();
    reconcileCommands = resolved.length > 0
      ? resolved
      : (legacyAgentStart !== '' ? [{ id: legacyCommandId(agentId), command: legacyAgentStart }] : []);
  }
  return { channel, backingJob, project, agentConfig, privateLaunch: null, slotMode, reconcileCommands };
}

/** The command a (re)opened chat-side terminal runs: the starting command, else the preview command (team only). */
export function plainStartCommand(launch: AgentLaunch): string | null {
  if (launch.privateLaunch) return launch.privateLaunch.startingCommand || null;
  return launch.agentConfig?.startingCommand || launch.agentConfig?.previewStartCommand || null;
}

/** The model settings of a channel's config (what the agent IS), none of what its terminals run. */
function pickModel(cfg: AgentConfig): AgentConfig {
  const { systemPrompt, model, character, runtime, config, rawSystemPrompt } = cfg;
  return { systemPrompt, model, character, runtime, config, ...(rawSystemPrompt ? { rawSystemPrompt } : {}) };
}
