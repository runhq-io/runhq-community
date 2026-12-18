/**
 * driveJobMessage — the one way anything other than a person's own keyboard
 * puts a message into a job's chat and gets its coder to act on it.
 *
 * Writing into a job's channel does NOT drive its coder: a coder only moves
 * when a workflow run reaches a `live-coder` node, and that node is reachable
 * only from a message trigger (see {@link driveCoderFollowup}). The node then
 * decides how to deliver — keystroke-inject into a coder that is alive, or run
 * the resume command for one that is not. So "talk to the job" and "resume the
 * job" are not two things a caller has to choose between: they are this call.
 *
 * The shape is always the same, and it used to be spelled out inline in every
 * caller (audit-fix, resolve-conflicts, base-sync):
 *
 *   reopen the job → record the message in its channel → drive its coder →
 *   put the job back exactly as it was if nothing started.
 *
 * A dispatch that fails must leave the world as it found it. The job is
 * reopened optimistically because the run that follows is what drives it back
 * to `working`; when no run starts (no coder graph, the server is at its run
 * cap, the trigger threw) the snapshot taken before the reopen is restored —
 * including `result`/`error`, which the reopen clears. A job left reading "at
 * work" with no coder behind it silently switches every automatic follow-up
 * off for its branch.
 *
 * Conversely a job this DID drive is unarchived: the archive is what hides a
 * finished job from the jobs list, and a job with a coder running in it must
 * be somewhere the person can watch. Only on a real dispatch — a failed one
 * leaves the archive alone, so nothing resurfaces for a coder that never ran.
 */
import type { JobStatus } from '@runhq/server-protocol';
import type { LiveMessageOrigin } from '../../workflow/executors/liveCoderDelivery.js';
import { driveCoderFollowup, type CoderFollowupTriggerRouter, type CoderFollowupWorkflowSvc, type FollowupNotDriven } from '../github/driveCoderFollowup.js';
import { assertMayActOnJob, type JobActGuard } from '../privacy/JobPrivacy.js';

/** The job fields a drive reads: what it reopens, and what it must be able to put back. */
export interface DrivableJob {
  id: string;
  /** The chat channel the message is recorded in. Resolved by the caller — a job without one cannot be spoken to. */
  channelId: string;
  agentId?: string | null;
  status: JobStatus;
  statusSummary?: string | null;
  result?: string | null;
  error?: string | null;
  archivedAt?: number | null;
}

/** The slice of JobService a drive needs: reopen, restore, unhide, and re-read
 *  the row it changed (the broadcast must carry the row as it now stands, not
 *  the stale copy the caller resolved). */
export interface DriveJobMessageJobService {
  get(id: string): unknown;
  updateStatus(
    id: string,
    status: JobStatus,
    fields?: { statusSummary?: string | null; result?: string | null; error?: string | null },
  ): unknown;
  unarchive(jobId: string): boolean;
}

/** The slice of ChannelService a drive needs to record its message. The return
 *  values are only forwarded to the (loosely-typed) event bus. */
export interface DriveJobMessageChannelService {
  addConversationMessage(channelId: string, role: 'user', content: string, metadata?: Record<string, unknown>): unknown;
  addChatMessage(channelId: string, userId: string, userName: string, content: string): unknown;
}

/** Minimal event emitter — optional, mirrors the routes' `eventBus?.emit(...)`. */
export interface DriveJobMessageEventBus {
  emit(event: string, ...args: unknown[]): unknown;
}

export interface DriveJobMessageDeps {
  /**
   * Who may act on which job (services/privacy/JobPrivacy.ts): a private job's coder drives its member's own browser,
   * so nothing reaches it but its member's own words. Required, so no caller can forget it.
   */
  privacy: JobActGuard;
  jobService: DriveJobMessageJobService;
  channelService: DriveJobMessageChannelService;
  eventBus?: DriveJobMessageEventBus | null;
  triggerRouter: CoderFollowupTriggerRouter;
  /** Absent on servers without the workflow subsystem — then no coder can be driven. */
  workflowSvc?: CoderFollowupWorkflowSvc;
}

/** Who the message is attributed to (a person for a chat message, a system actor for an automatic follow-up). */
export interface JobMessageSender {
  senderId: string;
  senderName: string;
}

/** A dispatched (or attempted) message. `dispatched` is false when the coder
 *  couldn't be driven (not a coder graph, capacity, etc.) — the message is
 *  still recorded in the channel — and `notDriven` then says which. */
export interface JobMessageDispatch {
  jobId: string;
  channelId: string;
  dispatched: boolean;
  /** The run carrying the message to the coder; present exactly when `dispatched` is true. */
  runId?: string;
  /** Why no run started; present exactly when `dispatched` is false. */
  notDriven?: FollowupNotDriven;
}

export interface DriveJobMessageArgs {
  job: DrivableJob;
  /** What the coder is told, verbatim. */
  instruction: string;
  /** The status summary the reopen leaves behind while the coder works. */
  reopenSummary: string;
  /** Names the conversation this message belongs to, for the trigger input. */
  conversationId: string;
  /** Short label for log lines: 'audit-fix' | 'resolve-conflicts' | 'job-message'. */
  logTag: string;
  sender: JobMessageSender;
  /**
   * The member this message is put to the job for — the person who wrote it, pressed the button or armed the
   * automation — or null for RunHQ itself. Decides whether it may reach a private job at all (JobActGuard); never
   * taken from `sender`, which is only how the message is signed.
   */
  actingUserId: string | null;
  /**
   * Who is speaking: a teammate (`member`) or RunHQ's own follow-up (`runhq`).
   * Decides how the coder is told to answer — see LiveMessageOrigin.
   */
  origin: Exclude<LiveMessageOrigin, 'widget'>;
}

/**
 * Reopen `job`, record `instruction` in its channel (visible in the live chat,
 * exactly as a human chat message would arrive), then drive its coder to act on
 * it — resuming a coder that is not running. Returns whether a run was actually
 * dispatched; callers must say so rather than claim the message landed. Throws JobPrivacyError (403) when the
 * acting member may not act on the job.
 */
export async function driveJobMessage(
  deps: DriveJobMessageDeps,
  args: DriveJobMessageArgs,
): Promise<JobMessageDispatch> {
  const { jobService, channelService, eventBus, triggerRouter, workflowSvc } = deps;
  const { job, instruction, reopenSummary, conversationId, logTag, sender, origin } = args;
  const channelId = job.channelId;
  // Before anything changes: a refused message must leave no trace in the job (no reopen, no chat line, no run).
  assertMayActOnJob(deps.privacy, args.actingUserId, job.id, 'message');

  // Snapshot everything the reopen is about to overwrite, BEFORE overwriting it — so
  // the rollback below restores the state the job was actually in, not whatever the
  // reopen left. (The reopen clears `result`/`error` as well as the status; restoring
  // only the status would quietly destroy a completed job's stored outcome on an
  // ordinary run-cap failure.)
  const previousStatus = job.status;
  const previousSummary = job.statusSummary ?? null;
  const previousResult = job.result ?? null;
  const previousError = job.error ?? null;

  // Reopen so the job no longer reads as completed while the coder works; the
  // trigger below drives it back to running via the workflow engine.
  const reopened = jobService.updateStatus(job.id, 'idle', {
    statusSummary: reopenSummary,
    result: null,
    error: null,
  });
  if (reopened) eventBus?.emit('job:change', reopened, 'updated');

  // Persist the message into the job channel (visible in the live chat) and
  // emit the live event, matching how a human chat message reaches the coder.
  try {
    if (job.agentId) {
      channelService.addConversationMessage(channelId, 'user', instruction, { senderId: sender.senderId, senderName: sender.senderName });
      eventBus?.emit('agent:message', channelId, { role: 'user', content: instruction, senderId: sender.senderId, senderName: sender.senderName });
    } else {
      const msg = channelService.addChatMessage(channelId, sender.senderId, sender.senderName, instruction);
      eventBus?.emit('chat:message', channelId, msg);
    }
  } catch (err) {
    console.warn(`[${logTag}] could not persist instruction into channel ${channelId}:`, err);
  }

  const actor = { externalUserId: sender.senderId, name: sender.senderName };
  const drive = await driveCoderFollowup(
    { triggerRouter, ...(workflowSvc ? { workflowSvc } : {}) },
    { jobId: job.id, agentId: job.agentId ?? null, message: instruction, origin, actor, conversationId, logTag, actingUserId: args.actingUserId },
  );
  const runId = drive.runId;

  // Nothing started (the server is at its run cap, the job isn't a coder graph, the
  // trigger threw). We reopened the job optimistically a moment ago — put it back.
  //
  // Leaving it reopened is not a cosmetic wart. The job would sit reading as "at
  // work" with no coder behind it, and because every AUTOMATIC follow-up only ever
  // acts on a COMPLETED job, that stranded status silently switches auto-fix and
  // auto-resolve off for the branch until a human notices.
  if (reopened && runId == null) {
    const restored = jobService.updateStatus(job.id, previousStatus, {
      statusSummary: previousSummary,
      result: previousResult,
      error: previousError,
    });
    if (restored) eventBus?.emit('job:change', restored, 'updated');
    console.warn(`[${logTag}] no run started for job ${job.id} — restored it to ${previousStatus}`);
  }

  // A coder is running in it now: bring it back where the person can watch it.
  // Broadcast the re-read row — spreading the caller's copy would put the
  // pre-reopen status back on every client that hears it.
  if (runId != null && job.archivedAt != null && jobService.unarchive(job.id)) {
    const unhidden = jobService.get(job.id);
    if (unhidden) eventBus?.emit('job:change', unhidden, 'updated');
  }

  return drive.runId != null
    ? { jobId: job.id, channelId, dispatched: true, runId: drive.runId }
    : { jobId: job.id, channelId, dispatched: false, notDriven: drive.notDriven };
}
