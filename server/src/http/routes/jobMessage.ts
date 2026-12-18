import type { RouteDeps } from './deps.js';
import {
  driveJobMessage,
  type JobMessageDispatch,
  type JobMessageSender,
} from '../../services/coder/driveJobMessage.js';
import { NOTHING_PRIVATE, ONLY_ITS_MEMBER } from '../../services/privacy/JobPrivacy.js';

/** Why a message could not be put to a job at all; `status` is the HTTP answer. */
export interface JobMessageRefusal {
  status: 403 | 404 | 409 | 503;
  error: string;
  /** `job_private`: the job is another member's own (services/privacy/JobPrivacy.ts). */
  code?: 'job_private';
}


/**
 * Say something to a job's coder: the message lands in the job's chat and the
 * coder is driven to act on it, resuming one that is not running (and bringing
 * an archived job back). Every HTTP surface that speaks to a job — the job's
 * own message route, a person writing on the job's task — goes through here.
 *
 * Resolves to the dispatch (`dispatched: false` = recorded, but no run
 * started), or a refusal when there is no job, chat or coder to speak to.
 */
export async function messageJob(
  deps: Pick<RouteDeps, 'jobService' | 'channelService' | 'eventBus' | 'workflowSubsystem' | 'jobPrivacy'>,
  args: {
    jobId: string;
    instruction: string;
    sender: JobMessageSender;
    /** The member speaking (the request's user); null when nobody is signed in (`authMode: 'none'`). */
    actingUserId: string | null;
    /** Status summary the reopen leaves behind while the coder works. */
    reopenSummary: string;
    /** Short label for log lines. */
    logTag: string;
  },
): Promise<JobMessageDispatch | JobMessageRefusal> {
  const { jobService, channelService, eventBus } = deps;
  const triggerRouter = deps.workflowSubsystem?.triggerRouter;
  const workflowSvc = deps.workflowSubsystem?.workflowSvc;
  if (!jobService || !triggerRouter || !channelService) {
    return { status: 503, error: 'Coder messaging is not available on this server' };
  }

  const job = jobService.get(args.jobId);
  if (!job) return { status: 404, error: 'Job not found' };
  const privacy = deps.jobPrivacy ?? NOTHING_PRIVATE;
  if (!privacy.canAct(args.actingUserId, job.id, 'message')) {
    return { status: 403, error: ONLY_ITS_MEMBER, code: 'job_private' };
  }
  // Every coder job has a backing channel; one without it has no chat to
  // speak into and no live-coder path to drive.
  if (!job.channelId) return { status: 409, error: 'This job has no chat channel' };

  return driveJobMessage(
    { privacy, jobService, channelService, eventBus, triggerRouter, ...(workflowSvc ? { workflowSvc } : {}) },
    {
      job: { ...job, channelId: job.channelId },
      actingUserId: args.actingUserId,
      instruction: args.instruction,
      reopenSummary: args.reopenSummary,
      conversationId: `job-message:${job.id}`,
      logTag: args.logTag,
      sender: args.sender,
      // Every caller speaks for a person: the job's chat, a task comment, the
      // assistant's send_job_message on someone's behalf.
      origin: 'member',
    },
  );
}

export function isJobMessageRefusal(outcome: JobMessageDispatch | JobMessageRefusal): outcome is JobMessageRefusal {
  return 'error' in outcome && 'status' in outcome;
}
