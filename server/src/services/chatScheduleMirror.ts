/**
 * A chat's armed schedules, as the cloud cron mirror wants them.
 *
 * A chat automation that waits for a TIME cannot be a timer in this process:
 * a workspace machine suspends when idle, so at 9am there is nobody here to
 * fire it. The schedule therefore lives in the cloud
 * (`workflow_cron_schedules`), and the BE wakes this machine to deliver the
 * fire. `CronSyncClient` is the one road there, and this module is the
 * translation at its near end.
 *
 * Two rules the shape encodes, both load-bearing:
 *
 *  - **The push is the COMPLETE set.** /be REPLACES an owner's schedules, so
 *    an automation left out of the payload is a deleted row. That is why the
 *    caller reads every armed schedule of the channel rather than pushing the
 *    one that just changed — a delete has nothing to push otherwise.
 *  - **`workflowVersion` is 0.** It is a workflow graph's version, and a chat
 *    has no graph. Zero is the same synthetic "no upstream master" convention
 *    `WorkflowService.forkForJob` uses for an agent-less fork.
 *
 * An automation's id IS its `triggerNodeId`: one automation is one schedule
 * row, so `/api/internal/cron-fire` can hand the id straight back and the
 * runner can look it up.
 */

import type { ChatAutomation } from '@runhq/server-protocol';
import type { WorkflowSchedule } from '../edition/contracts.js';

/** An instant crosses the wire as ISO-8601 — the only reading two clocks agree on. */
function iso(at: number): string {
  return new Date(at).toISOString();
}

/**
 * One automation as a schedule row, or null when it is not an armed schedule
 * (a trigger, a disabled row, a schedule whose spec did not survive a read).
 */
export function toCronSyncSchedule(automation: ChatAutomation): WorkflowSchedule | null {
  if (automation.kind !== 'schedule' || !automation.enabled) return null;
  const schedule = automation.schedule;
  if (!schedule) return null;

  if (schedule.runAt !== undefined && schedule.runAt !== null) {
    return { triggerNodeId: automation.id, runAt: iso(schedule.runAt), oneShot: true };
  }
  if (!schedule.cron) return null;
  return {
    triggerNodeId: automation.id,
    schedule: schedule.cron,
    ...(schedule.timezone ? { timezone: schedule.timezone } : {}),
    ...(schedule.startsAt !== undefined && schedule.startsAt !== null ? { startsAt: iso(schedule.startsAt) } : {}),
    ...(schedule.endsAt !== undefined && schedule.endsAt !== null ? { endsAt: iso(schedule.endsAt) } : {}),
  };
}

/** Every armed schedule of a set of automations, in mirror form. */
export function chatCronSchedules(automations: ChatAutomation[]): WorkflowSchedule[] {
  const out: WorkflowSchedule[] = [];
  for (const automation of automations) {
    const row = toCronSyncSchedule(automation);
    if (row) out.push(row);
  }
  return out;
}

/** Group a server's automations by the chat they are armed on. */
export function groupByChannel(automations: ChatAutomation[]): Map<string, ChatAutomation[]> {
  const byChannel = new Map<string, ChatAutomation[]>();
  for (const automation of automations) {
    const list = byChannel.get(automation.channelId);
    if (list) list.push(automation);
    else byChannel.set(automation.channelId, [automation]);
  }
  return byChannel;
}
