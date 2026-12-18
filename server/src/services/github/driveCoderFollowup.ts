/**
 * driveCoderFollowup — the one place that drives a coder job to carry out a
 * GitHub follow-up (resolve merge conflicts, fix audit findings, sync the local
 * base branch) by delivering an instruction to its live coder.
 *
 * Why this exists (the bug it fixes):
 *
 * The follow-up endpoints reopen the job and WRITE the instruction into the job
 * channel — but writing a channel message does NOT drive the coder. A coder only
 * acts when a workflow RUN reaches a `live-coder` node, and that node is only
 * reachable from a `chat-message` (or legacy `widget-message`) trigger. So the
 * dispatch is a fire of that message trigger.
 *
 * Coder graphs created before the live-coder feature shipped have only
 * `job-started → terminal` and NO message trigger (see
 * {@link addChatMessageTriggerToDefinition} and the one-time migration that
 * backfills them). On such a job, `fire*Message` finds no trigger node and
 * returns null: the endpoint reports `dispatched: false` and the instruction
 * sits in the channel unread — the "Resolve conflicts does nothing" symptom.
 * (Note: those same jobs also can't be driven by ordinary live-chat, for the
 * exact same reason.)
 *
 * The fix: when firing the message trigger yields no run because the graph has
 * no such trigger, backfill the `chat-message → live-coder` path into the job's
 * forked workflow — the SAME augmentation the migration performs — persist it
 * (which also repairs normal live-chat for the job), then fire the chat-message
 * trigger. Firing `job-started` is NOT a substitute: it re-runs the terminal
 * with the task details and never delivers this instruction to the coder.
 *
 * A fire that THROWS (e.g. the server is at `MAX_ACTIVE_RUNS_PER_SERVER`) is a
 * capacity error, not a missing-trigger one — a backfill+retry would hit the
 * same wall, so we surface it as an honest non-dispatch instead of retrying.
 */
import type { WorkflowDefinition } from '@runhq/server-protocol';
import type { LiveMessageOrigin } from '../../workflow/executors/liveCoderDelivery.js';
import { jobHasChatMessageTrigger, type ChatMessageTriggerDeps } from '../liveChatBridge.js';
import { addChatMessageTriggerToDefinition } from '../../workflow/migrateChatMessageTrigger.js';
import { RunCapacityError } from '../../workflow/resourceCaps.js';

/** The framed-message actor carried into the trigger input. */
export interface FollowupActor {
  externalUserId: string;
  name?: string | null;
}

interface FireArgs {
  jobId: string;
  agentId: string | null;
  message: string;
  origin: LiveMessageOrigin;
  actor: FollowupActor;
  conversationId: string;
  /** Who drives the coder (a member's own message), or null: RunHQ itself (a follow-up), which drives no private job. */
  actingUserId: string | null;
}

/** The two message-trigger fire paths used to drive a coder (from TriggerRouter). */
export interface CoderFollowupTriggerRouter {
  fireChatMessage(args: FireArgs): Promise<string | null>;
  fireWidgetMessage(args: FireArgs): Promise<string | null>;
}

/** The slice of WorkflowService this needs: read the fork, persist a backfill. */
export interface CoderFollowupWorkflowSvc extends ChatMessageTriggerDeps {
  forkForJob(jobId: string, agentId: string | null): { definition: WorkflowDefinition };
  saveJobWorkflow(jobId: string, definition: WorkflowDefinition): unknown;
}

export interface DriveCoderFollowupDeps {
  triggerRouter: CoderFollowupTriggerRouter;
  /** Absent on servers without the workflow subsystem — then no backfill is possible. */
  workflowSvc?: CoderFollowupWorkflowSvc;
}

export interface DriveCoderFollowupArgs extends FireArgs {
  /** Short label for log lines: 'resolve-conflicts' | 'audit-fix' | 'base-sync'. */
  logTag: string;
}

/**
 * Why a follow-up drove no run:
 *  - `capacity` — the server is at its run limit (`RunCapacityError`); a
 *    moment's state, worth asking again;
 *  - `not_driveable` — the job has no coder a message can reach (not a coder
 *    graph, no workflow subsystem);
 *  - `failed` — the run could not be enqueued for any other reason.
 */
export type FollowupNotDriven = 'capacity' | 'not_driveable' | 'failed';

/** A follow-up's drive: the run it dispatched, or why there is none. */
export type CoderFollowupDrive = { runId: string } | { runId: null; notDriven: FollowupNotDriven };

const notDriven = (err: unknown): CoderFollowupDrive =>
  ({ runId: null, notDriven: err instanceof RunCapacityError ? 'capacity' : 'failed' });

/**
 * Deliver `message` to the job's coder, backfilling a missing message trigger
 * first if that is what's blocking delivery. Returns the run id when a run was
 * dispatched, or why the coder could not be driven ({@link FollowupNotDriven}).
 */
export async function driveCoderFollowup(
  deps: DriveCoderFollowupDeps,
  args: DriveCoderFollowupArgs,
): Promise<CoderFollowupDrive> {
  const { triggerRouter, workflowSvc } = deps;
  const { jobId, agentId, message, origin, actor, conversationId, logTag, actingUserId } = args;
  const fireArgs: FireArgs = { jobId, agentId, message, origin, actor, conversationId, actingUserId };

  // First attempt: fire whichever message trigger the graph already has. The
  // chat-message trigger is the unified live-coder path; a legacy graph that has
  // only a widget-message trigger falls back to it.
  const useChatTrigger = !!workflowSvc && jobHasChatMessageTrigger(workflowSvc, jobId, agentId);
  try {
    const runId = useChatTrigger
      ? await triggerRouter.fireChatMessage(fireArgs)
      : await triggerRouter.fireWidgetMessage(fireArgs);
    if (runId != null) return { runId };
  } catch (err) {
    // A fire only throws once a trigger was found and enqueue failed (capacity /
    // engine error). Retrying after a backfill would hit the same wall.
    console.error(`[${logTag}] failed to drive coder for job ${jobId}:`, err);
    return notDriven(err);
  }

  // No message-trigger node in this job's graph. Backfill the chat-message →
  // live-coder path (repairs live-chat for this job too), then fire it.
  if (!workflowSvc || !backfillChatMessageTrigger(workflowSvc, jobId, agentId, logTag)) {
    return { runId: null, notDriven: 'not_driveable' };
  }
  try {
    const runId = await triggerRouter.fireChatMessage(fireArgs);
    return runId != null ? { runId } : { runId: null, notDriven: 'not_driveable' };
  } catch (err) {
    console.error(`[${logTag}] failed to drive coder after backfilling chat trigger for job ${jobId}:`, err);
    return notDriven(err);
  }
}

/**
 * Add and persist the `chat-message → live-coder` path to a coder graph that
 * lacks it. Returns true when a backfill was applied, false when none was needed
 * or possible (already present, or not a coder graph — a plain non-coder job has
 * no live-coder to drive).
 */
function backfillChatMessageTrigger(
  workflowSvc: CoderFollowupWorkflowSvc,
  jobId: string,
  agentId: string | null,
  logTag: string,
): boolean {
  try {
    const jw = workflowSvc.forkForJob(jobId, agentId);
    const augmented = addChatMessageTriggerToDefinition(JSON.stringify(jw.definition));
    if (augmented == null) return false; // already has a chat trigger, or not a coder graph
    workflowSvc.saveJobWorkflow(jobId, JSON.parse(augmented) as WorkflowDefinition);
    return true;
  } catch (err) {
    console.error(`[${logTag}] failed to backfill chat-message trigger for job ${jobId}:`, err);
    return false;
  }
}
