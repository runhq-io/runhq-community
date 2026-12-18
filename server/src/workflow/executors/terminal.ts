import type { WorkflowNode } from '@runhq/server-protocol';
import type { NodeExecutor, ExecutionContext } from './base.js';
import { resolveShellCommandWithEnvSecrets, resolveString } from '../templating.js';
import { memoryTemplateValue } from '../memoryTools.js';
import type { TerminalSessionResolver } from '../terminalResolver.js';
import type { WorkflowChatNotifier } from '../workflowChatNotifier.js';
import type { AgentChatPoster } from '../claudeTypes.js';
import type { WorkflowEngine } from '../engine.js';
import type { WorkflowService } from '../service.js';
import type { AgentLike } from '../../services/agentLoopFactory.js';
import type { AdditionalTool, AgentRunStarter } from '../../agent/types.js';
import {
  assertAgenticLoopCompleted,
  buildAgenticRunArgs,
  buildProvideOutputTool,
  withProvidedOutput,
  PROVIDE_OUTPUT_INSTRUCTION,
  type NodeOutputCapture,
} from './agenticBase.js';
import { buildWrappedLine, newToken, pollForOutput, pollForQuiescence } from './terminalCapture.js';
import { CAPS } from '../resourceCaps.js';
import type { Tool, ToolResult } from '@runhq/server-runtime';
import { isCommandBlocked } from '../../agent/liveCoderPolicy.js';
import { shellQuote } from '../../utils/shellQuoting.js';
import {
  frameLiveMessage, liveMessageOriginOf, type LiveMessageOrigin, defaultResumeCommand, deliverLiveMessage, refuseUnconfinedLiveCoder,
  type CoderSessionResolver,
} from './liveCoderDelivery.js';
import { coderOwningPty, markCoderLaunched } from '../coderPtyOwnership.js';
import { promptFromCodexKickoff } from '../codexKickoff.js';
import { noteJobCoderWorking, type JobCoderWorkingJobService } from '../jobCoderWorking.js';
import { deriveJobClaudeLaunchSpec, promptFromClaudeKickoff } from '../../services/claudeSessions/jobClaudeLaunchSpec.js';

type TermNode = Extract<WorkflowNode, { type: 'terminal' }>;

/** The slice of `$job` that says where a coder actually runs. */
export interface JobCoderContext {
  taskId?: string;
  gitWorktreePath?: string;
  /** Set when `gitWorktreePath` is gone from disk and could not be restored: why. */
  gitWorktreeUnavailable?: string;
  projectPath?: string;
  channelId?: string;
  coderLaunchMode?: 'chat' | 'terminal';
}

/**
 * The directory the coder runs in — the same directory codex stamps into the session
 * it records, and therefore where we look for that session again.
 *
 * Mirrors the PTY's own cwd resolution (`defaultCwdForJob` in wireWorkflowSubsystem):
 * the node's explicit cwd wins, then the job's isolated worktree, then the shared
 * project checkout. Falling through to the project checkout is what lets a coder job
 * with NO worktree resume at all — codex sessions there are still pinned per task, so a
 * shared checkout can't hand one task another task's conversation.
 */
export function coderWorkingDir(
  nodeCwd: string | undefined,
  job: JobCoderContext | undefined,
): string | undefined {
  const cwd = nodeCwd?.trim() || job?.gitWorktreePath || job?.projectPath || undefined;
  // A coder sent into a directory that no longer exists never starts — the
  // spawn fails before the CLI runs, and nothing reaches any screen. Refuse it
  // here, with the reason, so the run fails and the person who pressed Run or
  // Resume is told. Never silently fall back to the shared checkout: the
  // conversation is filed under the worktree, and the coder would be editing
  // the wrong tree.
  if (cwd && job?.gitWorktreeUnavailable && cwd === job.gitWorktreePath) {
    throw new Error(job.gitWorktreeUnavailable);
  }
  return cwd;
}

/**
 * The text a kickoff command hands the coder as its prompt — i.e. the task.
 *
 * Codex records this as the first user message of the session it creates, and it is the
 * only thing that distinguishes one task's session from another's when two jobs share a
 * checkout (see `workflow/codexSession.ts`). The coder templates all pass
 * `{{$job.allTaskDetails}}`, so that is the key.
 */
export function launchPrompt(ctx: Record<string, unknown>): string {
  const job = ctx.$job as { allTaskDetails?: unknown } | undefined;
  return typeof job?.allTaskDetails === 'string' ? job.allTaskDetails : '';
}

/**
 * Minimal interface for the TerminalSessionManager capabilities needed by the
 * agentic-mode terminal executor. Using a structural interface (not importing
 * the concrete class) keeps this module testable without node-pty.
 */
export interface TerminalManagerReader {
  /** Returns the ANSI-stripped clean log for the given session, or null if not found. */
  getCleanLog(sessionId: string): string | null;
}

/**
 * Resolves an AgentLike from the job's backing agent or channel. The
 * AgentRun-based agentic path needs an `AgentLike` to construct the
 * underlying ToolAgentLoop — this is the workflow's equivalent of how
 * `agentRunnerAdapter.resolveAgentForRun` did it.
 */
export type AgentResolver = (jobId: string, agentId: string | null) => AgentLike | null;

export interface TerminalNodeExecutorDeps {
  sessionResolver?: TerminalSessionResolver;
  chatNotifier?: WorkflowChatNotifier;
  /** Required for agentic mode `terminal_read` tool to read PTY output. */
  terminalManager?: TerminalManagerReader;
  /**
   * Required for agentic mode — boot-bound entry into the unified agent
   * loop. wireWorkflowSubsystem captures AgentLoopFactoryDeps once and
   * exposes this callback so the executor doesn't need to know about the
   * dep tree.
   */
  runAgent?: AgentRunStarter;
  /** Resolves the AgentLike for an agentic-mode run. Required when runAgent is set. */
  resolveAgent?: AgentResolver;
  /**
   * Optional engine reference — when provided, agentic-mode loops register
   * themselves so mid-run chat messages can be injected into the conversation.
   */
  engine?: WorkflowEngine;
  /**
   * Optional workflow service — when provided alongside the engine, agentic
   * loops expose the `modify_workflow` tool so instructions can instruct the
   * LLM to mutate the running job's workflow graph.
   */
  workflowService?: WorkflowService;
  /**
   * Optional chat poster — forwarded to AgentRun so the agent's reply is
   * mirrored into the job's backing chat channel, and to the universal
   * `modify_workflow` handler for destructive-op confirmation prompts.
   */
  chatPoster?: AgentChatPoster;
  /** Typed destructive-op approval store — forwarded to AgentRun for modify_workflow gating. */
  approvalStore?: import('../destructiveOpApproval.js').PendingApprovalStore;
  /**
   * Optional live check: is the coder (codex/claude) running *inside this PTY
   * session* right now? Used by the widget-message delivery branch to decide
   * whether to inject the message into a live coder's stdin (alive) or resume
   * the coder first (not alive). Scoped to the session's shell process — NOT a
   * global `pgrep` — so an unrelated coder elsewhere on the machine (another
   * job, a transient helper) can't be mistaken for THIS job's coder. Default
   * implementation (wired in wireWorkflowSubsystem) walks the PTY shell's
   * descendant process tree.
   */
  isCoderAlive?: (sessionId: string, kind: 'codex' | 'claude') => boolean;
  /**
   * Most-recent resumable session id for the coder in `cwd` (codex only).
   * Lets the widget-message branch resume that exact session INTERACTIVELY
   * (`codex resume <id> "<prompt>"`) so the TUI opens and stays open. Returns
   * null when there's no prior session (caller starts a fresh one).
   */
  resolveCoderSessionId?: CoderSessionResolver;
  /**
   * Record that a coder is being launched FRESH for this task, with the prompt it is
   * being launched with, so the session it is about to create can be recognised as this
   * task's on the next resume (codex only — claude names its own sessions). MUST be
   * called before the command reaches the PTY.
   */
  noteCoderLaunch?: (
    kind: 'codex' | 'claude', taskId: string, prompt: string, promptIsWholeMessage?: boolean, cwd?: string,
  ) => void;
  /**
   * The job's live status, for the two writes this node makes to it:
   * `needs_help` when the widget-message shim's `deliverLiveMessage` refuses to
   * spawn an unconfined agent (`SandboxUnavailableError` — see
   * `refuseUnconfinedLiveCoder` in `liveCoderDelivery.ts`; `chatPoster` above
   * covers the user-facing chat notice for that same refusal), and `working`
   * the instant a coder launch command reaches the PTY (see
   * {@link noteJobCoderWorking}).
   */
  jobService?: import('./liveCoderDelivery.js').LiveCoderRefusalDeps['jobService'] & Partial<JobCoderWorkingJobService>;
  /** Broadcasts `job:change` after either status write above. */
  eventBus?: import('./liveCoderDelivery.js').LiveCoderRefusalDeps['eventBus'];
  /** Workflow-owned headless Claude lifecycle for jobs snapshotted to Chat. */
  /** The chat-owned Codex counterpart (services/codexSessions/JobCodexSessionService). */
  chatOwnedCodex?: {
    isChatLaunch(jobId: string): boolean;
    launch(args: { jobId: string; agentId: string; terminalId: string; taskId: string; cwd: string; prompt: string }): Promise<{ instanceId: string; resumed: boolean; submitted: boolean }>;
    deliverToLiveOwner(jobId: string, content: string): string | null;
    resumeAndDeliver(args: { jobId: string; agentId: string; terminalId: string; taskId: string; cwd: string; prompt: string; content: string }): Promise<string | null>;
  };
  chatOwnedClaude?: {
    isChatLaunch(jobId: string): boolean;
    launch(args: {
      jobId: string; agentId: string; terminalId: string;
      spec: import('../../services/claudeSessions/jobClaudeLaunchSpec.js').JobClaudeLaunchSpec;
    }): Promise<{ instanceId: string; resumed: boolean; submitted: boolean }>;
    deliverToLiveOwner(cwd: string, claudeSessionId: string, content: string): string | null;
    resumeAndDeliver(args: {
      jobId: string; agentId: string; terminalId: string;
      spec: import('../../services/claudeSessions/jobClaudeLaunchSpec.js').JobClaudeLaunchSpec;
      content: string;
    }): Promise<string | null>;
  };
}

/**
 * Restrict the run's full project Secret Variable map to just the names a
 * terminal node declared in `data.secrets` (its allowlist). This is the
 * security boundary: a node only ever sees — as env vars in its shell,
 * `{{secret.NAME}}` resolutions, and names advertised to the agent — the
 * secrets it explicitly opted into.
 *
 * DENY BY DEFAULT. A node that declares nothing gets nothing:
 *
 * - `allow === undefined` → expose nothing (same as `[]`). A terminal must ask
 *   for a secret by name to receive it. This used to expose the FULL project
 *   map, which meant a graph that never touched a credential still had every
 *   project secret loaded into its shell — one `env` away from disclosure, and
 *   one prompt-injected agentic node away from exfiltration.
 * - `allow === []`        → expose nothing.
 * - otherwise             → expose only (available ∩ allow).
 *
 * A declared name the project does not actually define would be dropped here —
 * but the node never gets that far: assertDeclaredSecretsExist rejects it up
 * front, because `$NAME` for an undefined var expands to an empty string and the
 * command would look like it succeeded.
 */
export function scopeSecrets(
  all: Record<string, string>,
  allow: string[] | undefined,
): Record<string, string> {
  const scoped: Record<string, string> = {};
  for (const name of allow ?? []) {
    if (Object.prototype.hasOwnProperty.call(all, name)) scoped[name] = all[name];
  }
  return scoped;
}

/**
 * The project secrets a node must NOT have: everything the run carries that the
 * node did not declare.
 *
 * A terminal SESSION outlives a single node — nodes share `terminal_1`, and the
 * user keeps typing in it afterwards. So scoping what we *inject* is not enough:
 * a secret exported by an earlier node is still sitting in that shell's
 * environment when a later, unscoped node runs. These names get `unset` at the
 * start of every terminal node, so a node's shell holds exactly its declared
 * secrets regardless of what ran in that terminal before it.
 */
export function secretsToUnset(
  all: Record<string, string>,
  allow: string[] | undefined,
): string[] {
  const allowed = new Set(allow ?? []);
  return Object.keys(all).filter(name => !allowed.has(name));
}

/**
 * Abort the node if secrets it declared could not be delivered to the shell.
 *
 * Since `{{secret.NAME}}` now compiles to a `${NAME}` shell expansion, the
 * value comes from the environment injectEnv stages — and an unset `${NAME}`
 * expands to the EMPTY STRING, not an error. So a failed injection would
 * silently downgrade `gh auth login --with-token "${GH_TOKEN}"` to
 * `gh auth login --with-token ""` and the node would report success. Fail
 * closed instead: a credential that cannot be delivered stops the node.
 *
 * Only meaningful when the node actually declared secrets — a node with none
 * has nothing to lose, and injectEnv legitimately reports failure for a session
 * that has already gone away.
 */
function assertSecretsDelivered(
  ok: boolean,
  scoped: Record<string, string>,
  nodeId: string,
): void {
  if (ok || Object.keys(scoped).length === 0) return;
  throw new Error(
    `terminal: failed to deliver Secret Variables (${Object.keys(scoped).sort().join(', ')}) ` +
      `to the shell for node "${nodeId}". Refusing to run the command — it would execute with ` +
      'those variables unset (expanding to empty strings) and appear to succeed.',
  );
}

/**
 * Reject a node that declares a Secret Variable this project does not define,
 * BEFORE anything is written to the PTY or any env is staged.
 *
 * scopeSecrets drops such a name silently, so the shell simply never gets the
 * var — and since we advertise the direct `$NAME` form to agents
 * (describeTerminalSecrets), the command would run with it expanding to an empty
 * string and look like it worked. Usually a typo (WP_USER vs WP_USERNAME).
 *
 * Checked up front, not after injection, so a node declaring ["GOOD", "MISSING"]
 * doesn't get GOOD exported into the shell on its way to failing.
 */
function assertDeclaredSecretsExist(
  declared: string[] | undefined,
  available: Record<string, string>,
  nodeId: string,
): void {
  const missing = (declared ?? []).filter(
    n => !Object.prototype.hasOwnProperty.call(available, n),
  );
  if (missing.length === 0) return;
  throw new Error(
    `terminal: node "${nodeId}" declares Secret Variable(s) that this project does not define: ` +
      `${missing.sort().join(', ')}. Refusing to run — $${missing[0]} would expand to an empty ` +
      'string and the command would appear to succeed. Add the secret in Project Settings → ' +
      'Secret Variables, or fix the name.',
  );
}

function describeTerminalSecrets(secrets: Record<string, string>): string {
  const names = Object.keys(secrets);
  if (names.length === 0) return '';
  return (
    `\n\nProject Secret Variables are available as environment variables in this terminal — ` +
    `reference them directly in commands (e.g. \`curl -H "Authorization: Bearer $GH_TOKEN"\`); ` +
    `do NOT ask the user for the values:\n${names.map(n => `- $${n}`).join('\n')}`
  );
}

export class TerminalNodeExecutor implements NodeExecutor<TermNode> {
  readonly type = 'terminal' as const;

  constructor(private deps: TerminalNodeExecutorDeps = {}) {}

  async execute(node: TermNode, exec: ExecutionContext): Promise<unknown> {
    if (!this.deps.sessionResolver) {
      throw new Error('terminal: session resolver not wired');
    }

    // Live-message delivery is its own mode and runs BEFORE the secret preflight
    // below: it never reads the node's command, resolves a placeholder, or
    // injects an env — it just hands a chat/widget message to a running coder.
    // Failing it over a stale `data.secrets` entry (a credential the project has
    // since removed) would silently drop a real user's message on the floor.
    const liveMessage = await this.tryDeliverLiveMessage(node, exec);
    if (liveMessage) return liveMessage;

    const chatLaunch = await this.tryLaunchChatOwnedClaude(node, exec);
    if (chatLaunch) return chatLaunch;

    // Everything past here can touch secrets. A node that asks for one this
    // project doesn't have is misconfigured, and every reference to it would
    // quietly expand to "" — so reject before a session is touched or a byte is
    // staged.
    assertDeclaredSecretsExist(node.data.secrets, exec.secrets ?? {}, node.id);

    // Mode selection:
    // - Instructions only             → agentic loop with terminal_run/terminal_read + route.
    // - Command + Instructions        → write Command to PTY first, then enter the same agentic loop.
    // - Command only (no Instructions)→ deterministic fast path — write Command and return.
    // The agentic path requires `runAgent` (the AgentRun entry); without it we
    // fall back to the deterministic path (which will surface a clear error
    // when Command is also blank).
    const command = (node.data.command ?? '').trim();
    const instructionsRaw = ((node.data as any).instructions ?? '').trim();

    if (instructionsRaw && this.deps.runAgent) {
      // Resolve `{{$job.foo}}` / `{{nodes.x.y}}` / `{{secret.NAME}}` placeholders
      // before the agent sees the prompt — matches the contract advertised by
      // the Terminal inspector's variables helper. Secrets are merged into a
      // LOCAL template context (they are deliberately absent from persisted ctx).
      // `{{secret.NAME}}` in instructions resolves to the SHELL REFERENCE
      // `$NAME`, never the value: instructions become the agent's prompt, and a
      // credential in the model's context is a credential it can repeat into
      // chat, a tool call, or the terminal. The agent doesn't need the value —
      // the var is exported in its shell (and describeTerminalSecrets tells it
      // to use `$NAME`), so a reference is what it can actually act on.
      const scoped = scopeSecrets(exec.secrets ?? {}, node.data.secrets);
      const secretRefs = Object.fromEntries(Object.keys(scoped).map(n => [n, `$${n}`]));
      const instructions = resolveString(instructionsRaw, { ...exec.ctx, secret: secretRefs, memory: memoryTemplateValue(exec) });
      return this.executeAgentic(node, exec, instructions, command || undefined);
    }
    return this.executeDeterministic(node, exec);
  }

  // ---------------------------------------------------------------------------
  // Deterministic mode: write argv literally into the PTY.
  // ---------------------------------------------------------------------------

  private async tryLaunchChatOwnedClaude(node: TermNode, exec: ExecutionContext): Promise<unknown | null> {
    const job = exec.ctx.$job as (JobCoderContext & { claudeSessionId?: string }) | undefined;
    if (job?.coderLaunchMode !== 'chat') return null;
    if (node.data.liveCoder?.kind === 'codex') return this.launchChatOwnedCodex(node, exec, job);
    if (node.data.liveCoder?.kind !== 'claude') return null;
    if (!this.deps.chatOwnedClaude) {
      throw new Error('terminal: this job was created for Chat, but Claude Code chat is unavailable');
    }
    if (node.data.secrets?.length) {
      throw new Error('terminal: chat-owned coder launch cannot apply terminal Secret Variables');
    }

    const terminalLabel = (node.data.terminalId ?? 'terminal_1').trim() || 'terminal_1';
    const cwd = coderWorkingDir(node.data.cwd, job);
    const agentId = job.channelId ?? exec.agentId ?? undefined;
    const claudeSessionId = job.claudeSessionId;
    if (!job.taskId || !cwd || !agentId || !claudeSessionId) {
      throw new Error('terminal: chat-owned coder launch is missing its task, channel, working directory, or conversation id');
    }

    // Keep an idle shell behind the Terminal Executor of the existing VIEW switch.
    // No coder command is written to it; it only becomes the conversation owner
    // if the user explicitly hands the chat to Terminal later.
    const terminal = await this.deps.sessionResolver!.resolveOrCreate(exec.jobId, terminalLabel);
    // The node's command IS the authored prompt (task details plus whatever
    // finish-up policy the author kept in the same argument); `chatPrompt` is
    // an explicit override. A graph authored before that field existed must
    // still run the coder on what its command says, not on bare task details.
    const promptTemplate = node.data.liveCoder.chatPrompt
      ?? promptFromClaudeKickoff(node.data.command ?? '')
      ?? '{{$job.allTaskDetails}}';
    const prompt = resolveString(promptTemplate, exec.ctx);
    const spec = deriveJobClaudeLaunchSpec({ taskId: job.taskId, cwd, prompt });
    if (claudeSessionId !== spec.claudeSessionId) {
      throw new Error('terminal: derived Claude conversation id disagrees with the job context');
    }
    const result = await this.deps.chatOwnedClaude.launch({
      jobId: exec.jobId,
      agentId,
      terminalId: terminal.sessionId,
      spec,
    });
    console.log(`[terminal] job=${exec.jobId} terminal=${terminalLabel} — Claude launched in Chat (${result.instanceId})`);
    return {
      sessionId: terminal.sessionId,
      terminalId: terminalLabel,
      command: 'claude',
      created: terminal.created,
      branch: 'chat',
      chatInstanceId: result.instanceId,
      resumed: result.resumed,
      submitted: result.submitted,
      output: '',
      exitCode: null,
    };
  }

  /**
   * The Codex counterpart of the chat-owned launch above: the job's coder is
   * a Codex chat session (a `codex app-server` running the job's thread) bound to the coder
   * terminal, not a TUI in it. The prompt is the node's own — `chatPrompt`,
   * or read back out of the kickoff command — resolved against the run.
   */
  private async launchChatOwnedCodex(node: TermNode, exec: ExecutionContext, job: JobCoderContext): Promise<unknown> {
    if (!this.deps.chatOwnedCodex) {
      throw new Error('terminal: this job was created for Chat, but Codex chat is unavailable');
    }
    if (node.data.secrets?.length) {
      throw new Error('terminal: chat-owned coder launch cannot apply terminal Secret Variables');
    }
    const terminalLabel = (node.data.terminalId ?? 'terminal_1').trim() || 'terminal_1';
    const cwd = coderWorkingDir(node.data.cwd, job);
    const agentId = job.channelId ?? exec.agentId ?? undefined;
    const taskId = job.taskId ?? exec.jobId;
    if (!cwd || !agentId) {
      throw new Error('terminal: chat-owned coder launch is missing its channel or working directory');
    }
    const terminal = await this.deps.sessionResolver!.resolveOrCreate(exec.jobId, terminalLabel);
    const promptTemplate = node.data.liveCoder?.chatPrompt
      ?? promptFromCodexKickoff(node.data.command ?? '')
      ?? '{{$job.allTaskDetails}}';
    const prompt = resolveString(promptTemplate, exec.ctx);
    const result = await this.deps.chatOwnedCodex.launch({ jobId: exec.jobId, agentId, terminalId: terminal.sessionId, taskId, cwd, prompt });
    console.log(`[terminal] job=${exec.jobId} terminal=${terminalLabel} — Codex launched in Chat (${result.instanceId})`);
    return {
      sessionId: terminal.sessionId,
      terminalId: terminalLabel,
      command: 'codex',
      created: terminal.created,
      branch: 'chat',
      chatInstanceId: result.instanceId,
      resumed: result.resumed,
      submitted: result.submitted,
      output: '',
      exitCode: null,
    };
  }

  /**
   * Live-message trigger backward-compat shim: legacy coder graphs wire the
   * `widget-message`/`chat-message` trigger straight at this terminal node. The
   * injection logic now lives in the shared liveCoderDelivery module (and is a
   * first-class `live-coder` node for new graphs); here we just delegate,
   * passing the built-in default resume command — a legacy terminal node has no
   * editable injection command (its `command` is the LAUNCH command).
   *
   * Returns null when this run is not a live-message delivery.
   *
   * Hoisted out of the deterministic path so it runs BEFORE the declared-secret
   * preflight: this mode never touches the node's command, resolves a
   * placeholder, or injects an env, so a stale `data.secrets` entry must not
   * stop a real user's message from reaching the coder.
   */
  private async tryDeliverLiveMessage(
    node: TermNode,
    exec: ExecutionContext,
  ): Promise<unknown | null> {
    const trig = exec.ctx.$trigger as { kind?: string; origin?: LiveMessageOrigin; message?: string; actor?: { name?: string | null; externalUserId?: string } } | undefined;
    if ((trig?.kind !== 'widget-message' && trig?.kind !== 'chat-message') || !trig.message) return null;

    const terminalId = (node.data.terminalId ?? 'terminal_1').trim() || 'terminal_1';
    const job = exec.ctx.$job as (JobCoderContext & { claudeSessionId?: string }) | undefined;
    const taskId = job?.taskId ?? exec.jobId;
    const worktreePath = job?.gitWorktreePath;
    const coderCwd = coderWorkingDir(node.data.cwd, job);
    const cdPrefix = worktreePath ? `cd ${shellQuote(worktreePath)} && ` : '';
    const kind = (node.data as { liveCoder?: { kind?: 'claude' | 'codex' } }).liveCoder?.kind ?? 'claude';
    const framed = frameLiveMessage(liveMessageOriginOf(trig), trig.actor, trig.message);
    // The session this coder can RESUME — the one pinned to this task, not "the newest
    // session in this folder", which in a shared checkout is whatever coder ran last,
    // possibly another task's. The pinning is also what lets a job with NO worktree
    // resume at all. Null when there is nothing to resume, in which case the command
    // below starts the session instead of failing at it.
    const coderSessionId = this.deps.resolveCoderSessionId?.(kind, { taskId, cwd: coderCwd }) ?? null;
    const resumeCommand = defaultResumeCommand(kind, {
      taskId,
      framed,
      cwd: coderCwd,
      cdPrefix,
      coderSessionId,
    });
    const { sessionId, branch } = await deliverLiveMessage(
      {
        sessionResolver: this.deps.sessionResolver!,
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
        cwd: coderCwd,
        claudeSessionId: job?.claudeSessionId,
      },
    );

    if (branch === 'refused') {
      // Fail CLOSED: this server cannot confine an untrusted (widget-origin)
      // job, so nothing was written to a PTY. Tell the user + mark the job
      // so it doesn't hang, and report delivered:false (NOT true).
      console.error(`[live-coder][delivery] (terminal shim) job=${exec.jobId} terminal=${terminalId} kind=${kind} refused: secure sandbox unavailable`);
      refuseUnconfinedLiveCoder(this.deps, { jobId: exec.jobId });
      return { sessionId, terminalId, command: trig.kind, delivered: false, reason: 'sandbox_unavailable', branch, output: '', exitCode: null };
    }

    // The message reached a coder, so the job is working — the same note the
    // Live Coder node makes on its own delivery. See {@link noteJobCoderWorking}.
    noteJobCoderWorking(this.deps, exec.jobId);

    // A `resumed` branch with no session id in hand LAUNCHED a fresh coder — so the
    // session it is about to mint belongs to this task. Here the coder's prompt is the
    // framed message, which is the WHOLE first user message codex will record (nothing is
    // appended to it), so it can be matched on equality rather than by prefix.
    if (branch === 'resumed' && !coderSessionId) {
      this.deps.noteCoderLaunch?.(kind, taskId, framed, true, coderCwd);
    }
    console.log(`[live-coder][delivery] (terminal shim) job=${exec.jobId} terminal=${terminalId} kind=${kind} session=${sessionId} branch=${branch}`);
    return { sessionId, terminalId, command: trig.kind, delivered: true, branch, output: '', exitCode: null };
  }

  /**
   * The coder binding for a node — its `$coder` template context, the session pinned to
   * the task, and the callback that records a fresh launch.
   *
   * EVERY terminal node gets a `$coder` binding, not just tagged ones; an untagged node
   * simply gets `sessionId: ''`. There is no session for a node that launches no coder,
   * and '' says exactly that. The alternative (omit it, let the reference throw) turns a
   * stored command the engine merely doesn't understand into a hard run failure with the
   * PTY already open. Only the SESSION LOOKUP and the launch record are gated on the tag.
   */
  private resolveCoder(node: TermNode, exec: ExecutionContext, cwd: string | undefined): {
    kind: 'claude' | 'codex' | undefined;
    sessionId: string | null;
    ctx: Record<string, unknown>;
    /** Records a fresh launch. MUST be called BEFORE the command reaches the PTY. */
    noteLaunch: () => void;
  } {
    const kind = node.data.liveCoder?.kind;
    if (!kind) {
      return { kind: undefined, sessionId: null, ctx: { $coder: { sessionId: '' } }, noteLaunch: () => {} };
    }
    const job = exec.ctx.$job as JobCoderContext | undefined;
    const taskId = job?.taskId ?? exec.jobId;
    const sessionId =
      this.deps.resolveCoderSessionId?.(kind, { taskId, cwd: coderWorkingDir(cwd, job) }) ?? null;

    return {
      kind,
      sessionId,
      ctx: { $coder: { sessionId: sessionId ?? '' } },
      noteLaunch: () => {
        if (!sessionId) {
          this.deps.noteCoderLaunch?.(kind, taskId, launchPrompt(exec.ctx), false, coderWorkingDir(cwd, job));
        }
      },
    };
  }

  /**
   * Is a coder — ANY coder — running in the PTY we are about to write to?
   *
   * The question is about the PTY, not about this node. A PTY whose foreground is a
   * coder's TUI has no shell prompt: everything written to it lands INSIDE the coder's
   * conversation as if the user had typed it. That is true of a launch command, and of
   * the line `injectEnv` writes to source the staged env file — so the guard cannot key
   * on whether THIS node calls itself a coder.
   *
   * It used to. That was exploitable: PTY sessions are keyed by `terminalId`, so an
   * agentic node holding `modify_workflow` could add a NEW terminal node with the same
   * terminalId, leave `liveCoder` unset, route to it, and have its command typed straight
   * into the running coder's conversation — and from there into the model's context and
   * codex's rollout file on disk.
   *
   * Answered by walking the PTY's own process tree, not a global `pgrep` (which matches
   * any coder on the machine, including another job's). A freshly-created PTY cannot have
   * one, so it is not even asked.
   */
  private ptyOwnedByCoder(sessionId: string, created: boolean): 'claude' | 'codex' | null {
    return coderOwningPty(
      this.deps.isCoderAlive ? { isCoderAlive: this.deps.isCoderAlive } : {},
      sessionId,
      created,
    );
  }

  private async executeDeterministic(
    node: TermNode,
    exec: ExecutionContext,
  ): Promise<unknown> {
    const terminalId = (node.data.terminalId ?? 'terminal_1').trim() || 'terminal_1';
    const cwd = node.data.cwd?.trim();

    // `command` is a shell source string: `{{...}}` placeholders expand with
    // shell-escaped values inline, surrounding shell syntax (flags, pipes,
    // `&&`, etc.) is preserved verbatim. See `resolveShellCommand` in
    // ../templating.ts for the substitution rules.
    const source = node.data.command;
    if (!source || !source.trim()) throw new Error('terminal: command must be non-empty');
    // Merge the run's Secret Variables into a LOCAL template context so
    // {{secret.NAME}} resolves alongside standard {{$job.*}} / {{nodes.*}}
    // references — secrets are NOT placed on the persisted `exec.ctx`.
    // Only the secrets this node declared in `data.secrets` are visible to it.
    const secrets = scopeSecrets(exec.secrets ?? {}, node.data.secrets);
    // `{{secret.NAME}}` becomes a `${NAME}` shell expansion, NOT the literal
    // value — the value would be echoed by the pty into the terminal, the
    // persisted scrollback and the clean log. The shell resolves it from the
    // environment injected below.
    // `$coder.sessionId` — the resumable session PINNED to this task, so a coder template
    // can be an idempotent start-or-resume instead of always restarting the task from its
    // description. Empty on the first launch; the task's own session id on every launch
    // after it. (`{{secret.X}}` still compiles to a `${X}` shell expansion, never a value.)
    const coder = this.resolveCoder(node, exec, cwd);
    const cmdLine = resolveShellCommandWithEnvSecrets(
      source,
      { ...exec.ctx, ...coder.ctx, secret: secrets, memory: memoryTemplateValue(exec) },
      new Set(Object.keys(secrets)),
    );
    // Best-effort first-token extraction for the return value / logs. Split
    // BEFORE template substitution so callers see the command name
    // (`claude`), not its first templated argument.
    const firstToken = source.trim().split(/\s+/, 1)[0] ?? source;

    const { sessionId, created } = await this.deps.sessionResolver!.resolveOrCreate(
      exec.jobId,
      terminalId,
    );

    if (created) {
      await this.deps.chatNotifier?.systemMessage(
        exec.jobId,
        `Workflow opened a new terminal: "${terminalId}"`,
      );
    }

    // Nothing is written to a PTY a coder owns — not the command, and not the line
    // `injectEnv` writes to source its staged env file. That PTY has no shell prompt;
    // every byte lands inside the coder's conversation.
    const ptyCoder = this.ptyOwnedByCoder(sessionId, created);
    if (ptyCoder) {
      console.log(`[terminal] job=${exec.jobId} terminal=${terminalId} — ${ptyCoder} owns this PTY, nothing written`);
      return { sessionId, terminalId, command: firstToken, created, skipped: 'coder_owns_pty', output: '', exitCode: null };
    }

    // Nothing to resume → this launch MINTS the task's session. Recorded BEFORE the write,
    // so the stamp precedes the timestamp codex writes into its own session.
    coder.noteLaunch();

    // Export the node's declared Secret Variables into the shell, and clear the
    // ones it did NOT declare (a terminal session is shared across nodes, so an
    // earlier node's secret would otherwise still be sitting in this shell).
    //
    // NOT by typing `export NAME=value` into the PTY — a pty echoes its input,
    // so that put every value in plaintext into the terminal the user is
    // watching, the scrollback we persist to disk, and the clean log agents
    // read. injectEnv stages them out-of-band; only a filename crosses the PTY.
    const injected = this.deps.sessionResolver!.injectEnv(
      sessionId,
      secrets,
      secretsToUnset(exec.secrets ?? {}, node.data.secrets),
    );
    // Fail CLOSED. `{{secret.X}}` compiled to `${X}`, which the shell resolves
    // from the env we just tried to stage. If that failed, `${X}` expands to the
    // empty string and the command would run silently un-credentialed (e.g.
    // `gh auth login --with-token ""`) while reporting success.
    assertSecretsDelivered(injected, secrets, node.id);

    // Writing a coder launch command CLAIMS the PTY from this instant — bash needs a moment
    // to fork the process, and a node that runs in that gap would otherwise probe, see no
    // coder, and write into the TUI that is about to come up. Placed AFTER the secret
    // preflight above: if that throws, no command is written, so nothing claimed the PTY.
    if (coder.kind) {
      markCoderLaunched(sessionId, coder.kind);
      // …and the job itself is working again from this instant. Nothing
      // downstream of here says so — the run that got us here finishes in
      // seconds while the coder works for minutes. See {@link noteJobCoderWorking}.
      noteJobCoderWorking(this.deps, exec.jobId);
    }

    const line = cwd ? `cd ${shellEscape(cwd)} && ${cmdLine}` : cmdLine;

    // Emit the user-visible command line. Redact it so raw secret values
    // never surface in workflow events (no-op when no secrets are attached).
    // When capturing, the sentinel-wrapped form is what's written to the PTY —
    // the sentinels are internal plumbing and never appear in the emitted event.
    const emitLine = exec.redactor ? exec.redactor.redact(`$ ${line}\n`) : `$ ${line}\n`;
    exec.emit(emitLine);

    const tm = this.deps.terminalManager;

    // Capture is OPT-IN. Default (captureOutput unset/false) is fire-and-forget —
    // correct for launching interactive/long-lived sessions (claude code, dev
    // servers) the user interacts with in the terminal tab.
    if (node.data.captureOutput !== true) {
      // Fire-and-forget: write the plain command, return immediately. No sentinels.
      this.deps.sessionResolver!.write(sessionId, line + '\r');
      return { sessionId, terminalId, command: firstToken, created, output: '', exitCode: null };
    }

    // Capture path (opt-in): requires a terminal manager to read the PTY's clean
    // scrollback. Misconfiguration (captureOutput without a wired manager) is a
    // hard error rather than a silently-empty result.
    if (!tm) {
      throw new Error('terminal: captureOutput is enabled but no terminal manager is wired to read output');
    }

    // Wrap with begin/end sentinels, write, and poll the clean scrollback until
    // the command finishes (or a bounded timeout). Exposes stdout + exit code
    // downstream as {{node.output}} / {{node.exitCode}}.
    const { wrapped, token } = buildWrappedLine(line, newToken());
    this.deps.sessionResolver!.write(sessionId, wrapped + '\r');
    const captured = await pollForOutput(() => tm.getCleanLog(sessionId) ?? '', token, {
      timeoutMs: CAPS.TERMINAL_CAPTURE_TIMEOUT_MS,
      pollIntervalMs: 100,
      signal: exec.signal,
    });

    return {
      sessionId,
      terminalId,
      command: firstToken,
      created,
      output: captured.output,
      exitCode: captured.exitCode,
      ...(captured.timedOut ? { timedOut: true } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // Agentic mode: AgentRun with node-scoped terminal_run / terminal_read
  // tools + auto-injected route() and universal modify_workflow.
  // ---------------------------------------------------------------------------

  private async executeAgentic(
    node: TermNode,
    exec: ExecutionContext,
    instructions: string,
    initialCommand: string | undefined,
  ): Promise<unknown> {
    if (!this.deps.runAgent) throw new Error('terminal: runAgent not wired (agentic mode requires AgentRun)');
    if (!this.deps.resolveAgent) throw new Error('terminal: resolveAgent not wired (agentic mode requires an agent identity)');

    const terminalId = (node.data.terminalId ?? 'terminal_1').trim() || 'terminal_1';
    const cwd = node.data.cwd?.trim();
    // Only the secrets this node declared in `data.secrets` are exported into
    // the PTY, advertised to the agent, or resolvable via {{secret.NAME}}.
    const secrets = scopeSecrets(exec.secrets ?? {}, node.data.secrets);

    const { sessionId, created } = await this.deps.sessionResolver!.resolveOrCreate(
      exec.jobId,
      terminalId,
    );

    if (created) {
      await this.deps.chatNotifier?.systemMessage(
        exec.jobId,
        `Workflow opened a new terminal: "${terminalId}"`,
      );
    }

    // A coder command reaches this path too — the migration wraps ANY stored codex command,
    // and a coder node can carry instructions — so it gets the same `$coder` binding and the
    // same PTY guard as the deterministic path. Answered HERE, before anything at all is
    // written (including injectEnv's line), because a PTY whose coder is running has no
    // shell prompt: every byte lands inside the coder's conversation.
    const coder = this.resolveCoder(node, exec, cwd);
    const ptyCoder = this.ptyOwnedByCoder(sessionId, created);
    const coderOwnsPty = ptyCoder !== null;
    if (coderOwnsPty) {
      console.log(`[terminal] job=${exec.jobId} terminal=${terminalId} — ${ptyCoder} owns this PTY, nothing written (agentic)`);
    }

    // Export the node's declared Secret Variables into the shell BEFORE any
    // command runs, so both the optional initial command and every command the
    // agent issues via terminal_run can reference $NAME — and clear every
    // project secret it did NOT declare, so a prompt-injected agent cannot read
    // a credential this node was never granted out of a shell an earlier node
    // left it in. Injected out-of-band — typing `export NAME=value` would echo
    // every value into the terminal, the scrollback and the clean log.
    // Skipped entirely when a coder owns the PTY: staging writes a line into that PTY,
    // and there is nothing to credential anyway — the agent gets no tool that can run a
    // command there (see the tool set below).
    if (!coderOwnsPty) {
      const injected = this.deps.sessionResolver!.injectEnv(
        sessionId,
        secrets,
        secretsToUnset(exec.secrets ?? {}, node.data.secrets),
      );
      // Fail CLOSED — see the deterministic path. Worse here: we are about to tell
      // the agent these env vars exist, so it would build commands around `$NAME`
      // vars that are not actually set.
      assertSecretsDelivered(injected, secrets, node.id);
    }

    // Tell the agent which secret env vars exist (names only, no values).
    let effectiveInstructions = instructions + describeTerminalSecrets(secrets);

    // When a Command is paired with Instructions, write it to the PTY first so
    // the agent picks up the conversation after the deterministic kick-off.
    // The agent observes results via `terminal_read`; we surface the line we
    // sent in the prompt so it knows what to look for. Secret placeholders
    // resolve here too (alongside $job/$nodes refs) via a LOCAL context.
    if (initialCommand) {
      if (coderOwnsPty) {
        effectiveInstructions =
          `${effectiveInstructions}\n\n` +
          `NOTE: the ${ptyCoder} session in this terminal is already running, so no launch command was sent. ` +
          `Use \`terminal_read\` to see where it is, then continue with the task above.`;
      } else {
        const resolved = resolveShellCommandWithEnvSecrets(
          initialCommand,
          { ...exec.ctx, ...coder.ctx, secret: secrets, memory: memoryTemplateValue(exec) },
          new Set(Object.keys(secrets)),
        );
        coder.noteLaunch();
        if (coder.kind) {
          markCoderLaunched(sessionId, coder.kind);
          noteJobCoderWorking(this.deps, exec.jobId);
        }
        const line = cwd ? `cd ${shellEscape(cwd)} && ${resolved}` : resolved;
        this.deps.sessionResolver!.write(sessionId, line + '\r');
        // Redact so a raw secret value templated inline never lands in events.
        exec.emit(exec.redactor ? exec.redactor.redact(`$ ${line}\n`) : `$ ${line}\n`);
        effectiveInstructions =
          `${effectiveInstructions}\n\n` +
          `NOTE: The command \`${exec.redactor ? exec.redactor.redact(line) : line}\` has already been written to this terminal. ` +
          `Use \`terminal_read\` (pass wait_seconds if it is long-running) to observe its output, then continue with the task above.`;
      }
    }

    const agent = this.deps.resolveAgent(exec.jobId, exec.agentId);
    if (!agent) {
      throw new Error(`terminal: agent ${exec.agentId ?? '(null)'} not found for job ${exec.jobId}`);
    }

    // Per-run read position: scrollback that predates this node's activity is
    // history the agent never asked for — start the cursor at the current end
    // so tool results only ever contain output this node's commands produced.
    // The initial command's output arrives asynchronously via the PTY, never
    // synchronously, so the cursor still precedes it.
    const cursor: ScrollbackCursor = {
      pos: this.deps.terminalManager?.getCleanLog(sessionId)?.length ?? 0,
    };
    // Snapshot the start position NOW — terminal_read advances `cursor.pos`
    // as the agent consumes output, but the auto-captured `.output` below
    // must cover EVERYTHING this node produced, not just the unread tail.
    const nodeOutputStart = cursor.pos;

    // Node-scoped terminal tools — pre-bind sessionId + cwd so the agent
    // doesn't have to pick them. Names shadow the universal terminal_run /
    // terminal_read so the LLM sees a single tool of each name.
    const toolCtx: AgenticTerminalToolContext = {
      sessionResolver: this.deps.sessionResolver!,
      terminalManager: this.deps.terminalManager,
      // Re-asked on every write: the coder may arrive after the tool set was chosen.
      ptyOwnedByCoder: () => this.ptyOwnedByCoder(sessionId, false),
      sessionId,
      terminalId,
      cwd,
      cursor,
      signal: exec.signal,
      redact: exec.redactor ? (s: string): string => exec.redactor!.redact(s) : undefined,
    };
    // A PTY the coder owns is READ-ONLY to us. Skipping the launch write is not enough:
    // `terminal_run` and `terminal_interrupt` write to the same PTY, so one
    // `terminal_run` would type straight into the coder's conversation. The agent gets
    // the read tool and nothing that writes — it can still observe the coder and route,
    // which is all this node can honestly do while someone else holds the shell.
    const nodeScopedTools: AdditionalTool[] = coderOwnsPty
      ? [buildTerminalReadTool(toolCtx)]
      : [
        buildTerminalRunTool(toolCtx),
        buildTerminalReadTool(toolCtx),
        buildTerminalInterruptTool(toolCtx),
      ];

    const outputCapture: NodeOutputCapture = { value: null };
    nodeScopedTools.push(buildProvideOutputTool(outputCapture));

    if (coderOwnsPty) {
      effectiveInstructions =
        `${effectiveInstructions}\n\n` +
        `IMPORTANT: the ${ptyCoder} session in this terminal is running and owns the shell, so this ` +
        `terminal is READ-ONLY for you: you have \`terminal_read\` and no way to run commands here. ` +
        `Observe its output and route accordingly.`;
    }

    const handle = await this.deps.runAgent(buildAgenticRunArgs({
      agent, node, exec,
      baseToolPolicyInclude: coderOwnsPty
        ? ['terminal_read']
        : ['terminal_run', 'terminal_read', 'terminal_interrupt'],
      nodeScopedTools,
      instructions: effectiveInstructions + PROVIDE_OUTPUT_INSTRUCTION,
      userMessage: 'Begin. Use the available tools to achieve the node\'s purpose, then call `route` when a condition matches an outgoing edge.',
      ...(this.deps.workflowService !== undefined ? { workflowService: this.deps.workflowService } : {}),
      ...(this.deps.engine !== undefined ? { engine: this.deps.engine } : {}),
      ...(this.deps.approvalStore !== undefined ? { approvalStore: this.deps.approvalStore } : {}),
      ...(this.deps.chatPoster !== undefined ? { chatPoster: this.deps.chatPoster } : {}),
    }));

    const result = await handle.result;
    assertAgenticLoopCompleted(result, 'terminal');

    // Auto-capture the node's terminal output as `.output` — exact shape
    // parity with the deterministic captureOutput path, so a downstream
    // `{{terminalNode.output}}` resolves whether or not the node ran
    // agentically and regardless of which field names the agent chose for
    // `provide_output`. (Regression: a fetch-titles node
    // provided `titles` while the downstream codex command referenced
    // `.output` → `templating: unresolved reference` killed the run.)
    // Agent-provided fields win on name collision; routing fields stay
    // reserved on top.
    const autoOutput = ((): Record<string, unknown> | null => {
      const log = this.deps.terminalManager?.getCleanLog(sessionId);
      if (log === null || log === undefined) return null;
      let slice = log.slice(nodeOutputStart);
      if (slice.length > MAX_TOOL_OUTPUT_CHARS) {
        slice = slice.slice(-MAX_TOOL_OUTPUT_CHARS);
      }
      if (exec.redactor) slice = exec.redactor.redact(slice);
      return { output: slice };
    })();

    return withProvidedOutput(
      {
        takenEdgeId: result.takenEdgeId,
        routeReason: result.routeReason ?? null,
        sessionId,
        terminalId,
        turns: 0, // turn count is now internal to AgentRun; field preserved for back-compat with consumers
        tokensConsumed: result.tokensConsumed,
        ...(result.fallback ? { fallback: result.fallback } : {}),
        ...(result.terminalFailure ? { terminalFailure: result.terminalFailure } : {}),
      },
      autoOutput,
      outputCapture.value,
    );
  }
}

// ---------------------------------------------------------------------------
// Node-scoped tool builders
// ---------------------------------------------------------------------------

/** Mutable per-node-run read position into the session's clean scrollback. */
export interface ScrollbackCursor { pos: number }

/** Tail-cap for a single tool result so one chatty command can't blow up a turn. */
const MAX_TOOL_OUTPUT_CHARS = 16_000;

const DEFAULT_RUN_TIMEOUT_S = 120;
const DEFAULT_READ_QUIET_MS = 2_000;
const POLL_INTERVAL_MS = 100;

/** Clamp an agent-supplied seconds value to [1s, capture cap], in ms. */
function clampTimeoutMs(seconds: unknown, fallbackS: number): number {
  const capS = CAPS.TERMINAL_CAPTURE_TIMEOUT_MS / 1000;
  const n = typeof seconds === 'number' && Number.isFinite(seconds) ? seconds : fallbackS;
  return Math.min(Math.max(n, 1), capS) * 1000;
}

/** Everything the node-scoped terminal tools need, pre-bound per node run. */
export interface AgenticTerminalToolContext {
  sessionResolver: TerminalSessionResolver;
  terminalManager: TerminalManagerReader | undefined;
  /**
   * Answers "does a coder own this PTY?" AT CALL TIME.
   *
   * The tool SET is chosen once, when the node starts. That is not enough: a coder can take
   * the terminal while the model is still running (its own launch is fire-and-forget, or a
   * live-chat message resumes one), and by then `terminal_run` is already in the model's
   * hands. Every write re-asks.
   */
  ptyOwnedByCoder?: () => 'claude' | 'codex' | null;
  sessionId: string;
  terminalId: string;
  cwd: string | undefined;
  /** Shared read position — both tools return only scrollback past this. */
  cursor: ScrollbackCursor;
  signal?: AbortSignal | undefined;
  /** Redacts secret values before output reaches the model. */
  redact?: ((s: string) => string) | undefined;
  /** Override for terminal_read's quiescence window (tests; default 2s). */
  quietMs?: number | undefined;
  /** Override for poll cadence (tests; default 100ms). */
  pollIntervalMs?: number | undefined;
  /**
   * When true, `terminal_run` enforces the live-coder deny-list (blocks
   * destructive commands: force-push, history rewrite, branch deletion,
   * PR merge, deploy, secret reads). Set for Runtime Operator turns so
   * staff messages cannot trigger destructive operations through the agent.
   */
  liveCoder?: boolean | undefined;
}

/**
 * Slice the scrollback the agent has not yet seen, advance the cursor, and
 * apply redaction + tail-cap. Handles upstream clean-log eviction (scrollback
 * shrank below the cursor) by resetting to the start with an explicit note.
 */
function consumeDelta(ctx: AgenticTerminalToolContext, scrollback: string): string {
  let prefix = '';
  if (scrollback.length < ctx.cursor.pos) {
    prefix = '(earlier output was truncated by scrollback limits)\n';
    ctx.cursor.pos = 0;
  }
  let slice = scrollback.slice(ctx.cursor.pos);
  ctx.cursor.pos = scrollback.length;
  if (slice.length > MAX_TOOL_OUTPUT_CHARS) {
    prefix += `(output truncated to the last ${MAX_TOOL_OUTPUT_CHARS} characters)\n`;
    slice = slice.slice(-MAX_TOOL_OUTPUT_CHARS);
  }
  const text = prefix + slice;
  return ctx.redact ? ctx.redact(text) : text;
}

export function buildTerminalRunTool(ctx: AgenticTerminalToolContext): AdditionalTool {
  const capS = CAPS.TERMINAL_CAPTURE_TIMEOUT_MS / 1000;
  const definition: Tool = {
    name: 'terminal_run',
    description:
      `Run a shell command in terminal "${ctx.terminalId}"` +
      (ctx.cwd ? ` (cwd: ${ctx.cwd})` : '') +
      '. Waits for the command to finish and returns its output and exit code in one call — ' +
      'do NOT poll with terminal_read while it runs. For commands that intentionally never exit ' +
      '(dev servers, interactive TUIs), pass background:true to start them without waiting.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'The shell command to run.' },
        timeout_seconds: {
          type: 'number',
          description:
            `How long to wait for completion (default ${DEFAULT_RUN_TIMEOUT_S}, max ${capS}). ` +
            'On timeout you get the partial output and the command keeps running.',
        },
        background: {
          type: 'boolean',
          description: 'Start the command without waiting for it to finish (long-lived processes like dev servers).',
        },
      },
      required: ['command'],
    },
  };
  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    const command = String(input.command ?? '');

    // A coder may have taken the PTY since this tool was handed over. Writing now would type
    // the command into its conversation, not a shell.
    const owner = ctx.ptyOwnedByCoder?.();
    if (owner) {
      return {
        success: false,
        output: `The ${owner} session in this terminal is running and owns the shell — it is READ-ONLY. ` +
          'Use `terminal_read` to observe it; you cannot run commands here.',
      };
    }

    // Live-coder deny-list: block destructive commands when this terminal
    // tool context is flagged as staff-driven (Runtime Operator persona).
    // The check fires BEFORE any PTY write so the command never reaches the shell.
    if (ctx.liveCoder) {
      const check = isCommandBlocked(command);
      if (check.blocked) {
        return {
          success: false,
          output: `[BLOCKED: ${check.reason ?? 'policy'}] This command is not permitted in staff-driven turns.`,
        };
      }
    }

    const line = ctx.cwd ? `cd ${shellEscape(ctx.cwd)} && ${command}` : command;
    const tm = ctx.terminalManager;

    // Fire-and-forget: explicit background, or no manager to observe completion with.
    if (input.background === true || !tm) {
      ctx.sessionResolver.write(ctx.sessionId, line + '\r');
      await new Promise<void>(r => setTimeout(r, 200));
      const snapshot = consumeDelta(ctx, tm?.getCleanLog(ctx.sessionId) ?? '');
      return { success: true, output: snapshot || '(command started in background)' };
    }

    // Foreground: sentinel-wrap and wait server-side — this costs the model
    // nothing (no API connection is open while a tool runs), which is the
    // whole point: one model call per command instead of one per poll.
    const timeoutMs = clampTimeoutMs(input.timeout_seconds, DEFAULT_RUN_TIMEOUT_S);
    const { wrapped, token } = buildWrappedLine(line, newToken());
    ctx.sessionResolver.write(ctx.sessionId, wrapped + '\r');
    const captured = await pollForOutput(() => tm.getCleanLog(ctx.sessionId) ?? '', token, {
      timeoutMs,
      pollIntervalMs: ctx.pollIntervalMs ?? POLL_INTERVAL_MS,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
    });
    // The sentinel slice is the command's precise output; mark the whole
    // scrollback as observed so later reads don't replay it.
    ctx.cursor.pos = (tm.getCleanLog(ctx.sessionId) ?? '').length;
    const body = ctx.redact ? ctx.redact(captured.output) : captured.output;
    const capped =
      body.length > MAX_TOOL_OUTPUT_CHARS
        ? `(output truncated to the last ${MAX_TOOL_OUTPUT_CHARS} characters)\n` + body.slice(-MAX_TOOL_OUTPUT_CHARS)
        : body;
    if (captured.timedOut) {
      return {
        success: true,
        output:
          `Command still running after ${Math.round(timeoutMs / 1000)}s. Partial output so far:\n${capped}\n\n` +
          'The command keeps running. If it is making progress, call terminal_read with wait_seconds to keep waiting — ' +
          'do NOT run the command again. If it appears STUCK or hung (no output, unreachable host), call ' +
          'terminal_interrupt to kill it and recover the shell.',
      };
    }
    return { success: true, output: `Command finished with exit code ${captured.exitCode}.\n${capped}` };
  };
  return { definition, handle };
}

export function buildTerminalReadTool(ctx: AgenticTerminalToolContext): AdditionalTool {
  const capS = CAPS.TERMINAL_CAPTURE_TIMEOUT_MS / 1000;
  const definition: Tool = {
    name: 'terminal_read',
    description:
      `Read NEW output from terminal "${ctx.terminalId}" since your last look. ` +
      'Pass wait_seconds to wait server-side for output to appear and settle instead of ' +
      'calling this repeatedly — waiting here is free; repeated calls are not.',
    input_schema: {
      type: 'object',
      properties: {
        wait_seconds: {
          type: 'number',
          description:
            `Wait up to this long for new output to appear and settle before returning (max ${capS}). ` +
            'Omit for an instant snapshot.',
        },
      },
    },
  };
  const handle = async (input: Record<string, unknown>): Promise<ToolResult> => {
    const tm = ctx.terminalManager;
    const read = (): string => tm?.getCleanLog(ctx.sessionId) ?? '';
    const waitS = input.wait_seconds;
    if (typeof waitS === 'number' && Number.isFinite(waitS) && waitS > 0 && tm) {
      await pollForQuiescence(read, {
        timeoutMs: clampTimeoutMs(waitS, DEFAULT_RUN_TIMEOUT_S),
        pollIntervalMs: ctx.pollIntervalMs ?? POLL_INTERVAL_MS,
        quietMs: ctx.quietMs ?? DEFAULT_READ_QUIET_MS,
        sinceLength: ctx.cursor.pos,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      });
    }
    const delta = consumeDelta(ctx, read());
    return { success: true, output: delta || '(no new output)' };
  };
  return { definition, handle };
}

/** Ctrl-C control byte — SIGINT to the PTY's foreground process group. */
const CTRL_C = '\x03';

/**
 * terminal_interrupt — recover a wedged terminal.
 *
 * Foreground `terminal_run` waits for the command's end-sentinel. A command
 * that never returns (a curl to an unreachable host with no --max-time, a
 * process stuck on input) never emits the sentinel, so terminal_run times out
 * but the shell stays BLOCKED on it — every subsequent terminal_run writes to a
 * PTY that can't execute it, so the agent sees "no output" forever with no way
 * out. (Regression: a no-timeout curl to an unreachable host wedged a node
 * for 8 minutes; even a printf got no output.) This tool sends Ctrl-C
 * (SIGINT) to kill the stuck foreground command and return control to the
 * shell, giving the agent a real recovery path instead of a dead node.
 */
export function buildTerminalInterruptTool(ctx: AgenticTerminalToolContext): AdditionalTool {
  const definition: Tool = {
    name: 'terminal_interrupt',
    description:
      `Send Ctrl-C (SIGINT) to terminal "${ctx.terminalId}" to STOP a command that is stuck or hanging ` +
      '(e.g. a network call to an unreachable host, or a process waiting on input). Use this to RECOVER ' +
      'when terminal_run keeps timing out and new commands return no output — a wedged foreground command ' +
      'is blocking the shell. After interrupting, the prompt returns and you can run commands again. ' +
      'Do NOT use it for processes you intentionally started with background:true.',
    input_schema: { type: 'object', properties: {} },
  };
  const handle = async (): Promise<ToolResult> => {
    const owner = ctx.ptyOwnedByCoder?.();
    if (owner) {
      return {
        success: false,
        output: `The ${owner} session in this terminal owns the shell — Ctrl-C would interrupt IT, not a command. Not sent.`,
      };
    }
    ctx.sessionResolver.write(ctx.sessionId, CTRL_C);
    // Let the shell terminate the foreground job and redraw its prompt.
    await new Promise<void>(r => setTimeout(r, 300));
    const delta = consumeDelta(ctx, ctx.terminalManager?.getCleanLog(ctx.sessionId) ?? '');
    return {
      success: true,
      output:
        'Sent Ctrl-C (SIGINT) to the terminal.\n' +
        (delta || '(no new output — the shell prompt should be ready; run your next command now)'),
    };
  };
  return { definition, handle };
}

/**
 * POSIX shell-escape a single argv element. Used because we type a string
 * into a pty (which then re-tokenizes via the shell).
 */
function shellEscape(s: string): string {
  if (s === '') return "''";
  if (/^[a-zA-Z0-9_./:@=-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}
