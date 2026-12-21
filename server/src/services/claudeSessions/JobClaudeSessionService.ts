import type { JobService } from '../JobService.js';
import { JOB_NOTE_ENV } from '../coder/jobNote.js';
import type { ServerEventBus } from '../../events/ServerEventBus.js';
import { ClaudeCodeSessionManager, ClaudeSessionBusyError } from '../ClaudeCodeSessionManager.js';
import { ClaudeSessionCatalog, type ClaudeTranscriptReplay } from './ClaudeSessionCatalog.js';
import { ClaudeConversationStore } from './claudeConversationStore.js';
import { projectsRoot } from './transcriptPaths.js';
import type { CoderConfinement } from '../coderSandbox.js';
import type { JobClaudeLaunchSpec } from './jobClaudeLaunchSpec.js';
import { continuingPermissionMode } from './conversationModes.js';
import { isClaudePermissionMode } from './sessionSettings.js';

const HISTORY_BUDGET_BYTES = 600_000;

export interface JobClaudeSessionArgs {
  jobId: string;
  agentId: string;
  terminalId: string;
  spec: JobClaudeLaunchSpec;
}

/**
 * What a (re)launch of the job's chat process attaches to: the conversation
 * the CLI already holds — its transcript, and that transcript replayed for the
 * chat's history — or nothing, in which case the session is started.
 */
interface JobConversation {
  /** The transcript the CLI will resume from, or null when it holds none. */
  file: string | null;
  /** That transcript replayed for the chat's history; null when unreadable (or absent). */
  history: ClaudeTranscriptReplay | null;
}

/**
 * Owns the workflow-facing lifecycle of a job-launched Claude chat process.
 * HTTP-created ad-hoc chats remain owned by the existing instance routes.
 *
 * Start or resume? The two are exclusive and BOTH fail hard when wrong:
 * `--resume <id>` at a conversation the CLI does not hold exits 1 ("No
 * conversation found"), and `--session-id <id>` at one it does exits 1
 * ("Session ID <id> is already in use") — the message that came with the
 * launch dies with the process, and a job's chat shows a dead session in place
 * of the coder's conversation. So the question is answered the way the CLI
 * answers it, by `ClaudeConversationStore` — a transcript with that id in any
 * project directory, exactly what `--resume` finds — and never by whether a
 * transcript could be read under the job's own cwd, which is a stricter
 * question (the coder may have run in the shared checkout before its worktree
 * existed) and one a read error turns into a wrong answer.
 */
export class JobClaudeSessionService {
  private readonly inflight = new Map<string, Promise<string>>();
  private readonly launchInflight = new Map<string, Promise<{ instanceId: string; resumed: boolean; submitted: boolean }>>();

  constructor(private readonly deps: {
    jobs: JobService;
    manager: ClaudeCodeSessionManager;
    events: ServerEventBus;
    /**
     * Where the CLI holds a job's conversation, if anywhere — decides start vs
     * resume — for a coder running as the account. Its roots must be exactly
     * what `claude` will search from the spawned process's HOME: a transcript
     * found under a root that process cannot see is a `--resume` that exits 1
     * "No conversation found". A confined coder's conversations are looked for
     * in its own coder HOME instead (see {@link confinement}).
     */
    conversations: Pick<ClaudeConversationStore, 'locate'>;
    catalog?: ClaudeSessionCatalog;
    /**
     * The sandbox a job's coder runs in, or null when it runs as the account —
     * the same one the job's terminal runs in, so the chat and the terminal
     * share one HOME and hand one conversation back and forth.
     */
    confinement?: (jobId: string, agentId: string) => CoderConfinement | null;
    /** The job-scoped env a job's terminal gets (`RUNHQ_JOB_ID`, `RUNHQ_READY_TOKEN`, …) — the chat process needs it for the same `runhq` CLI. */
    jobEnv?: (jobId: string) => Record<string, string>;
  }) {}

  isChatLaunch(jobId: string): boolean {
    return this.deps.jobs.get(jobId)?.coderLaunchMode === 'chat';
  }

  /** Deliver to a process that already owns this conversation, regardless of
   * how it became the owner (native job launch or an explicit PTY takeover). */
  deliverToLiveOwner(cwd: string, claudeSessionId: string, content: string): string | null {
    const instanceId = this.deps.manager.liveInstanceFor(cwd, claudeSessionId);
    if (!instanceId) return null;
    return this.deps.manager.write(instanceId, content) ? instanceId : null;
  }

  /** Start the job's chat-owned coder. Idempotent like the old pgrep-guarded
   * PTY kickoff: a rerun only reattaches; it does not submit the ticket twice. */
  async launch(args: JobClaudeSessionArgs): Promise<{ instanceId: string; resumed: boolean; submitted: boolean }> {
    if (!this.isChatLaunch(args.jobId)) {
      throw new Error('Claude Code chat is unavailable for this job');
    }
    const key = ClaudeCodeSessionManager.conversationKey(args.spec.cwd, args.spec.claudeSessionId);
    const pending = this.launchInflight.get(key);
    if (pending) return pending;
    const launch = this.launchOnce(args).finally(() => this.launchInflight.delete(key));
    this.launchInflight.set(key, launch);
    return launch;
  }

  /**
   * "Already the job's coder" means a process holding a conversation. A live
   * one with nothing in it is the job's chat a pane opened (see {@link open})
   * before the launch got here: it is the job's session, and the ticket is
   * sent into it.
   */
  private async launchOnce(args: JobClaudeSessionArgs): Promise<{ instanceId: string; resumed: boolean; submitted: boolean }> {
    const live = this.deps.manager.liveInstanceFor(args.spec.cwd, args.spec.claudeSessionId);
    if (live && this.deps.manager.getSession(live)?.hasConversation !== false) {
      return { instanceId: live, resumed: true, submitted: false };
    }

    let instanceId: string;
    let resumed: boolean;
    if (live) {
      instanceId = live;
      resumed = false;
    } else {
      const confinement = this.confinementOf(args);
      const conversation = await this.conversation(args, confinement);
      instanceId = await this.ensureProcess(args, conversation, confinement);
      resumed = conversation.file !== null;
    }
    const submitted = !resumed && args.spec.prompt.length > 0;
    if (submitted && !this.deps.manager.write(instanceId, args.spec.prompt)) {
      throw new Error('claude chat process exited before the job prompt could be delivered');
    }
    return { instanceId, resumed, submitted };
  }

  /**
   * Open the job's Claude chat for a pane (the Formatted view on the job's
   * coder terminal): the job's own conversation, under the id derived from
   * its task, in the job's mode and with the job's environment and sandbox —
   * the same process the launch sends the ticket into. It is resumed when the
   * CLI holds it and started when it does not. Opening sends nothing.
   *
   * A pane must never mint a conversation of its own here. One on a random
   * id is not the job's: it starts in the CLI's default permission mode
   * (every edit and most commands then ask for an approval the chat cannot
   * give, and are refused), without the job's `runhq` environment, and a
   * later launch starts the real job conversation beside it.
   *
   * A live process bound to another terminal's pane is that pane's; the
   * caller is told so rather than handed it.
   */
  async open(args: JobClaudeSessionArgs): Promise<{ instanceId: string; created: boolean } | { busy: string }> {
    const live = this.deps.manager.liveInstanceFor(args.spec.cwd, args.spec.claudeSessionId);
    if (live) {
      return this.deps.manager.getSession(live)?.terminalId === args.terminalId
        ? { instanceId: live, created: false }
        : { busy: live };
    }
    const confinement = this.confinementOf(args);
    const conversation = await this.conversation(args, confinement);
    const instanceId = await this.ensureProcess(args, conversation, confinement);
    if (this.deps.manager.getSession(instanceId)?.terminalId !== args.terminalId) return { busy: instanceId };
    return { instanceId, created: true };
  }

  /** Route a later live-coder message. A dead chat-owned process is resumed
   * here, so a webhook/widget turn cannot silently fall through into its idle
   * companion PTY and create a second ownership model. */
  async resumeAndDeliver(args: JobClaudeSessionArgs & { content: string }): Promise<string | null> {
    if (!this.isChatLaunch(args.jobId)) return null;

    const confinement = this.confinementOf(args);
    const conversation = await this.conversation(args, confinement);
    const instanceId = await this.ensureProcess(args, conversation, confinement);
    if (!this.deps.manager.write(instanceId, args.content)) {
      throw new Error('claude chat process exited before the message could be delivered');
    }
    return instanceId;
  }

  /**
   * The conversation the CLI holds for this job, located the way `--resume`
   * locates it (by id, wherever it was filed), and replayed from that same
   * file. A transcript that exists but cannot be read is still a conversation
   * to resume — with nothing to show for history, not a session to start over.
   */
  private confinementOf(args: JobClaudeSessionArgs): CoderConfinement | null {
    return this.deps.confinement?.(args.jobId, args.agentId) ?? null;
  }

  private async conversation(args: JobClaudeSessionArgs, confinement: CoderConfinement | null): Promise<JobConversation> {
    // A confined process searches only its own coder HOME — and names the
    // directory by the sandbox's path, so there is no host-side hint to give.
    const file = confinement
      ? new ClaudeConversationStore({ projectRoots: () => [projectsRoot(confinement.homeDir)] }).locate(args.spec.claudeSessionId)
      : this.deps.conversations.locate(args.spec.claudeSessionId, args.spec.cwd);
    if (!file) return { file: null, history: null };
    const catalog = this.deps.catalog ?? new ClaudeSessionCatalog();
    const history = await catalog.transcriptAt(file, { maxBytes: HISTORY_BUDGET_BYTES }).catch(() => null);
    return { file, history };
  }

  /**
   * The model the job's starter picked in New job, until the conversation has
   * a choice of its own: the first launch records it as the conversation's
   * (conversationSettings.ts), and from then on the ledger decides, so a model
   * the person switches to in the chat is not undone by the next relaunch.
   */
  private pickedModel(args: JobClaudeSessionArgs): string | undefined {
    const picked = this.deps.jobs.get(args.jobId)?.coderModel;
    if (!picked || this.deps.manager.chosenModel(args.spec.claudeSessionId) !== null) return undefined;
    return picked;
  }

  private async ensureProcess(args: JobClaudeSessionArgs, conversation: JobConversation, confinement: CoderConfinement | null): Promise<string> {
    const resumed = conversation.file !== null;
    const { history } = conversation;
    const key = ClaudeCodeSessionManager.conversationKey(args.spec.cwd, args.spec.claudeSessionId);
    const pending = this.inflight.get(key);
    if (pending) return pending;

    const create = Promise.resolve().then(async () => {
      const current = this.deps.manager.liveInstanceFor(args.spec.cwd, args.spec.claudeSessionId);
      if (current) return current;

      // Retire stale exited records for this conversation before publishing
      // the replacement. close() is immediate for an already-dead process.
      // Matched by the manager's identity, not by comparing path strings: the
      // job names its worktree by the row's path, the record holds the
      // resolved one.
      for (const staleId of this.deps.manager.exitedRecordsFor(args.spec.cwd, args.spec.claudeSessionId)) {
        await this.deps.manager.close(staleId, 'retiring an exited record before relaunching the job coder');
      }

      // A job's coder starts in the job's mode. Relaunched, it continues in
      // the one it was last running in — a user who took it out of bypass in
      // the chat must not have that undone by the next restart. What RunHQ
      // never ran (a conversation from before the ledger) gets the job's.
      const recorded = resumed ? this.deps.manager.recordedPermissionMode(args.spec.claudeSessionId) : null;
      const continuing = recorded ? continuingPermissionMode(recorded, history?.settings) : null;
      const permissionMode = isClaudePermissionMode(continuing) ? continuing : args.spec.permissionMode;

      const env: Record<string, string> = { ...(this.deps.jobEnv?.(args.jobId) ?? {}), RUNHQ_AGENT_ID: args.agentId };
      let instanceId: string;
      try {
        instanceId = this.deps.manager.createSession(args.agentId, {
          // Its env carries the job's own attribution headers (jobEnv → coderUsageAttribution.ts).
          callSource: 'job',
          cwd: args.spec.cwd,
          terminalId: args.terminalId,
          resumeSessionId: resumed ? args.spec.claudeSessionId : undefined,
          sessionId: resumed ? undefined : args.spec.claudeSessionId,
          name: args.spec.name,
          permissionMode,
          model: args.spec.model ?? this.pickedModel(args),
          effort: args.spec.effort,
          // On a resume the history marker is always emitted. A transcript
          // that exists but could not be replayed is announced as TRIMMED, not
          // empty: the earlier messages are still in Claude's context, just
          // not on screen — the same thing an oversized history says.
          seedEvents: resumed ? (history?.events ?? []) : undefined,
          seedTrimmed: resumed && (history?.trimmed ?? true),
          refusedForSignIn: history?.refusedForSignIn,
          heldForUsageLimit: history?.refusedForUsageLimit,
          label: 'Claude Code',
          // What a job's terminal shell gets, so `runhq ready-for-review`,
          // `runhq say` and friends work from the chat-owned coder too.
          env,
          // The job owner's browser, when the job has one (services/coder/jobNote.ts): as a terminal launch passes it.
          ...(env[JOB_NOTE_ENV] ? { appendSystemPrompt: env[JOB_NOTE_ENV] } : {}),
          confinement: confinement ?? undefined,
          // The job's chat is where its person types: offer the next prompt.
          promptSuggestions: true,
          // …and where they approve what the job's mode asks about, and
          // rewind the code to an earlier message.
          approvals: true,
          fileCheckpointing: true,
        });
      } catch (err) {
        if (err instanceof ClaudeSessionBusyError) return err.instanceId;
        throw err;
      }
      const session = this.deps.manager.getSession(instanceId);
      this.deps.events.emit('instance:created', args.agentId, {
        instanceId,
        modalityType: 'claude-code',
        label: session?.label ?? 'Claude Code',
        state: {
          // The directory the process was attached in (resolved), as every
          // other report of this instance names it.
          cwd: session?.cwd ?? args.spec.cwd,
          claudeSessionId: args.spec.claudeSessionId,
          resumed,
          kind: 'process',
          terminalId: args.terminalId,
        },
      });
      return instanceId;
    }).finally(() => this.inflight.delete(key));

    this.inflight.set(key, create);
    return create;
  }
}
