import type { WorkflowSchedule } from '../edition/contracts.js';

/**
 * The cron schedules a workflow definition declares: one per `trigger` node of
 * kind `cron` that names a schedule. What every `Scheduler` is synced with when
 * a workflow is saved, forked or reset.
 */
export function extractCronSchedules(definition: { nodes: unknown[] }): WorkflowSchedule[] {
  const schedules: WorkflowSchedule[] = [];
  for (const n of definition.nodes as Array<{ type: string; id: string; data: Record<string, unknown> }>) {
    if (n.type === 'trigger' && (n.data as { kind?: string }).kind === 'cron') {
      const data = n.data as { schedule?: string; timezone?: string };
      if (typeof data.schedule === 'string' && data.schedule.length > 0) {
        schedules.push({
          triggerNodeId: n.id,
          schedule: data.schedule,
          ...(data.timezone ? { timezone: data.timezone } : {}),
        });
      }
    }
  }
  return schedules;
}
