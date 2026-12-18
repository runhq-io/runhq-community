import { z } from 'zod';

/**
 * Discriminator for cron schedules. A cron is owned by exactly one entity:
 *
 *  - an AGENT  — template cron: a fire creates a new job forked from the
 *                agent's master workflow;
 *  - a JOB     — job-scoped cron: a fire re-runs that existing job's graph;
 *  - a CHAT    — chat automation: a fire starts an unattended turn in that
 *                agent chat. One automation is one schedule row, and the
 *                automation's id IS the row's `triggerNodeId` — which is why
 *                the existing `(server_id, owner, trigger_node_id)` uniqueness
 *                is exactly right for a chat that owns many automations.
 *  - a PROJECT — the deploy a project scheduled after work landed on the
 *                branch it deploys (AutoDeployService): a fire runs it. One
 *                row per project, a one-shot at the deploy's time.
 *
 * This module is the single source of truth for the wire shape used both
 * outbound (CronSyncClient → /be cron-sync) and inbound (/be → cron-fire
 * route). The corresponding type lives in the RunHQ cloud API — THE TWO
 * DEFINITIONS MUST STAY STRUCTURALLY IDENTICAL. They are two files rather
 * than one shared module because the workspace server and /be are separate
 * deployables that do not share a package; a change here is a change there.
 */
export const cronOwnerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('agent'), agentId:   z.string().min(1) }),
  z.object({ kind: z.literal('job'),   jobId:     z.string().min(1) }),
  z.object({ kind: z.literal('chat'),  channelId: z.string().min(1) }),
  z.object({ kind: z.literal('project'), projectId: z.string().min(1) }),
]);

export type CronOwner = z.infer<typeof cronOwnerSchema>;
