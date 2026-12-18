import { createEphemeralJob } from './ephemeralJob.js';
import type { CronOwner } from './cronOwner.js';
import type { TriggerRouter } from './triggerRouter.js';
import type { AgentEntityService } from '../services/AgentEntityService.js';
import type { JobService } from '../services/JobService.js';
import type { WorkflowRunService } from './runService.js';

/**
 * One cron fire, whoever delivered it: RunHQ's cloud scheduler through the
 * signed `/api/internal/cron-fire` route, or the in-process `LocalScheduler`.
 * Both call {@link createCronFireHandler}'s handler, so a fire means the same
 * thing in every edition.
 */
export interface CronFireRequest {
  owner: CronOwner;
  triggerNodeId: string;
  /** The instant the fire was due (ISO-8601). */
  fireTime: string;
}

/**
 * The one `reason` the handler reads rather than relays: a chat automation
 * whose channel does not exist here (deleted since the schedule was synced, or
 * synced by a different workspace) is NOT a skip — it is `not_found`, so the
 * scheduler sees a hard failure instead of quietly counting a fire that went
 * nowhere.
 *
 * Every other `accepted: false` is a skip and is relayed verbatim.
 */
export const CHAT_FIRE_UNKNOWN_CHANNEL = 'unknown_channel';

/**
 * What became of a fire.
 *
 *  - `accepted`    — something started (a workflow run, a chat turn, a deploy).
 *  - `skipped`     — a deliberate decline: the owner is busy (an active run, a
 *                    chat mid-turn) or has nothing due any more. The next fire
 *                    gets a fresh chance; nothing queues.
 *  - `not_found`   — the owner no longer exists here. The schedule is dead.
 *  - `not_enabled` — this server has not wired the subsystem that owner kind
 *                    needs. The schedule is fine; this process cannot run it.
 */
export type CronFireOutcome =
  | { status: 'accepted'; jobId?: string; channelId?: string; projectId?: string }
  | { status: 'skipped'; reason: string }
  | { status: 'not_found'; message: string }
  | { status: 'not_enabled'; message: string };

export interface CronFireHandlerDeps {
  triggerRouter: Pick<TriggerRouter, 'fireCron'>;
  agentEntities: Pick<AgentEntityService, 'get'>;
  jobService: Pick<JobService, 'get' | 'create'>;
  runService: Pick<WorkflowRunService, 'hasActiveForJob'>;
  /**
   * Fire one chat automation: an unattended turn in that chat. Resolves when
   * accepted, not when the turn ends.
   *
   * `automationId` is the schedule's `triggerNodeId` — one automation is one
   * schedule row, so the two are the same identifier by construction.
   *
   * Return `{ accepted: false, reason: CHAT_FIRE_UNKNOWN_CHANNEL }` when the
   * channel is unknown (→ `not_found`); any other `{ accepted: false, reason }`
   * is a skip, which is how a chat already busy with another turn declines a
   * fire rather than queueing one.
   *
   * Optional because the chat-automation subsystem is wired separately; an
   * unwired workspace answers `not_enabled` instead of pretending to have fired.
   */
  fireChatAutomation?: (input: {
    channelId: string;
    automationId: string;
    fireTime: string;
  }) => Promise<{ accepted: boolean; reason?: string }>;
  /**
   * Run a project's scheduled deploy (AutoDeployService.fire). Resolves once
   * the deploy has started or been declined, not when it finishes.
   *
   * `{ accepted: false, reason: 'unknown_project' }` → `not_found`; any other
   * decline (nothing scheduled any more, not due yet, waiting for a running
   * deploy) is a skip — the local timer or an earlier fire already handled it.
   *
   * Optional like `fireChatAutomation`: unwired answers `not_enabled`.
   */
  fireScheduledDeploy?: (projectId: string) => Promise<{ accepted: boolean; reason?: string }>;
}

export type CronFireHandler = (fire: CronFireRequest) => Promise<CronFireOutcome>;

/**
 * The fire itself, independent of how it was delivered. Resolves as soon as
 * the work has been STARTED (or declined) — a workflow run is kicked off
 * asynchronously, so a slow run never holds the scheduler.
 */
export function createCronFireHandler(deps: CronFireHandlerDeps): CronFireHandler {
  return async (fire) => {
    const { owner, triggerNodeId, fireTime } = fire;

    if (owner.kind === 'agent') {
      const agent = deps.agentEntities.get(owner.agentId);
      if (!agent) return { status: 'not_found', message: 'agent not found' };

      const job = await createEphemeralJob({ jobService: deps.jobService }, {
        agentId: owner.agentId,
        serverId: agent.serverId,
        label: `cron · ${fireTime}`,
      });

      // Fire-and-forget: the run starts asynchronously so the fire is answered
      // at once. Catching here keeps a failed run from becoming an unhandled
      // rejection that crashes the process.
      deps.triggerRouter.fireCron({
        jobId: job.id,
        agentId: owner.agentId,
        triggerNodeId,
        fireTime,
      }).catch(err => console.error('[cron-fire] async agent run failed:', err));

      return { status: 'accepted', jobId: job.id };
    }

    if (owner.kind === 'chat') {
      // A chat automation is not a workflow: there is no graph and no
      // ephemeral job. The fire is an unattended turn in the chat that armed
      // it, run by the chat-automation subsystem.
      const channelId = owner.channelId;
      if (!deps.fireChatAutomation) {
        return { status: 'not_enabled', message: 'chat automations are not enabled on this server' };
      }
      const result = await deps.fireChatAutomation({ channelId, automationId: triggerNodeId, fireTime });
      if (result.accepted) return { status: 'accepted', channelId };
      if (result.reason === CHAT_FIRE_UNKNOWN_CHANNEL) return { status: 'not_found', message: 'chat channel not found' };

      // Not accepted, but not an error either — the chat is busy with another
      // turn. Skip rather than queue, for exactly the reason the job-owner
      // branch below skips: an every-minute schedule with a five-minute turn
      // must not build a backlog. The next fire gets a fresh chance.
      console.warn(`[cron-fire] skipping chat ${channelId} — ${result.reason ?? 'not accepted'}`);
      return { status: 'skipped', reason: result.reason ?? 'not_accepted' };
    }

    if (owner.kind === 'project') {
      const projectId = owner.projectId;
      if (!deps.fireScheduledDeploy) {
        return { status: 'not_enabled', message: 'scheduled deploys are not enabled on this server' };
      }
      const result = await deps.fireScheduledDeploy(projectId);
      if (result.accepted) return { status: 'accepted', projectId };
      if (result.reason === 'unknown_project') return { status: 'not_found', message: 'project not found' };
      return { status: 'skipped', reason: result.reason ?? 'not_accepted' };
    }

    // owner.kind === 'job' — job-scoped cron: run the existing job's graph.
    const jobId = owner.jobId;
    const job = deps.jobService.get(jobId);
    if (!job) return { status: 'not_found', message: 'job not found' };

    if (deps.runService.hasActiveForJob(jobId)) {
      // The previous fire's run is still in flight. Skip rather than queue —
      // queueing on a misconfigured every-minute cron with a 5-min workflow
      // would build unbounded backlog. The next eligible cron tick will fire
      // a new run if the job has gone idle by then.
      console.warn(`[cron-fire] skipping ${jobId} — active run in progress`);
      return { status: 'skipped', reason: 'active_run' };
    }

    deps.triggerRouter.fireCron({
      jobId,
      agentId: job.agentId ?? null,
      triggerNodeId,
      fireTime,
    }).catch(err => console.error('[cron-fire] async job run failed:', err));

    return { status: 'accepted', jobId };
  };
}
