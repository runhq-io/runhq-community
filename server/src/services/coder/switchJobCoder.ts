/**
 * switchJobCoder — move a job from Claude Code to Codex, or back, in place.
 *
 * Why it exists: a coder that hits its usage limit (Claude Code, mid-ticket)
 * used to force a NEW job to carry on with the other one — a new worktree, a
 * new chat, the partial work stranded in the old one. The job is the unit
 * people care about (its branch, its worktree, its chat, its place under a
 * ticket); the coder is how it gets done. So the coder is swapped under the
 * job.
 *
 * What a switch is, in order — and the order is the contract:
 *
 *  1. Refuse early when it cannot work: the target coder cannot run this job
 *     (its CLI is not signed in on this server and the job's project sends it
 *     to no coder gateway), a run is in flight, the graph launches no coder, or the
 *     job already runs that coder. Nothing has been touched at this point.
 *  2. Stop the running coder: the chat-owned Claude process (when the job
 *     was launched in the Chat view) and any coder TUI in the job's
 *     terminals. Awaited — the next launch must find a free PTY and a
 *     released transcript.
 *  3. Rewrite the job's forked workflow to the other coder
 *     (`switchCoderInDefinition`) and save it. From here every reader of
 *     the engine — the pane's Terminal/Chat switch, the Run/Resume label,
 *     the kickoff, live-message delivery — sees the new coder.
 *  4. Start the new coder, unless the job is finished or still queued
 *     (a queued job starts on the new coder when the box has room; a
 *     finished one starts on it at the next Run or message). Started the
 *     way the Run button starts it: when the new coder already holds a
 *     conversation for this task (a switch back), it is resumed with a
 *     handoff note through the live-message path; otherwise the
 *     job-started kickoff launches it on the ticket itself.
 *
 * What a switch is NOT: a transfer of the conversation. Claude's transcript
 * and Codex's rollout are each CLI's own; the new coder starts from the task
 * and the worktree as they stand. The UI says so before the person confirms.
 */
import { CODER_KIND_LABEL, CODER_SWITCH_STARTS_FROM, type Job, type JobCoderDisposition, type JobStatus, type WorkflowDefinition } from '@runhq/server-protocol';
import { switchCoderInDefinition, type CoderKind } from '../../workflow/switchJobCoder.js';
import type { StopJobCodersResult } from './stopJobCoders.js';
import { driveJobMessage, type DriveJobMessageChannelService } from './driveJobMessage.js';
import { ONLY_ITS_MEMBER, type JobActGuard } from '../privacy/JobPrivacy.js';
import type { CoderFollowupTriggerRouter, CoderFollowupWorkflowSvc as CoderFollowupWorkflowSvcLike } from '../github/driveCoderFollowup.js';

export type { CoderKind };

/** The job slice a switch reads and writes — a superset of what the message drive needs. */
export interface SwitchJobCoderJobService {
  get(id: string): Job | null;
  updateStatus(id: string, status: JobStatus, fields?: { statusSummary?: string | null; result?: string | null; error?: string | null }): Job | null;
  unarchive(jobId: string): boolean;
  /** The model picked in New job belongs to the coder it was picked for (JobService.clearCoderModel). */
  clearCoderModel(id: string): void;
}

/** The workflow slice: the job's own graph (forked on first read, like every other reader), and its save. */
export interface SwitchJobCoderWorkflowSvc {
  forkForJob(jobId: string, agentId: string | null): { definition: WorkflowDefinition };
  saveJobWorkflow(jobId: string, definition: WorkflowDefinition): { updatedAt: number };
}

export interface SwitchJobCoderDeps {
  /** Who may act on which job (services/privacy/JobPrivacy.ts): switching a private job's coder is its member's alone. */
  privacy: JobActGuard;
  jobService: SwitchJobCoderJobService;
  /** The job's chat, where the handoff note is recorded for the resume branch. */
  channelService: DriveJobMessageChannelService;
  workflowSvc: SwitchJobCoderWorkflowSvc;
  runSvc: { hasActiveForJob(jobId: string): boolean };
  triggerRouter: CoderFollowupTriggerRouter & {
    fireManual(args: { jobId: string; agentId: string | null }): Promise<string | null>;
  };
  /** The run's own start-or-resume answer for the job, read AFTER the rewrite. */
  jobCoderDisposition?: (jobId: string) => JobCoderDisposition | null;
  /**
   * Can this coder run this job: is its CLI signed in on this server, or does
   * the job's project send it to a coder gateway (services/coderGateway), which
   * needs no sign-in? A coder that cannot is not switched to.
   */
  coderReady: (kind: CoderKind, job: Job) => boolean;
  /**
   * Close every chat session that is the job's coder or views it — a
   * chat-owned process (live or exited), a mirror of a terminal's TUI — and
   * return their instance ids WITHOUT announcing them: the switch announces
   * them itself, after the new coder is known (see step 3).
   */
  closeChatCoder?: (job: Job, reason: string) => Promise<string[]>;
  /** Stop every coder TUI in the job's terminals; resolves once they are gone. */
  stopTerminalCoders?: (jobId: string) => Promise<StopJobCodersResult>;
  eventBus?: { emit(event: string, ...args: unknown[]): unknown } | null;
}

export interface SwitchJobCoderArgs {
  jobId: string;
  kind: CoderKind;
  /** Who asked — named on the handoff message the resumed coder reads. */
  actor: { userId: string; name?: string | null };
}

export type SwitchJobCoderRefusal = 'not_found' | 'job_private' | 'not_logged_in' | 'active_run' | 'no_coder' | 'already' | 'could_not_stop';

export type SwitchJobCoderOutcome =
  | {
      ok: true;
      job: Job;
      from: CoderKind;
      to: CoderKind;
      /** What a Run press will now do — resume the new coder's conversation, or start. */
      coder: JobCoderDisposition | null;
      /** Whether the new coder was set to work as part of the switch. */
      started: boolean;
      runId: string | null;
      /** The coders that were running and were stopped. */
      stopped: CoderKind[];
    }
  | { ok: false; code: SwitchJobCoderRefusal; message: string };


/** What the resumed coder is told when it takes the task back over. */
export function handoffMessage(from: CoderKind, to: CoderKind): string {
  return (
    `You are taking this task back over from ${CODER_KIND_LABEL[from]}, which worked on it after your last turn. ` +
    `Its conversation is not visible to you. Review the current state of the branch (git status, git diff, recent commits) ` +
    `before continuing, and carry on from there as ${CODER_KIND_LABEL[to]}.`
  );
}

export async function switchJobCoder(deps: SwitchJobCoderDeps, args: SwitchJobCoderArgs): Promise<SwitchJobCoderOutcome> {
  const { jobId, kind, actor } = args;
  const job = deps.jobService.get(jobId);
  if (!job) return { ok: false, code: 'not_found', message: 'Job not found' };
  if (!deps.privacy.canAct(actor.userId, job.id, 'act')) {
    return { ok: false, code: 'job_private', message: ONLY_ITS_MEMBER };
  }

  if (!deps.coderReady(kind, job)) {
    return { ok: false, code: 'not_logged_in', message: `${CODER_KIND_LABEL[kind]} is not signed in on this server` };
  }
  if (deps.runSvc.hasActiveForJob(jobId)) {
    return { ok: false, code: 'active_run', message: 'A run is in progress for this job. Wait for it to finish before switching coder.' };
  }

  const fork = deps.workflowSvc.forkForJob(jobId, job.agentId ?? null);
  const rewrite = switchCoderInDefinition(fork.definition, kind);
  if (!rewrite) return { ok: false, code: 'no_coder', message: 'This job does not run a coder' };
  if (rewrite.from === kind) {
    return { ok: false, code: 'already', message: `This job already runs ${CODER_KIND_LABEL[kind]}` };
  }
  const from = rewrite.from;
  const reason = `Switching coder from ${CODER_KIND_LABEL[from]} to ${CODER_KIND_LABEL[kind]}`;

  // 2. The old coder goes first, and we wait for it. A stop that cannot vouch
  // for the PTY — the process table could not be read, or a pid outlived
  // SIGKILL — is a refusal, not a warning: the launch below would be typed
  // straight into whatever TUI is still there, and everything the ownership
  // record exists to prevent would follow.
  const closedChats = (await deps.closeChatCoder?.(job, reason)) ?? [];
  // A viewer whose chat attachment disappears opens whatever the pane offers
  // for the coder it believes the job runs. Told before the graph says
  // otherwise, it would re-open the OLD coder at once (a fresh mirror of the
  // TUI still being stopped). So the closes are announced only once the
  // outcome is known: after the new graph on success, at once on a refusal.
  const announceClosedChats = () => {
    for (const id of closedChats) deps.eventBus?.emit('instance:closed', job.channelId ?? '', id);
  };
  const stop = await deps.stopTerminalCoders?.(jobId);
  const refusal =
    stop && !stop.probed ? 'Could not check whether a coder is still running in this job\'s terminal on this host'
    : stop && stop.survivors.length > 0 ? `${CODER_KIND_LABEL[from]} is still running in this job's terminal and could not be stopped`
    : stop && stop.starting.length > 0 ? `${CODER_KIND_LABEL[from]} is still starting in this job's terminal — try again in a moment`
    : null;
  if (refusal) {
    announceClosedChats();
    return { ok: false, code: 'could_not_stop', message: refusal };
  }
  const stopped = stop?.stopped ?? [];

  // 3. The graph is the engine; save it and tell every viewer of the graph —
  // then retire the old coder's chats, which viewers now read against it.
  const saved = deps.workflowSvc.saveJobWorkflow(jobId, rewrite.definition);
  deps.jobService.clearCoderModel(jobId);
  deps.eventBus?.emit('jobWorkflow.updated', jobId, saved.updatedAt, job.channelId ?? '');
  announceClosedChats();

  // 4. Start it — or leave a finished/queued job as it is. A job created for
  // the Chat view keeps that: both coders have a chat backend, and the run's
  // chat-owned launch picks the right one from the graph.
  let runId: string | null = null;
  let started = false;
  if (CODER_SWITCH_STARTS_FROM.has(job.status)) {
    // The old coder's status and summary describe a coder that no longer
    // exists ("needs your input: usage limit reached"); the switch replaces
    // them, and the run drives the job on from idle as any start does.
    const switching = deps.jobService.updateStatus(jobId, 'idle', { statusSummary: `Switching to ${CODER_KIND_LABEL[kind]}…`, error: null });
    const disposition = deps.jobCoderDisposition?.(jobId) ?? null;
    try {
      if (disposition?.resumes && job.channelId) {
        // The new coder already holds a conversation for this task (a switch
        // back): continue it with a handoff. Driven the way any message to a
        // job is — recorded in its chat where the person can read what the
        // coder was told, a missing chat-message path backfilled, an
        // archived job brought back — rather than fired at the trigger
        // directly, which does none of those.
        const drive = await driveJobMessage(
          {
            privacy: deps.privacy,
            jobService: deps.jobService,
            channelService: deps.channelService,
            eventBus: deps.eventBus,
            triggerRouter: deps.triggerRouter,
            // The drive's own slice: read the graph and persist a backfilled chat-message path.
            workflowSvc: deps.workflowSvc as CoderFollowupWorkflowSvcLike,
          },
          {
            job: { ...(switching ?? job), channelId: job.channelId },
            instruction: handoffMessage(from, kind),
            reopenSummary: `Switching to ${CODER_KIND_LABEL[kind]}…`,
            conversationId: `coder-switch:${jobId}`,
            logTag: 'coder-switch',
            sender: { senderId: actor.userId, senderName: actor.name ?? 'RunHQ' },
            actingUserId: actor.userId,
            // RunHQ's handoff note to the incoming coder, not a chat to answer.
            origin: 'runhq',
          },
        );
        runId = drive.dispatched ? `coder-switch:${jobId}` : null;
      } else {
        runId = await deps.triggerRouter.fireManual({ jobId, agentId: job.agentId ?? null });
      }
    } catch (err) {
      console.error(`[coder-switch] job ${jobId}: ${CODER_KIND_LABEL[kind]} did not start:`, err);
      runId = null;
    }
    started = runId != null;
    if (!started) {
      // Switched, not running. Say exactly that, rather than leaving a
      // "switching…" that never resolves.
      deps.jobService.updateStatus(jobId, 'idle', { statusSummary: `Switched to ${CODER_KIND_LABEL[kind]} — press Run to start it` });
    }
  }

  const after = deps.jobService.get(jobId) ?? job;
  deps.eventBus?.emit('job:change', after, 'updated');
  console.log(`[coder-switch] job ${jobId}: ${from} → ${kind} (stopped: ${stopped.join(',') || 'none'}; started: ${started})`);
  return {
    ok: true,
    job: after,
    from,
    to: kind,
    coder: deps.jobCoderDisposition?.(jobId) ?? null,
    started,
    runId,
    stopped,
  };
}
