/**
 * JobCodexSessionService — the workflow-facing lifecycle of a job's
 * chat-owned Codex.
 *
 * The Codex counterpart of JobClaudeSessionService: a job created for the
 * Chat view (`coderLaunchMode: 'chat'`) runs its coder OUTSIDE the PTY, in
 * a chat session the Formatted view is attached to. For Codex that session
 * is a CodexChatSessionManager session bound to the job; each message to
 * the job (the ticket at kickoff, live-chat messages after) is one turn
 * on the job's thread.
 *
 * Start or resume? Codex's thread id is LEARNED, not derived: the task's
 * pinned session (`CodexSessionStore.resolve`, the same store the PTY
 * kickoff consults) is resumed when there is one, else the first turn
 * starts a thread and its id is pinned to the task the moment codex
 * announces it (`onThread` → `pin`). From then on every path — this chat,
 * the PTY kickoff's `{{$coder.sessionId}}`, the Run/Resume label — agrees
 * on which conversation is the job's.
 *
 * One session per job, whoever asks first. Two callers want "the job's
 * Codex chat": the run's launch (to send the ticket) and the Formatted view
 * (to show it, and to write into it). Claude needs no referee — its
 * conversation id is derived from the task, and its manager allows one
 * process per conversation — but a Codex thread is only learned after the
 * first turn, so nothing below this service could tell two fresh sessions
 * for one job apart. Both callers therefore come through here and share one
 * in-flight creation per job: a pane that opens the chat while the launch
 * is on its way gets the launch's session, and a launch that finds a session
 * a pane opened sends the ticket into it unless it already holds a
 * conversation.
 */
import type { CodexEffortLevel, CodexSandboxMode } from '@runhq/server-protocol';
import type { CodexChatSessionManager } from './CodexChatSessionManager.js';
import type { CoderConfinement } from '../coderSandbox.js';

export interface JobCodexSessionArgs {
  jobId: string;
  agentId: string;
  terminalId: string;
  /** The task the thread is pinned to (`job.todoId ?? job.id`). */
  taskId: string;
  cwd: string;
  /** The kickoff prompt — sent as the first turn when the thread is new. */
  prompt: string;
}

/** A pane's open: the job's session, not its kickoff — plus the settings a pane may pick for a new one. */
export interface JobCodexOpenArgs extends Omit<JobCodexSessionArgs, 'prompt'> {
  sandbox?: CodexSandboxMode;
  effort?: CodexEffortLevel;
  model?: string;
}

export type JobCodexOpenResult =
  | { instanceId: string; created: boolean }
  /** The job's session is live but bound to another terminal's pane. */
  | { busy: string };

export interface JobCodexSessionDeps {
  jobs: { get(id: string): { coderLaunchMode?: string | null; coderModel?: string | null } | null | undefined };
  manager: CodexChatSessionManager;
  events: { emit(event: 'instance:created', agentId: string, instance: unknown): unknown };
  /** The task↔thread store the PTY kickoff uses — one answer for both surfaces. */
  sessions: {
    resolve(taskId: string, cwd: string | undefined): string | null;
    pin(taskId: string, sessionId: string): boolean;
    unpin(taskId: string, sessionId: string): boolean;
  };
  /**
   * The sandbox a job's coder runs in, or null when it runs as the account —
   * the same one the job's terminal runs in, so both write one thread into
   * one coder HOME.
   */
  confinement?: (jobId: string, agentId: string) => CoderConfinement | null;
  /** The job-scoped env a job's terminal gets (`RUNHQ_JOB_ID`, `RUNHQ_READY_TOKEN`, …). */
  jobEnv?: (jobId: string) => Record<string, string>;
  /**
   * `-c` overrides the job's codex process starts with: its project's coder
   * gateway (`codexGatewayConfigArgs(gateways.launchFor(projectId).codex)`;
   * the gateway's key is in `jobEnv`). Empty or absent: none.
   */
  codexConfig?: (jobId: string) => string[];
  /** Whether the job's project sends its Codex to a coder gateway: then the session needs no ChatGPT sign-in. */
  codexGateway?: (jobId: string) => boolean;
}

export class JobCodexSessionService {
  private readonly inflight = new Map<string, Promise<string>>();

  constructor(private readonly deps: JobCodexSessionDeps) {}

  isChatLaunch(jobId: string): boolean {
    return this.deps.jobs.get(jobId)?.coderLaunchMode === 'chat';
  }

  /** Deliver to the session that already is this job's coder, if one is live. */
  deliverToLiveOwner(jobId: string, content: string): string | null {
    const live = this.deps.manager.liveForJob(jobId);
    if (!live) return null;
    return this.deps.manager.write(live.id, content) ? live.id : null;
  }

  /** The thread a pane opening the job's chat would be on: the live session's, else the task's pinned one. */
  jobThread(jobId: string, taskId: string, cwd: string): string | null {
    return this.deps.manager.liveForJob(jobId)?.threadId ?? this.deps.sessions.resolve(taskId, cwd);
  }

  /**
   * Start the job's chat-owned coder. Idempotent like the PTY kickoff: a
   * rerun only reattaches; it does not submit the ticket twice.
   *
   * "Already the job's coder" means a session that holds a conversation — a
   * thread, or a turn it was handed. A live session with neither is one a
   * pane opened before the launch got here; it is the job's session, and the
   * ticket is sent into it. Taking its mere existence for a running coder is
   * what left a switched-to-Codex job sitting idle through every Run.
   */
  async launch(args: JobCodexSessionArgs): Promise<{ instanceId: string; resumed: boolean; submitted: boolean }> {
    if (!this.isChatLaunch(args.jobId)) {
      throw new Error('Codex chat is unavailable for this job');
    }
    const instanceId = await this.ensureSession(args, () => this.jobThread(args.jobId, args.taskId, args.cwd));
    if (this.deps.manager.getSession(instanceId)?.hasConversation) {
      return { instanceId, resumed: true, submitted: false };
    }
    if (args.prompt.length === 0) return { instanceId, resumed: false, submitted: false };
    if (!this.deps.manager.write(instanceId, args.prompt)) {
      throw new Error('codex chat session ended before the job prompt could be delivered');
    }
    return { instanceId, resumed: false, submitted: true };
  }

  /**
   * Open the job's Codex chat for a pane (the Formatted view): the job's live
   * session when there is one, else a new one on the job's thread — the same
   * session the launch sends the ticket into, never a second one beside it.
   * Opening sends nothing. A live session bound to a different terminal is
   * that pane's; this one is told so rather than handed it.
   */
  async open(args: JobCodexOpenArgs): Promise<JobCodexOpenResult> {
    const live = this.deps.manager.liveForJob(args.jobId);
    if (live) return live.terminalId === args.terminalId ? { instanceId: live.id, created: false } : { busy: live.id };
    let created = false;
    const instanceId = await this.ensureSession(args, () => this.jobThread(args.jobId, args.taskId, args.cwd), () => { created = true; });
    const session = this.deps.manager.getSession(instanceId);
    if (session && session.terminalId !== args.terminalId) return { busy: instanceId };
    return { instanceId, created };
  }

  /** Route a later live-coder message, reviving the session when it is gone. */
  async resumeAndDeliver(args: JobCodexSessionArgs & { content: string }): Promise<string | null> {
    if (!this.isChatLaunch(args.jobId)) return null;
    const instanceId = await this.ensureSession(args, () => this.jobThread(args.jobId, args.taskId, args.cwd));
    if (!this.deps.manager.write(instanceId, args.content)) {
      throw new Error('codex chat session ended before the message could be delivered');
    }
    return instanceId;
  }

  /**
   * The job's live session, or the one being created for it, or a new one.
   * Single-flight per job: whoever asks while a creation is pending gets that
   * creation's session. `threadFor` is read at creation time, so a thread
   * pinned by a session that came and went in between is still found.
   */
  private ensureSession(
    args: Omit<JobCodexSessionArgs, 'prompt'> & { sandbox?: CodexSandboxMode; effort?: CodexEffortLevel; model?: string },
    threadFor: () => string | null,
    onCreated?: () => void,
  ): Promise<string> {
    const pending = this.inflight.get(args.jobId);
    if (pending) return pending;
    const create = Promise.resolve().then(() => {
      const current = this.deps.manager.liveForJob(args.jobId);
      if (current) return current.id;
      const threadId = threadFor();
      const instanceId = this.deps.manager.createSession(args.agentId, {
        cwd: args.cwd,
        terminalId: args.terminalId,
        resumeThreadId: threadId ?? undefined,
        jobId: args.jobId,
        label: 'Codex',
        env: { ...(this.deps.jobEnv?.(args.jobId) ?? {}), RUNHQ_AGENT_ID: args.agentId },
        configOverrides: this.deps.codexConfig?.(args.jobId) ?? [],
        modelGateway: this.deps.codexGateway?.(args.jobId) ?? false,
        confinement: this.deps.confinement?.(args.jobId, args.agentId) ?? undefined,
        sandbox: args.sandbox,
        effort: args.effort,
        // The model picked in New job, for the thread's first turn and after
        // a resume alike: every turn states its model (CodexChatSessionManager
        // turnOverrides), so a resume that named none would state Default.
        model: args.model ?? this.deps.jobs.get(args.jobId)?.coderModel ?? undefined,
        // The thread codex mints is the task's from its first word.
        onThread: (id) => { this.deps.sessions.pin(args.taskId, id); },
        // …and stops being the task's when codex refused its first turn for
        // want of a sign-in: nothing is in it but the unanswered kickoff.
        onThreadDropped: (id) => { this.deps.sessions.unpin(args.taskId, id); },
      });
      onCreated?.();
      this.deps.events.emit('instance:created', args.agentId, {
        instanceId,
        modalityType: 'claude-code',
        label: 'Codex',
        state: {
          cwd: args.cwd,
          claudeSessionId: threadId ?? '',
          resumed: threadId !== null,
          kind: 'process',
          terminalId: args.terminalId,
          coder: 'codex',
        },
      });
      return instanceId;
    }).finally(() => this.inflight.delete(args.jobId));
    this.inflight.set(args.jobId, create);
    return create;
  }
}
