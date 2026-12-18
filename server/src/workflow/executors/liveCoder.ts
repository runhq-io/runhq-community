import type { WorkflowNode } from '@runhq/server-protocol';
import type { NodeExecutor, ExecutionContext } from './base.js';
import { resolveShellCommand } from '../templating.js';
import { shellQuote } from '../../utils/shellQuoting.js';
import {
  frameLiveMessage,
  liveMessageOriginOf,
  defaultResumeCommand,
  deliverLiveMessage,
  refuseUnconfinedLiveCoder,
  type CoderKind,
  type CoderSessionResolver,
  type LiveCoderSessionResolver,
  type LiveCoderRefusalDeps,
  type LiveMessageOrigin,
} from './liveCoderDelivery.js';
import { coderWorkingDir, type JobCoderContext } from './terminal.js';
import { noteJobCoderWorking, type JobCoderWorkingJobService } from '../jobCoderWorking.js';

type LiveCoderNode = Extract<WorkflowNode, { type: 'live-coder' }>;

export interface LiveCoderNodeExecutorDeps extends Omit<LiveCoderRefusalDeps, 'jobService'> {
  /**
   * The job's live status. Beyond the refusal path's `needs_help` write
   * (`LiveCoderRefusalDeps`), a delivered message means the job is `working` —
   * see {@link noteJobCoderWorking}, which needs to read the status before it
   * writes one.
   */
  jobService?: LiveCoderRefusalDeps['jobService'] & Partial<JobCoderWorkingJobService>;
  sessionResolver?: LiveCoderSessionResolver;
  isCoderAlive?: (sessionId: string, kind: CoderKind) => boolean;
  /** The resumable session pinned to the task (codex only) — see workflow/codexSession.ts. */
  resolveCoderSessionId?: CoderSessionResolver;
  /** Records that this launch mints the task's session, and the prompt that identifies it (codex only). */
  noteCoderLaunch?: (
    kind: CoderKind, taskId: string, prompt: string, promptIsWholeMessage?: boolean, cwd?: string,
  ) => void;
  chatOwnedClaude?: import('./liveCoderDelivery.js').LiveCoderDeliveryDeps['chatOwnedClaude'];
  chatOwnedCodex?: import('./liveCoderDelivery.js').LiveCoderDeliveryDeps['chatOwnedCodex'];
}

/**
 * Live Coder node — the first-class home for "deliver a message to the running
 * coder." Fired by a `chat-message` / `widget-message` trigger, it delivers the
 * incoming message to the coder's PTY: keystroke-inject if the coder is already
 * running (alive), else run the resume command (not-alive). The alive-check is
 * engine-side (a /proc walk via `isCoderAlive`); the resume command is the
 * node's EDITABLE `command` (falling back to the built-in default), so the
 * not-alive path is visible + configurable in the graph. The `branch` taken is
 * returned so the run output shows which path fired.
 */
export class LiveCoderNodeExecutor implements NodeExecutor<LiveCoderNode> {
  readonly type = 'live-coder' as const;

  constructor(private deps: LiveCoderNodeExecutorDeps) {}

  async execute(node: LiveCoderNode, exec: ExecutionContext): Promise<unknown> {
    const trig = exec.ctx.$trigger as
      | { kind?: string; origin?: LiveMessageOrigin; message?: string; actor?: { name?: string | null; externalUserId?: string } }
      | undefined;
    // The node only does anything on a live-message trigger carrying text.
    if (!trig?.message) return { delivered: false, reason: 'no_message' };
    if (!this.deps.sessionResolver) return { delivered: false, reason: 'no_session_resolver' };

    const terminalId = (node.data.terminalId ?? 'terminal_1').trim() || 'terminal_1';
    const job = exec.ctx.$job as (JobCoderContext & { claudeSessionId?: string; channelId?: string }) | undefined;
    const taskId = job?.taskId ?? exec.jobId;
    const worktreePath = job?.gitWorktreePath;
    // Run the resume inside the isolated worktree (the PTY may not be cwd'd there
    // after a restart). Applied to BOTH the default and a custom command so the
    // editable command stays clean (no `cd` plumbing).
    const cdPrefix = worktreePath ? `cd ${shellQuote(worktreePath)} && ` : '';
    const kind: CoderKind = node.data.kind;
    const framed = frameLiveMessage(liveMessageOriginOf(trig), trig.actor, trig.message);
    // The session this coder can RESUME — the one pinned to this task, not "the
    // newest session in this folder", which in a shared checkout is whatever coder
    // ran last, possibly another task's. That pinning is what lets a job with no
    // worktree resume too. Null when there is nothing to resume, in which case the
    // command below starts the session instead of failing at it.
    const coderSessionId =
      this.deps.resolveCoderSessionId?.(kind, { taskId, cwd: coderWorkingDir(undefined, job) }) ?? null;

    let resumeCommand: string;
    const custom = node.data.command?.trim();
    if (custom) {
      // Resolve the editable command. `{{$trigger.message}}` → the FRAMED
      // message; `{{$coder.sessionId}}` → codex's resumable session id ('' when
      // none). cdPrefix is prepended by the engine, not the template.
      const ctx: Record<string, unknown> = {
        ...exec.ctx,
        $trigger: { ...(exec.ctx.$trigger as Record<string, unknown>), message: framed },
        $coder: { sessionId: coderSessionId ?? '' },
      };
      resumeCommand = cdPrefix + resolveShellCommand(custom, ctx);
    } else {
      resumeCommand = defaultResumeCommand(kind, {
        taskId,
        framed,
        cwd: coderWorkingDir(undefined, job),
        cdPrefix,
        coderSessionId,
      });
    }

    const { sessionId, branch } = await deliverLiveMessage(
      {
        sessionResolver: this.deps.sessionResolver,
        isCoderAlive: this.deps.isCoderAlive,
        chatOwnedClaude: this.deps.chatOwnedClaude,
        chatOwnedCodex: this.deps.chatOwnedCodex,
      },
      {
        jobId: exec.jobId,
        terminalId,
        kind,
        framed,
        resumeCommand,
        agentId: job?.channelId ?? exec.agentId ?? undefined,
        taskId,
        cwd: coderWorkingDir(undefined, job),
        claudeSessionId: job?.claudeSessionId,
      },
    );
    if (branch === 'refused') {
      // Fail CLOSED: this server cannot confine an untrusted (widget-origin)
      // job, so nothing was written to a PTY. Tell the user + mark the job so
      // it doesn't hang, and report delivered:false (NOT true — no message
      // reached the coder).
      //
      // Returns BEFORE the launch is recorded below: a refusal launched no coder,
      // so there is no session for it to mint, and recording one would leave the
      // task hunting for a prompt that never reached codex.
      console.error(`[live-coder][node] job=${exec.jobId} terminal=${terminalId} kind=${kind} refused: secure sandbox unavailable`);
      refuseUnconfinedLiveCoder(this.deps, { jobId: exec.jobId });
      return { sessionId, terminalId, kind, branch, delivered: false, reason: 'sandbox_unavailable' };
    }

    // The message reached a coder — injected into a live one, handed to the
    // chat-owned process, or carried in on the resume command. Whichever it
    // was, the job is working from this instant, and (unlike a start) nothing
    // upstream of a resume has said so. See {@link noteJobCoderWorking}.
    noteJobCoderWorking(this.deps, exec.jobId);

    // A `resumed` branch with nothing to resume LAUNCHED a fresh coder — so the
    // session it is about to mint belongs to this task. Its prompt is the framed
    // message, which is what codex will record as the session's first user
    // message and therefore what identifies it later.
    if (branch === 'resumed' && !coderSessionId) {
      this.deps.noteCoderLaunch?.(kind, taskId, framed, true, coderWorkingDir(undefined, job));
    }
    console.log(`[live-coder][node] job=${exec.jobId} terminal=${terminalId} kind=${kind} session=${sessionId} branch=${branch}`);
    return { sessionId, terminalId, kind, branch, delivered: true };
  }
}
