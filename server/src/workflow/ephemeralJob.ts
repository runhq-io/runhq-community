import type { JobService } from '../services/JobService.js';

export interface EphemeralJobOptions {
  agentId: string;
  serverId: string;
  label: string;
}

export interface EphemeralJobDeps {
  jobService: Pick<JobService, 'create'>;
}

/**
 * Create a lightweight ephemeral job for cron / webhook fires.
 *
 * Uses `serverId` as the `projectId` (consistent with how CronScheduler creates
 * jobs without a dedicated project context). Returns the created Job.
 */
export async function createEphemeralJob(
  deps: EphemeralJobDeps,
  opts: EphemeralJobOptions,
): Promise<{ id: string }> {
  return deps.jobService.create(
    {
      agentId: opts.agentId,
      projectId: opts.serverId,   // no dedicated project — scope to server
      name: opts.label,
    },
    opts.serverId,
    // untrusted defaults false: ephemeral cron/webhook jobs are not widget-driven
    // (no todo.sourceType). If a widget action ever triggers an ephemeral job,
    // derive untrusted here.
    null, // ephemeral workflow job — system-attributed
  );
}
