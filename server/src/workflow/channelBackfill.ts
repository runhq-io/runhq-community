import type { DrizzleDb } from '../db/index.js';
import { jobs, chatChannels } from '../db/schema.js';
import { eq, and } from 'drizzle-orm';
import { ids } from '@runhq/server-shared';

export interface ChannelBackfillResult { added: number }

/**
 * Derive the canonical name for a job's workflow channel.
 */
export function workflowChannelName(jobId: string): string {
  return `wf-${jobId}`;
}

/**
 * Create a workflow channel for a single job. Returns the channel id.
 * Callers should emit 'chat-channel:change' on the event bus after this.
 */
export function createWorkflowChannel(db: DrizzleDb, jobId: string, serverId: string): string {
  const id = ids.chatChannel();
  const now = new Date();
  db.insert(chatChannels).values({
    id,
    serverId,
    name: workflowChannelName(jobId),
    type: 'workflow',
    isPrivate: false,
    sortOrder: 1,
    createdAt: now,
    updatedAt: now,
  }).run();
  return id;
}

/**
 * For every existing job, ensure a 'workflow' channel with the canonical name exists.
 * Idempotent — safe to run on every boot.
 */
export function backfillWorkflowChannels(db: DrizzleDb): ChannelBackfillResult {
  const jobRows = db.select().from(jobs).all();
  let added = 0;

  for (const j of jobRows) {
    const name = workflowChannelName(j.id);
    const existing = db.select().from(chatChannels)
      .where(and(
        eq(chatChannels.serverId, j.serverId),
        eq(chatChannels.name, name),
        eq(chatChannels.type, 'workflow'),
      ))
      .get();

    if (existing) continue;

    createWorkflowChannel(db, j.id, j.serverId);
    added++;
  }

  return { added };
}
