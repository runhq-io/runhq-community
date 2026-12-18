/**
 * Provision a fresh backing channel for a job.
 *
 * A job's agent-chat transcript AND its terminal sessions are keyed on the
 * job's `channelId` (the client renders `JobView` from `job.channelId`, terminal
 * sessions are created under `agentForJob(jobId) === job.channelId`, and the UI
 * lists them via `getSessionsForAgent(channelId)`). The rest of the system
 * therefore assumes a strict 1-job ↔ 1-channel mapping (e.g. `channelStore`
 * hides backing channels by iterating each job's own `channelId`).
 *
 * The standard job-creation paths (`JobCreator`, `POST /jobs`, widget coder)
 * each mint a fresh channel per job and uphold that invariant. The chat-driven
 * `runCloser` spawn paths (conversationalChatDispatch, jobKickoff) historically
 * bound every spawned job to the ORIGINATING chat channel via `setChannelId`,
 * so multiple distinct jobs collapsed onto one channel and rendered identical
 * chat + terminal regardless of which job was selected.
 *
 * This helper is the single place that reproduces `JobCreator`'s channel setup
 * (create channel → link → workflow channel → fork master) so those spawn paths
 * can give each job its OWN channel instead of reusing the chat's. It does NOT
 * eagerly open a terminal — the job's workflow Terminal node creates its PTY
 * session under the fresh channel on `fireManual`, exactly as it does for any
 * other job.
 */
import type { JobService } from './JobService.js';
import type { ChannelService } from './ChannelService.js';
import type { AgentEntityService } from './AgentEntityService.js';
import type { ServerEventBus } from '../events/ServerEventBus.js';
import type { WorkflowService } from '../workflow/service.js';
import type { DrizzleDb } from '../db/index.js';
import { createWorkflowChannel } from '../workflow/channelBackfill.js';

export interface ProvisionJobBackingChannelDeps {
  jobService: JobService;
  channelService: ChannelService;
  agentEntityService?: AgentEntityService;
  projectService?: { get(id: string): { startingFolder?: string | null } | null | undefined };
  workflowSvc?: WorkflowService | null;
  eventBus?: Pick<ServerEventBus, 'emit'>;
  db: DrizzleDb;
  serverId: string;
}

export interface ProvisionJobBackingChannelArgs {
  jobId: string;
  agentEntityId: string | null | undefined;
  projectId: string | null | undefined;
  /** Diagnostic tag for logs (e.g. 'chat-dispatch', 'job-kickoff'). */
  source: string;
}

/**
 * Create a fresh backing channel for `jobId` and link it via `setChannelId`.
 * Returns the new channel id, or null when the channel could not be created
 * (the caller should fall back to reusing the originating channel so the job is
 * at least runnable rather than orphaned).
 */
export function provisionJobBackingChannel(
  deps: ProvisionJobBackingChannelDeps,
  args: ProvisionJobBackingChannelArgs,
): string | null {
  const { jobService, channelService, agentEntityService, projectService, workflowSvc, eventBus, db, serverId } = deps;
  const { jobId, agentEntityId, projectId, source } = args;

  const agentEntity = agentEntityId ? agentEntityService?.get(agentEntityId) : null;
  const project = projectId && projectService ? projectService.get(projectId) : null;

  try {
    const channel = channelService.createFromAgentInput(
      {
        serverId,
        name: agentEntity?.name ?? 'Job',
        systemPrompt: agentEntity?.systemPrompt ?? undefined,
        model: agentEntity?.model ?? undefined,
        character: (agentEntity?.character as any) ?? undefined,
        runtime: (agentEntity?.runtime as any) ?? 'peonbot',
        config: agentEntity?.config ?? undefined,
      },
      undefined,
      {
        startupTools: agentEntity?.enabledTools?.length ? agentEntity.enabledTools : ['terminal'],
        startingFolder: project?.startingFolder ?? undefined,
        startingCommand: agentEntity?.startingCommand ?? undefined,
      },
    );

    jobService.setChannelId(jobId, channel.id);
    eventBus?.emit('channel:change', channel, 'created');
    const chatCh = channelService.getChatChannel(channel.id);
    if (chatCh) eventBus?.emit('chat-channel:change', chatCh, 'created');

    // Dedicated workflow channel so the Graph/workflow panel has somewhere to
    // render (mirrors JobCreator / POST /jobs). Non-fatal on failure.
    try {
      createWorkflowChannel(db, jobId, serverId);
    } catch (wfErr: any) {
      console.error(`[provisionJobBackingChannel] workflow channel failed for ${jobId}:`, wfErr?.message);
    }

    // Fork the agent's master workflow into a per-job copy so the Graph tab
    // loads even if no trigger fires. Idempotent. Non-fatal on failure.
    if (workflowSvc && agentEntityId) {
      try {
        workflowSvc.forkForJob(jobId, agentEntityId);
      } catch (forkErr: any) {
        console.error(`[provisionJobBackingChannel] fork failed for ${jobId}:`, forkErr?.message);
      }
    }

    console.log(`[provisionJobBackingChannel] created channel ${channel.id} for job ${jobId} (source=${source})`);
    return channel.id;
  } catch (err: any) {
    console.error(`[provisionJobBackingChannel] failed for job ${jobId} (source=${source}):`, err?.message);
    return null;
  }
}
