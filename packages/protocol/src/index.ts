import type { WorkflowEvent } from './workflow.js';
import { isToolId, type ToolId } from './tools/index.js';
import type { AutoDeployConfig, AutomaticDeployInfo, ScheduledDeploy } from './autoDeploy.js';
import type { AutoFixTestsConfig, AutoFixTestsState } from './autoFixTests.js';
import type { DeployFixLoop } from './deployFixLoop.js';
import type { QueuedDeploy } from './queuedDeploy.js';
import type { DeployAudit, DeployAuditRun } from './deployAudits.js';

// ============================================================================
// Redesign: Projects, Typed Channels, Agents, Tasks (Todos), Jobs
// ============================================================================
// Project = lightweight category (name, icon, color) that groups channels
// Channel = typed content area (chat, todo, browser) within a project
// AgentEntity = persistent server-wide identity (tools, prompt, model)
// Todo = community-upvoted work item linked to a todo-type channel
// Job = long-lived execution context where an agent works on a todo
// ============================================================================

// --- Channel Types ---

export type AppChannelType = 'chat' | 'todo' | 'browser' | 'files' | 'workflow';

/** One entry of {@link DEFAULT_PROJECT_CHANNELS}. */
export interface DefaultProjectChannel {
  type: AppChannelType;
  name: string;
  /**
   * The channel's `enabledFeatures` at creation. A chat room needs `'chat'`
   * (the same set a user-created chat channel gets — the client's chat views
   * and `isChatChannel` gate on it); the tab-backing channels carry none.
   */
  enabledFeatures: readonly ChannelFeature[];
}

/**
 * Every project's default chat room. Seeded by `POST /tanks` (as part of
 * {@link DEFAULT_PROJECT_CHANNELS}) and by the first-boot starter project.
 */
export const DEFAULT_GENERAL_CHANNEL: DefaultProjectChannel = {
  type: 'chat',
  name: 'general',
  enabledFeatures: ['chat'],
};

/**
 * Default channels created when a new project is created, in creation order.
 *
 * `#general` is the project's default chat room — the one row the channel
 * pane lists as a chat. The todo / App / files channels back the workspace
 * tabs and are never listed as chat rows (`backsWorkspaceTab` in `@runhq/ui`).
 */
export const DEFAULT_PROJECT_CHANNELS: readonly DefaultProjectChannel[] = [
  DEFAULT_GENERAL_CHANNEL,
  { type: 'todo', name: 'Todo', enabledFeatures: [] },
  { type: 'browser', name: 'App', enabledFeatures: [] },
  { type: 'files', name: 'files', enabledFeatures: [] },
];

// --- Projects ---

export interface ProjectGithubLink {
  installationId: number;
  repoOwner: string;
  repoName: string;
  defaultBranch: string;
  linkedAt: number;
  linkedByUserId: string | null;
  /**
   * When true, finishing an implementation job whose branch has an open PR
   * automatically runs an AI audit of that PR (result surfaces as a badge in
   * the Pull Requests tab). Optional for version skew with older servers.
   */
  autoAuditEnabled?: boolean;
  /**
   * When true, an AI audit that finishes with a failing verdict (one or more
   * blocking issues) automatically reopens the PR's coder job and hands it the
   * findings to fix — the same action the manual "Fix issues" button performs —
   * instead of waiting for a click. Bounded to a few rounds per PR so a change
   * the coder can't satisfy can't loop forever (see AutoGithubFollowupService).
   * Only meaningful when {@link autoAuditEnabled} is on. Optional for version
   * skew with older servers.
   */
  autoFixEnabled?: boolean;
  /**
   * When true, a task branch that finishes conflicting with its base branch
   * automatically reopens its coder job to rebase and resolve the conflicts —
   * the same action the manual "Resolve conflicts" button performs. Detected
   * when a job on the branch completes; bounded per branch to avoid loops.
   * Optional for version skew with older servers.
   */
  autoResolveConflictsEnabled?: boolean;
  /**
   * When true, a finished job's pull request is merged without anyone pressing
   * Merge: once the job is at rest, its task is done, the PR is open and out of
   * draft, and — when audits are on — the audit passed at the PR's current
   * head. GitHub stays the authority on everything else (branch protection,
   * required checks); a refusal is retried a few times as checks settle, then
   * handed back. Optional for version skew with older servers.
   */
  autoMergeEnabled?: boolean;
  /**
   * Whose work auto-merge may merge — workspace user ids (team members). A PR
   * merges on its own only when the person who CREATED its task and every person
   * who RAN its job (started it / owns it) are listed here — or, for a widget
   * ticket, its reporter is in `autoMergeAppUserIds`. Anyone else's work waits
   * for a manual merge, as do error-report and Evolve tasks, always. Both lists
   * empty with `autoMergeEnabled` on means nothing merges yet. Optional for
   * version skew.
   */
  autoMergeUserIds?: string[];
  /**
   * App users whose widget tickets auto-merge may merge — `widget_users.id`s, the
   * id a widget ticket's `createdBy` carries. Their own namespace, never mixed
   * with `autoMergeUserIds`: a ticket qualifies through this list only when it
   * came from the widget and was filed by this app user. Whoever ran its job must
   * still be a listed team member (a widget-started job has no member to vet).
   * Optional for version skew.
   */
  autoMergeAppUserIds?: string[];
  /**
   * When true, a merge that lands on GitHub but can't be fast-forwarded into
   * the workspace's LOCAL base branch (uncommitted or unpushed local work in
   * the way) automatically hands the reconciliation to the merged job's coder —
   * the same work order the "Sync in a job" button sends. Bounded per project.
   * Optional for version skew with older servers.
   */
  autoSyncBaseEnabled?: boolean;
}

/** Machine-readable classification of a project's GitHub link health. */
export type GithubLinkHealthCode =
  | 'ok'
  | 'no_grant'
  | 'not_associated'
  | 'installation_missing'
  | 'push_blocked'
  | 'base_branch_missing'
  | 'unknown';

/**
 * Whether a project's GitHub link can actually be used to push and open pull
 * requests right now — as opposed to merely having a stored link row. The
 * settings "Connected" badge historically only proved the row existed; this is
 * the live signal that catches a link whose authorization/installation has
 * silently broken (so finished jobs stop opening PRs).
 */
export interface GithubLinkHealth {
  /** False only for a DEFINITE, actionable break. Transient/indeterminate states
   *  report true so the UI never false-alarms on a GitHub hiccup. */
  healthy: boolean;
  code: GithubLinkHealthCode;
  /** User-facing explanation when unhealthy; null when healthy. */
  reason: string | null;
  /**
   * GitHub's CURRENT default branch for the linked repo, read fresh on every
   * health poll. Lets the workspace self-heal its stored mirror
   * (`ProjectGithubLink.defaultBranch`) when it drifts from GitHub (e.g. an
   * org renames `main` → `trunk`) instead of staying stale until a manual
   * relink. Absent/undefined on an older BE that doesn't send it yet — the
   * workspace must tolerate that by leaving the mirror untouched.
   */
  defaultBranch?: string | null;
}

export interface Project {
  id: string;
  serverId: string;
  name: string;
  icon?: string | null;
  color?: string | null;
  startingFolder?: string | null;
  /** Ordered workspace tab strip. Index 0 is the default tab. */
  tabs?: ProjectTabEntry[] | null;
  /**
   * @deprecated Mirror of the first {@link prPreviewStartCommands} entry, kept
   * populated for older server paths. Prefer the array.
   *
   * Single command run in a PR-preview worktree to start the dev server. Must
   * bind to `$PORT` (the allocated preview port the proxy probes). Empty/absent
   * = fall back to {@link prPreviewStartCommands}.
   */
  prPreviewStartCommand?: string | null;
  /**
   * Ordered list of commands run in a PR-preview worktree to start the dev
   * server(s). Each runs in its own terminal session, all sharing the same
   * `$PORT` (the proxy probes a single port — additional services are reached
   * via env, e.g. an existing BE). When present and non-empty this takes
   * precedence over the legacy single {@link prPreviewStartCommand}, which is
   * kept as a mirror of the first entry. Empty/absent = fall back to the legacy
   * single command.
   */
  prPreviewStartCommands?: PrPreviewStartCommand[] | null;
  /**
   * Optional one-time setup/install command run in a PR-preview worktree before
   * the start command (e.g. `pnpm i`). Runs once per worktree — skipped on
   * restart of an existing worktree, re-runs when the worktree is recreated.
   */
  prPreviewSetupCommand?: string | null;
  /**
   * How this project runs previews. Null/absent = `split` (today's behavior).
   * In `slot` mode the terminal entries of {@link tabs} are the single source
   * of truth for BOTH occupants and {@link prPreviewStartCommands} is not read
   * (but is preserved on disk, so switching back is lossless).
   */
  previewMode?: PreviewMode | null;
  /**
   * Pinned base port for the slot's contiguous block in `slot` mode. Every
   * occupant binds the same block, which is what keeps the preview URL stable
   * across a takeover. Null in `split` mode.
   */
  previewBasePort?: number | null;
  /** Shared daemons started once at boot; never owned by a preview slot. */
  previewServices?: PreviewServiceEntry[] | null;
  /**
   * Git-ignored files to copy from this project's checkout into a preview
   * worktree, as paths relative to the repo root. Glob syntax matches Worktree
   * Rules: `*` within a segment, `**` across segments.
   *
   * Empty/absent copies NOTHING. Opting in is deliberate — these are by
   * definition files git refuses to track, which in practice means credentials,
   * and a preview worktree is where coding agents run.
   */
  previewCopyPaths?: string[] | null;
  /**
   * Set when a human explicitly stopped the MAIN preview. Suppresses the
   * auto-restore that otherwise returns the slot to the main checkout whenever
   * it frees. Cleared by starting main again.
   */
  previewMainDisabled?: boolean;
  /** Project-wide auto-close policy for the job sessions of deployed tasks. */
  autoCloseDeployedJobs?: AutoCloseDeployedJobsConfig | null;
  /** Per-environment deploy configuration surfaced by the Deploy tab. */
  deployConfig?: DeployConfig | null;
  /** Deploy after merging — see autoDeploy.ts. Absent on servers that predate it. */
  autoDeploy?: AutoDeployConfig | null;
  /** The deploy scheduled because work landed, waiting for its time; null when none. */
  scheduledDeploy?: ScheduledDeploy | null;
  /** Fix failed deploys (formerly Fix failed tests) — see autoFixTests.ts. Absent on servers that predate it. */
  autoFixTests?: AutoFixTestsConfig | null;
  /** The fix jobs started since the chosen environment last deployed; null when none. */
  autoFixTestsState?: AutoFixTestsState | null;
  /** "Deploy until it works" — see deployFixLoop.ts. At most one per environment. */
  deployFixLoops?: DeployFixLoop[];
  /** Deploys a person queued behind a running one — see queuedDeploy.ts. At most one per environment. */
  queuedDeploys?: QueuedDeploy[];
  github?: ProjectGithubLink | null;
  /** Explicit base-branch override; null = Auto (follow the GitHub default). */
  baseBranchOverride?: string | null;
  /** Effective base branch: baseBranchOverride ?? github.defaultBranch ?? null. */
  baseBranch?: string | null;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
  // Populated on read
  activeJobs?: Job[];
  channels?: Channel[];
  // @deprecated — retained for backward compatibility during migration
  description?: string | null;
}

export interface CreateProjectInput {
  name: string;
  serverId: string;
  /** Slug entered by the user; the server composes the full filesystem path under its configured project base directory. */
  folderName?: string;
  /** Full filesystem path. Set internally by the route handler — clients should not send this. */
  startingFolder?: string;
  tabs?: ProjectTabEntry[];
  icon?: string;
  color?: string;
  sortOrder?: number;
}

export interface UpdateProjectInput {
  name?: string;
  icon?: string | null;
  color?: string | null;
  startingFolder?: string | null;
  tabs?: ProjectTabEntry[] | null;
  prPreviewStartCommand?: string | null;
  prPreviewStartCommands?: PrPreviewStartCommand[] | null;
  prPreviewSetupCommand?: string | null;
  previewMode?: PreviewMode | null;
  previewBasePort?: number | null;
  previewServices?: PreviewServiceEntry[] | null;
  previewCopyPaths?: string[] | null;
  previewMainDisabled?: boolean;
  autoCloseDeployedJobs?: AutoCloseDeployedJobsConfig | null;
  deployConfig?: DeployConfig | null;
  baseBranchOverride?: string | null;
  sortOrder?: number;
}

/**
 * One PR-preview start command. Each runs in its own terminal session inside the
 * PR worktree, all binding the shared `$PORT`. `name` is an optional label shown
 * on the terminal tab; the stable `id` (uuid) tags the terminal session.
 */
export interface PrPreviewStartCommand {
  id: string;
  name?: string;
  command: string;
}

/**
 * A shared daemon (database, queue, object store) that backs every preview of a
 * project.
 *
 * Deliberately NOT a preview-slot process: services start once at workspace
 * boot and are never owned by a slot, so no slot transition — swap, idle reap,
 * TTL reap, stop — can close them. A project's Postgres must not go down
 * because someone previewed a branch.
 */
export interface PreviewServiceEntry {
  id: string;
  name?: string;
  command: string;
}

/**
 * How a project runs previews.
 *
 * - `split` (default): today's behavior — an always-on Preview tab against the
 *   main checkout, plus independent PR previews on allocated ports. Two command
 *   lists that can drift apart.
 * - `slot`: one occupant at a time (main checkout OR one worktree) over a
 *   single `$PORT`-based command list on a pinned port block.
 */
export type PreviewMode = 'split' | 'slot';

/**
 * Who currently holds a project's preview slot.
 *
 * Branch alone never identifies an occupant — branch names alias across the
 * projects sharing a workspace — and `main` has no job at all, which is why
 * this is a discriminated union rather than a nullable jobId.
 */
export type SlotOccupantRef =
  | { kind: 'main'; projectId: string }
  | { kind: 'worktree'; projectId: string; jobId: string; branch: string };

export interface PreviewStartCommandSuggestion { name: string; command: string }
export type PreviewSetupStage = 'reading' | 'testing' | 'retry' | 'done' | 'failed';
export interface PreviewSetupProgress { stage: PreviewSetupStage; round: number; maxRounds: number; message: string }
export type PreviewSetupResult =
  | { ok: true;  setupCommand: string | null; startCommands: PreviewStartCommandSuggestion[]; rounds: number }
  | { ok: false; setupCommand: string | null; startCommands: PreviewStartCommandSuggestion[]; rounds: number; logs: string; error: string };

/**
 * The AI preview-command-setup picker offers exactly the two CLI kinds
 * `runHeadlessCoder` supports — never agent entities (login is per-KIND
 * credential file, not per-agent; see `coderResolver.ts`).
 */
export type PreviewCoderKind = 'claude' | 'codex';
export interface PreviewCoderKindOption { kind: PreviewCoderKind; label: string; loggedIn: boolean }

// --- Deploy ---

/**
 * What a successful deploy to an environment does to the project's tasks.
 *
 *  - `none`               — deploy only; no task is touched.
 *  - `promote`            — every task at `merged` (or at a lower-ranked
 *                           environment) is promoted to `deployed:<env id>`.
 *  - `promote_and_close`  — promote, and additionally auto-close each promoted
 *                           task's jobs whose branch is fully merged (no
 *                           remaining diff).
 *
 * Promotion is what gives a ticket a `deployed:<env id>` status, so it is also
 * what earns an environment a place in the public board's deploy vocabulary: a
 * `none` environment can never produce a ticket that names it, and the widget
 * therefore never offers it as a milestone step or status filter.
 */
export type DeploySuccessAction = 'none' | 'promote' | 'promote_and_close';

/** Every {@link DeploySuccessAction}, in increasing order of what they do. */
export const DEPLOY_SUCCESS_ACTIONS: readonly DeploySuccessAction[] = ['none', 'promote', 'promote_and_close'];

/**
 * The action an environment record specifies, tolerating config written before
 * `onDeploySuccess` existed.
 *
 * The field superseded a single `autoUpdateStatus` boolean that bundled both
 * promoting tasks and closing their jobs, so a legacy `true` means exactly
 * `promote_and_close`. Anything unrecognized (including a legacy `false`, a
 * missing field, or junk from a hand-edited config) is the inert `none` — the
 * safe reading, since it mutates nothing.
 */
export function normalizeDeploySuccessAction(
  env: { onDeploySuccess?: unknown; autoUpdateStatus?: unknown } | null | undefined,
): DeploySuccessAction {
  const raw = env?.onDeploySuccess;
  if (typeof raw === 'string' && (DEPLOY_SUCCESS_ACTIONS as readonly string[]).includes(raw)) {
    return raw as DeploySuccessAction;
  }
  return env?.autoUpdateStatus === true ? 'promote_and_close' : 'none';
}

/** Whether a successful deploy to this environment promotes tasks to `deployed:<env id>`. */
export function promotesTasks(env: { onDeploySuccess?: unknown; autoUpdateStatus?: unknown } | null | undefined): boolean {
  return normalizeDeploySuccessAction(env) !== 'none';
}

/** Whether a successful deploy to this environment also auto-closes promoted tasks' merged jobs. */
export function closesFinishedJobs(env: { onDeploySuccess?: unknown; autoUpdateStatus?: unknown } | null | undefined): boolean {
  return normalizeDeploySuccessAction(env) === 'promote_and_close';
}

/**
 * One configured deploy environment for a project (e.g. `staging`,
 * `production`). The deploy command runs in the project folder; `branch` names
 * the branch this environment ships and is used both to resolve the deployed
 * commit and to find merged tickets for the optional task-status auto-update.
 */
export interface DeployEnvironment {
  /** Stable id (uuid) — tags the environment across config edits and history. */
  id: string;
  /** Display name, e.g. "staging" or "production". */
  name: string;
  /**
   * Branch this environment deploys, e.g. "main" or "staging". Blank means the
   * project's base branch — read it through {@link deployEnvironmentBranch},
   * never directly.
   */
  branch: string;
  /**
   * Shell command run BEFORE the deploy command. A non-zero exit hard-gates the
   * deploy — the deploy command never runs. Empty/absent = no test phase.
   * Multiple lines allowed (handed to the shell as-is), like {@link command}.
   */
  testCommand?: string;
  /** Shell command run to perform the deploy, e.g. `npm run deploy`. */
  command: string;
  /**
   * What a successful deploy to this environment does to the project's tasks.
   * See {@link DeploySuccessAction}. Read it through {@link promotesTasks} /
   * {@link closesFinishedJobs} rather than comparing the literal, so legacy
   * config (see {@link normalizeDeploySuccessAction}) is handled uniformly.
   */
  onDeploySuccess: DeploySuccessAction;
  /**
   * Hex color (`#rrggbb`) identifying this environment across the UI: it tints
   * the deploy "rocket" badge on `deployed:<this env id>` jobs/tickets in the
   * job list, ticket detail, Deploy tab, and the public feedback board. Absent =
   * fall back to the neutral default deploy color ({@link DEFAULT_DEPLOY_ENV_COLOR}).
   */
  color?: string;
  /**
   * Where this environment is reachable, e.g. `https://staging.example.com` —
   * optional, absolute http(s), stored as {@link normalizeDeployEnvUrl} writes
   * it. It is how an environment is recognised in what the SDK reports: every
   * SDK sighting carries the site it ran on, so Settings › SDK can say whether
   * the SDK is running on THIS environment (`environmentSdkSites`).
   */
  url?: string;
}

/**
 * A user-entered environment URL as stored: an absolute http(s) URL with no
 * credentials, query or fragment, and no trailing slash. A bare host
 * (`staging.example.com`) is read as https. Null when it is not a site URL.
 */
export function normalizeDeployEnvUrl(input: string | null | undefined): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (!url.hostname || url.username || url.password) return null;
  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
}

/**
 * Neutral fallback tint for a deploy environment with no `color` set — the same
 * cyan the deploy rocket used before per-environment colors existed, so legacy
 * config renders unchanged.
 */
export const DEFAULT_DEPLOY_ENV_COLOR = '#22d3ee';

/**
 * Curated palette offered in the Deploy settings color picker. Hand-picked to be
 * mutually distinguishable and legible on the app's dark surfaces; the stored
 * value is the raw hex, so a custom color outside this list is still valid.
 */
export const DEPLOY_ENV_COLOR_PRESETS: readonly string[] = [
  '#22d3ee', // cyan
  '#34d399', // emerald
  '#a3e635', // lime
  '#facc15', // amber
  '#fb923c', // orange
  '#f87171', // red
  '#f472b6', // pink
  '#c084fc', // purple
  '#818cf8', // indigo
  '#38bdf8', // sky
  '#94a3b8', // slate
];

/** Normalize a user-entered environment color to `#rrggbb`, or null if invalid. */
export function normalizeDeployEnvColor(input: string | null | undefined): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  // Tolerate shorthand `#rgb` by expanding each nibble.
  if (/^#[0-9a-f]{3}$/.test(trimmed)) {
    return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`;
  }
  return null;
}

/** Per-project deploy configuration (stored alongside the project). */
export interface DeployConfig {
  environments: DeployEnvironment[];
  /**
   * Audits run between a deploy's tests and its deploy command — see
   * deployAudits.ts. Absent/empty = no audit phase.
   */
  audits?: DeployAudit[];
}

/** Terminal state of a deploy run. */
export type DeployOutcome = 'running' | 'success' | 'failure' | 'cancelled';

/** Result of a deploy's test phase. */
export type TestOutcome = 'passed' | 'failed' | 'skipped';

/**
 * Structured result of parsing a FAILED test run's output with an LLM. Produced
 * best-effort by TestResultParser; drives the Deploy tab's failure panel and the
 * "fix failures" ticket. `failingTests` may be empty when the output was too
 * noisy to attribute, in which case `parseConfidence` is 'low'.
 */
export interface TestReport {
  /** One-line human summary, e.g. "3 of 128 tests failed in the auth suite". */
  summary: string;
  failingTests: Array<{ name: string; file?: string; error: string }>;
  /** 'low' → the UI emphasizes the "improve test output" ticket. */
  parseConfidence: 'high' | 'low';
}

/** A running deploy's command waiting for someone to type — see {@link DeployRecord.waitingForInput}. */
export interface DeployInputWait {
  /** When the command went quiet to wait (its last output). */
  since: number;
  /** The question on screen — the terminal's last line (secrets redacted), or null when blank. */
  prompt: string | null;
  /** The kernel's name for the waiting process — `node`, `python3`, `bash`. */
  process: string;
}

/** One recorded deploy run, retained in the project's deploy history. */
export interface DeployRecord {
  id: string;
  projectId: string;
  environmentId: string;
  environmentName: string;
  branch: string;
  command: string;
  /** Acting user who triggered the deploy. */
  triggeredByUserId?: string | null;
  triggeredByUserName?: string | null;
  /**
   * Set when no person started it: the project deployed by itself after work
   * landed (see autoDeploy.ts). The trigger fields above are then null.
   */
  automatic?: AutomaticDeployInfo | null;
  /** Set when the run was queued behind another run to its environment: when it was queued (see queuedDeploy.ts). */
  queuedAt?: number | null;
  startedAt: number;
  finishedAt?: number | null;
  /**
   * Phase boundaries inside the run, so the two commands an operator actually
   * waits on can be timed separately instead of only as one cumulative span:
   *
   * ```
   * startedAt ──test phase──> testFinishedAt ──> deployStartedAt ──deploy phase──> finishedAt
   * ```
   *
   * The test phase, when there is one, always runs FIRST — so its start IS the
   * run's {@link startedAt} and needs no field of its own. `testFinishedAt` is
   * stamped whenever the test PTY exits (passed, failed, or cancelled), which
   * makes the test span honest even on a run the orphan reaper later finalizes:
   * that exit was observed, unlike the reaper's {@link finishedAt}.
   *
   * `deployStartedAt` is stamped when the deploy PTY is created — at trigger
   * time for a run with no test phase, and after a passing test phase
   * otherwise. It stays null when tests gated the deploy (the command never
   * ran, so it has no duration), and the deploy phase always ends the run, so
   * its span is `finishedAt - deployStartedAt`.
   *
   * Both are absent on records written before per-phase timing existed;
   * consumers fall back to the cumulative span alone.
   */
  testFinishedAt?: number | null;
  deployStartedAt?: number | null;
  outcome: DeployOutcome;
  /**
   * True when the run was finalized without a verdict from its own process:
   * the orphan reaper found it after a server restart or lost PTY, or the
   * server's own shutdown cut it off (its exit then says nothing about the
   * tests or the deploy, so `testOutcome` is never set to `failed`).
   * `finishedAt` is when the server noticed, not necessarily when the deploy
   * stopped, so its elapsed span is meaningless and the UI must not present it
   * as a duration.
   */
  interrupted?: boolean;
  /** Process exit code (null while running). */
  exitCode?: number | null;
  /**
   * The deployed commit of {@link branch} — anchors the merged-ticket scan diff.
   * Set to HEAD at deploy start, then re-resolved on success to HEAD *after* the
   * deploy command ran (a command that does its own `git pull` advances the
   * branch), so it reflects what actually shipped and chains the next deploy's
   * scan range without a gap. Null when the branch can't be resolved locally.
   */
  commitSha?: string | null;
  /**
   * Live terminal session id streaming this deploy's output. Present while the
   * deploy is running; the session is torn down on completion (history then
   * shows the captured {@link logTail}).
   */
  terminalId?: string | null;
  /** Synthetic agent/channel id the terminal session is broadcast under. */
  terminalAgentId?: string | null;
  /** Trailing slice of the deploy's output, captured at completion. */
  logTail?: string | null;
  /**
   * Which phase produced the current {@link terminalId} / final state. A run
   * goes `testing` → `auditing` → `deploying`, each phase optional except the
   * last; a run stopped or blocked keeps the phase it stopped in.
   */
  phase?: 'testing' | 'auditing' | 'deploying';
  /**
   * The audits this run was asked to run, in run order, with each one's
   * result — see deployAudits.ts. Absent/empty = the run had no audit phase.
   */
  audits?: DeployAuditRun[];
  /**
   * The running command has stopped to wait for someone to type in its
   * terminal — a "Apply migrations? (y/N)". Read from the process tree, not
   * guessed from the output: a process in the run's terminal is parked reading
   * it and nothing has been printed since. Null/absent while it is not
   * waiting; cleared when the run ends.
   */
  waitingForInput?: DeployInputWait | null;
  /** Outcome of the test phase (absent on pre-feature records). */
  testOutcome?: TestOutcome;
  /**
   * Trailing slice of the TEST phase's output (redacted). Deploy-command output
   * stays in {@link logTail}; this is the test command's output, kept separately
   * so the failure panel can show tests without the deploy log.
   */
  testLogTail?: string | null;
  /**
   * The test command this run executed (snapshot — the environment's setting
   * may change later). Null/absent when the run had no test phase or predates
   * this field.
   */
  testCommand?: string | null;
  /**
   * How many lines the test command printed over the whole test phase — not
   * just {@link testLogTail}, which is a bounded tail. Stamped when the test
   * PTY exits (or the run is halted). Drives the "this test output is too
   * long" verdict. Absent on records that predate it.
   */
  testOutputLines?: number | null;
  /**
   * Populated asynchronously by TestResultParser after a test failure, and
   * after a run stopped during its tests (where empty `failingTests` = nothing
   * had failed by then — see stoppedWithFailures).
   */
  testReport?: TestReport | null;
  /** True between finalize and parse resolution (UI shows "analyzing…"). */
  testReportPending?: boolean;
  /**
   * Why the deploy command failed, in a sentence or two, read from its output
   * by inference after it exits non-zero. Null when none could be made (the
   * raw {@link logTail} is still there). Absent on runs whose deploy command
   * did not fail, and on older records.
   */
  deployFailureSummary?: string | null;
  /** True between a deploy-command failure and its summary's resolution (UI shows "Summarizing…"). */
  deployFailureSummaryPending?: boolean;
  /** Canonical task ids auto-transitioned to the target status on success. */
  updatedTaskIds?: string[];
  /**
   * Snapshot of the tickets shipped in this deploy (those promoted to the target
   * status), captured at deploy time. Richer companion to {@link updatedTaskIds}:
   * carries the title (for the Deploy tab's per-deploy ticket list) and the local
   * `todoId` (to open the ticket) alongside the `canonicalTaskId` (mirrored to the
   * cloud). Absent on older records / non-success runs; consumers fall back to
   * {@link updatedTaskIds} for the count.
   */
  updatedTasks?: Array<{ canonicalTaskId: string; todoId: string; title: string }>;
  /**
   * Tickets filed from this run's failure panel, by the button that filed them
   * (local todo ids). Persisted on the run — not held in the panel — so every
   * later visit, from any device, opens the existing ticket instead of offering
   * to file a duplicate. Absent until a ticket is filed.
   */
  filedTickets?: Partial<Record<DeployTicketKind, string>>;
}

/**
 * Which failure-panel button filed a ticket for a run: the test-failure
 * panel's two (`fix` the tests, `improve` their output) or the deploy-failure
 * log's one (`deploy` — fix the failed deploy command).
 */
export type DeployTicketKind = 'fix' | 'improve' | 'deploy' | `audit:${string}`;

export const DEPLOY_TICKET_KINDS: readonly DeployTicketKind[] = ['fix', 'improve', 'deploy'];

/** The ticket kind of "Start job to fix findings" on one audit of a run. */
export function deployAuditTicketKind(auditId: string): DeployTicketKind {
  return `audit:${auditId}`;
}

/** A ticket kind a run may carry: one of {@link DEPLOY_TICKET_KINDS}, or an audit's. */
export function isDeployTicketKind(kind: string): kind is DeployTicketKind {
  return (DEPLOY_TICKET_KINDS as readonly string[]).includes(kind) || /^audit:[A-Za-z0-9_-]{1,64}$/.test(kind);
}

/**
 * Read-only preview of the tickets the next deploy to an environment will
 * promote — the merged/staged set, computed without mutating anything. Mirrors
 * exactly what {@link DeployRecord.updatedTasks} would end up being on success,
 * so the Deploy tab can show what's going out before the deploy is triggered.
 */
export interface DeployPendingPreview {
  environmentId: string;
  environmentName: string;
  branch: string;
  /** HEAD of {@link branch}, or null when it can't be resolved locally. */
  commitSha: string | null;
  tickets: Array<{ canonicalTaskId: string; todoId: string; title: string }>;
}

// --- Magic-wand auto-setup (Preview & Deploy) ---
//
// The "magic wand" buttons in Preview and Deploy settings ask the server to
// investigate the project's code and propose configuration. The server reads a
// curated set of signal files (package.json, README, Dockerfile, CI workflows,
// platform configs, …) and makes a single forced-tool model call that returns
// one of the suggestion shapes below. The client pre-fills the editor with the
// result; nothing is persisted until the user reviews and saves.

/** One suggested local preview start command produced by the setup analyzer. */
export interface PreviewSetupCommandSuggestion {
  /** Short label for the terminal tab, e.g. "Dev server". */
  name?: string;
  /** Shell command run in the project folder, e.g. "pnpm install && pnpm dev". */
  command: string;
}

/** Result of analyzing a project to figure out how it runs locally for preview. */
export interface PreviewSetupSuggestion {
  /** Commands to start the app locally, in run order. Empty when undetermined. */
  terminalCommands: PreviewSetupCommandSuggestion[];
  /** Local URL the running app is served at, or null when it isn't a web app. */
  browserUrl: string | null;
  /** One-line explanation of what was detected and why. */
  rationale: string;
}

/** One suggested deploy environment produced by the setup analyzer. */
export interface DeploySetupEnvironmentSuggestion {
  name: string;
  branch: string;
  command: string;
}

/** Result of analyzing a project to figure out how it is deployed. */
export interface DeploySetupSuggestion {
  /** Deploy environments detected. Empty when the deploy method is undetermined. */
  environments: DeploySetupEnvironmentSuggestion[];
  /** Analyzer's confidence in the detected deploy method. */
  confidence: 'high' | 'medium' | 'low';
  /** One or two sentences: how the project deploys and what signal was used. */
  rationale: string;
}

// --- Progression proposal (Analytics) ---
//
// The third wand, and the one that produces a MEASUREMENT rather than a
// setting. The Analytics tool asks the workspace server to read the project and
// propose the ordered milestones a user passes through — "the game loaded",
// "they pressed launch", "they picked up a weapon" — so a funnel can be drawn
// over them. Same contract as the two above: the server reads the repo, makes
// one forced-tool model call, and RETURNS a proposal. Nothing is saved until
// the user reviews it.
//
// The SDK call is NOT part of what the model returns. The model names the
// milestone and the event; the one place that knows the SDK writes the line of
// code (see `progressionSdkCall`), because a model that invents
// `runhq.logEvent(...)` produces a task nobody can follow.

/** One milestone the analyzer thinks a user passes through, in order. */
export interface ProgressionStepProposal {
  /** What a person would call it: "Player killed the first enemy". */
  label: string;
  /**
   * The event name the SDK should send for it — the stable key the funnel is
   * measured over. `snake_case`, and stable across renames of `label`.
   */
  eventName: string;
  /** Why this is a real milestone in THIS product, from what was read. */
  why: string;
  /**
   * Where in the codebase the call belongs — a file, a function, a handler.
   * Free text; it is a lead for the implementing agent, not a promise.
   */
  whereToInstrument: string;
  /**
   * True when this event name is ALREADY arriving from the product. Resolved
   * against the recorded event names handed to the analyzer, never by the
   * model: "we have never seen this" and "the model did not mention it" are
   * different facts and only one of them is measured.
   */
  alreadyInstrumented: boolean;
  /**
   * Values this milestone should carry, e.g. `['duration_s', 'result']`.
   *
   * A milestone answers "did they get here"; a value answers "how did it go".
   * The clearest case is a session length — the SDK records page loads and
   * cannot see anything between them, so a `match_ended` carrying `duration_s`
   * is the only way a product can report how long a session actually lasted.
   */
  metaFields?: string[];
}

/** Result of asking the workspace server to propose a progression funnel. */
export interface ProgressionProposal {
  /** A name for the funnel: "First session", "Onboarding". */
  name: string;
  /** One or two sentences on what this product is, from what was read. */
  productSummary: string;
  /** The milestones, in the order a user reaches them. Empty when undetermined. */
  steps: ProgressionStepProposal[];
  confidence: 'high' | 'medium' | 'low';
  /** One or two sentences: what signal in the code these steps came from. */
  rationale: string;
}

// --- Agent Entities ---

/** 'support' = a chat-only agent that answers the widget's chat; it starts
 *  with the General graph plus a written starter prompt. */
export type AgentTemplateId = 'general' | 'support' | 'claude-code' | 'codex' | 'claude-code-widget' | 'codex-widget';

export interface AgentEntity {
  id: string;
  serverId: string;
  name: string;
  description?: string | null;
  character?: AgentCharacter | null;
  systemPrompt?: string | null;
  model?: string | null;
  enabledTools: string[];
  startingFolder?: string | null;
  startingCommand?: string | null;
  /** Command template to run in terminal on job launch. Supports {{TASK_ID}}, {{ALL_TASK_DETAILS}}, etc. */
  jobStartCommand?: string | null;
  capabilities?: string | null;
  memory?: Record<string, unknown> | null;
  runtime: AgentRuntime;
  config?: Record<string, unknown> | null;
  autoStartTasks: boolean;
  undeletable: boolean;
  sortOrder: number;
  /** The starter-graph template this agent was created from. Drives template-
   *  gated behavior at job start (e.g. 'claude-code-widget' → isolated worktree
   *  + branch + autonomous PR flow). Null for agents created before this field. */
  starterTemplate?: AgentTemplateId | null;
  createdBy?: string | null;
  createdByName?: string | null;
  createdAt: number;
  updatedAt: number;
  // Derived (populated on read)
  activeJobs?: Job[];
  activeJobCount?: number;
  currentStatus?: AgentStatus;
}

export interface CreateAgentEntityInput {
  name: string;
  serverId: string;
  description?: string;
  character?: AgentCharacter;
  systemPrompt?: string;
  model?: string;
  enabledTools?: string[];
  startingFolder?: string;
  startingCommand?: string;
  jobStartCommand?: string;
  capabilities?: string;
  runtime?: AgentRuntime;
  config?: Record<string, unknown>;
  autoStartTasks?: boolean;
  /** Position in the server's agent list (ascending). Defaults to 0. */
  sortOrder?: number;
  /** Starter template to apply when the agent is first created: its graph, and
   *  its starter prompt when `systemPrompt` is not given. Defaults to 'general'. */
  template?: AgentTemplateId;
}

export interface UpdateAgentEntityInput {
  name?: string;
  description?: string | null;
  character?: AgentCharacter | null;
  systemPrompt?: string | null;
  model?: string | null;
  enabledTools?: string[];
  startingFolder?: string | null;
  startingCommand?: string | null;
  jobStartCommand?: string | null;
  capabilities?: string | null;
  memory?: Record<string, unknown> | null;
  runtime?: AgentRuntime;
  config?: Record<string, unknown> | null;
  autoStartTasks?: boolean;
  sortOrder?: number;
}

// --- Admin Migrations (manual SQL files in admin/migrations/) ---

/** A pending or applied admin migration. */
export interface AdminMigration {
  filename: string;
  /** SHA-256 of the SQL content on disk; identifies tampered/edited files. */
  contentSha256: string;
  /** null = pending (not yet applied) */
  appliedAt: number | null;
  /** User ID who applied it; null when applied via CLI or pending. */
  appliedBy: string | null;
  /** True when applied content sha matches current file content. False = file changed since apply. */
  contentMatches: boolean;
}

/** Response payload for GET /api/admin/migrations */
export interface ListAdminMigrationsResponse {
  migrations: AdminMigration[];
}

/** Response payload for GET /api/admin/migrations/:filename — full SQL preview. */
export interface AdminMigrationContentResponse {
  filename: string;
  contentSha256: string;
  sql: string;
  appliedAt: number | null;
}

/** Response payload for POST /api/admin/migrations/:filename/run */
export interface RunAdminMigrationResponse {
  filename: string;
  appliedAt: number;
  contentSha256: string;
}

// --- Todos (project todo list items) ---

export type TodoStatusBase =
  | 'pending' | 'planned' | 'in_progress' | 'done' | 'reviewed' | 'merged' | 'cancelled';
/** Env-qualified deploy status: `deployed:<DeployEnvironment.id>`. */
export type DeployedStatus = `deployed:${string}`;
/** Concrete status value. `'deployed'` (bare) is retained only for legacy rows. */
export type TodoStatus = TodoStatusBase | DeployedStatus | 'deployed';
export type TodoType = 'regular' | 'delayed' | 'scheduled';
export type TodoVisibility = 'public' | 'private';

/**
 * Is the Claude CLI telling the user to authenticate?
 *
 * It has more than one wording for this — "Not logged in · Please run /login"
 * when there was never a credential, "Login expired · Please run /login" when
 * one lapsed — and matching only the first left the second rendering as a red
 * banner instructing the user to run a command this session rejects, with no
 * sign-in panel offered. The instruction itself is the reliable signal, so any
 * "… Please run /login" counts, whatever precedes it.
 *
 * Shared by the chat view (which shows the sign-in panel) and the server
 * (which sends the refused message again after the sign-in), so the two can never
 * disagree about what a refusal is.
 */
export function isSignInRequiredResult(text: string | null): boolean {
  if (!text) return false;
  return /\brun\s+\/login\b/i.test(text) || /not logged in/i.test(text);
}

/**
 * Did the Claude CLI file this message to say the turn could not authenticate?
 *
 * The CLI reports a failed turn as a synthetic assistant message, and tags it
 * with an error kind. `authentication_failed` is its own classification of
 * every credential failure — including ones the `result` cannot show: when the
 * stored OAuth login expired and its refresh failed ("Failed to authenticate:
 * OAuth session expired and could not be refreshed", verified on 2.1.294) no
 * request was ever sent, so the result carries `api_error_status: null` and
 * no "/login" wording. The tag is the only signal for that case.
 */
export function isAuthFailureMessage(event: { [key: string]: unknown }): boolean {
  return event.type === 'assistant' && event.error === 'authentication_failed';
}

/**
 * Is this a message the conversation's own Claude transcript files by its
 * uuid — a main-thread `user`/`assistant`? A subagent's turns
 * (`parent_tool_use_id` set) stream with uuids of their own, but the CLI files
 * them in that subagent's transcript (verified on 2.1.312:
 * `<session>/subagents/agent-*.jsonl`), so the main one has never heard of
 * them: a read of it anchored on one finds nothing.
 *
 * Shared by the server (whose ring names the last such message it dropped)
 * and the chat view (which anchors a read further back on the oldest it
 * holds), so the two agree on what the transcript can be addressed by.
 */
export function isFiledMainMessage<T extends { [key: string]: unknown }>(event: T): event is T & { uuid: string } {
  return (event.type === 'user' || event.type === 'assistant')
    && typeof event.uuid === 'string' && event.uuid.length > 0
    && !(typeof event.parent_tool_use_id === 'string' && event.parent_tool_use_id.length > 0);
}

/**
 * Where a read of a Claude conversation's transcript, back from what a
 * session holds, ends: just before the main-thread message the reader holds
 * oldest (`anchor`, its uuid — the first read); just after the last one the
 * session's ring dropped, when it holds none (`through`, its uuid — the first
 * read); or at the byte offset the previous page started at (`before`).
 */
export type ClaudeArchiveCursor = { anchor: string } | { through: string } | { before: number };

/**
 * Is this the message the Claude CLI files when it refuses a turn for want of
 * a working sign-in — the live event, or the same message read back from the
 * transcript (the CLI files it there with its tag, verified on 2.1.299)?
 *
 * Tagged ({@link isAuthFailureMessage}), or — older CLIs filed "Not logged in
 * · Please run /login" untagged (2.1.285) — a synthetic message in the CLI's
 * own sign-in wording.
 */
export function isSignInRefusalMessage(event: { [key: string]: unknown }): boolean {
  if (event.type !== 'assistant') return false;
  if (isAuthFailureMessage(event)) return true;
  const message = event.message as { model?: unknown; content?: unknown } | undefined;
  if (message?.model !== '<synthetic>' || !Array.isArray(message.content)) return false;
  const text = message.content
    .map((block) => (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' ? String((block as { text?: unknown }).text ?? '') : ''))
    .join('\n');
  return isSignInRequiredResult(text);
}

/**
 * A Claude CLI `result` that refused the turn for want of a working sign-in:
 * a 401 on the turn (an expired or revoked login), the CLI's own "Not logged
 * in · Please run /login" (never signed in), or — `authFailed` — a turn whose
 * failure message the CLI tagged as an authentication failure (see
 * {@link isAuthFailureMessage}; the result alone cannot say so).
 */
export function isSignInRefusalResult(event: { [key: string]: unknown }, authFailed = false): boolean {
  if (event.is_error !== true) return false;
  return (
    authFailed ||
    event.api_error_status === 401 ||
    isSignInRequiredResult(typeof event.result === 'string' ? event.result : null)
  );
}

/**
 * Where a new task is filed: a task channel, or a project — which the server
 * resolves to that project's task list. The project form is for callers that
 * cannot know the channel yet (a project created a moment ago).
 */
export type TaskPlacement =
  | { channelId: string; projectId?: string }
  | { channelId?: undefined; projectId: string };

export const DEPLOYED_PREFIX = 'deployed:';

/**
 * Lifecycle ordering of the base phases. `cancelled` is terminal/orthogonal —
 * never auto-advance from it. Deploy statuses rank after `merged`; see
 * {@link todoStatusRank}.
 */
export const TODO_STATUS_BASE_ORDER: Record<TodoStatusBase, number> = {
  pending: 0,
  planned: 1,
  in_progress: 2,
  done: 3,
  reviewed: 4,
  merged: 5,
  cancelled: -1,
};

/**
 * Is this value a status the lifecycle actually recognises?
 *
 * Nothing on the write path enforces the {@link TodoStatus} union at runtime —
 * the cloud API stores `status` as free text and the workspace sends whatever
 * it holds — so a value that came from storage, a hand-edited row or an older
 * build is a string, not a status, until something checks. `todoStatusRank`
 * silently ranks an unknown string 0 (below `pending`), which is how a junk
 * value gets carried along instead of rejected.
 *
 * Callers reading a status back out of a persisted blob must run it through
 * here before acting on it; a value that fails is corruption, not a status.
 */
export function isTodoStatus(s: unknown): s is TodoStatus {
  if (typeof s !== 'string') return false;
  // `hasOwnProperty`, not `in`: `'toString' in TODO_STATUS_BASE_ORDER` is true
  // through the prototype chain, which would make every Object method a status.
  if (Object.prototype.hasOwnProperty.call(TODO_STATUS_BASE_ORDER, s)) return true;
  // The legacy bare `deployed`, or an env-qualified one that actually names an
  // environment — a bare `deployed:` prefix with nothing after it names none.
  return s === 'deployed' || (s.startsWith(DEPLOYED_PREFIX) && s.length > DEPLOYED_PREFIX.length);
}

/** True for any deploy status, including the legacy bare `'deployed'`. */
export function isDeployedStatus(s: string): boolean {
  return s === 'deployed' || s.startsWith(DEPLOYED_PREFIX);
}
/** Extract the environment id from `deployed:<id>`; null for legacy bare `deployed`. */
export function deployedEnvId(s: string): string | null {
  if (!s.startsWith(DEPLOYED_PREFIX)) return null;
  return s.slice(DEPLOYED_PREFIX.length) || null;
}
/** Build the env-qualified deploy status for an environment id. */
export function makeDeployedStatus(envId: string): DeployedStatus {
  return `${DEPLOYED_PREFIX}${envId}`;
}
/** Terminal = fully shipped (any deployed) or abandoned (cancelled). */
export function isTerminalStatus(s: string): boolean {
  return s === 'cancelled' || isDeployedStatus(s);
}
/** Open/active = anything not terminal (incl. done/reviewed/merged). */
export function isOpenStatus(s: string): boolean {
  return !isTerminalStatus(s);
}
/**
 * Whether the task's OWN work is still unfinished: `pending`, `planned`,
 * `in_progress`. From `done` onwards the work itself is done and what remains
 * is review, merge and deploy; `cancelled` is abandoned, which is a different
 * thing from unfinished, and `deployed:*` is the far end of the pipeline.
 *
 * The distinction this exists for is that the lifecycle only ever ADVANCES on
 * its own — a merge webhook moves a task to `merged`, nothing moves it back —
 * so a task found at one of these three stages beside a branch that has
 * already landed cannot be the lifecycle lagging behind the merge. It can only
 * be a task that was deliberately reopened, i.e. another round of work is in
 * flight and the landed branch is the PREVIOUS round's. `done` and `reviewed`
 * are exactly the stages a merge advances through, so they carry no such
 * evidence and are deliberately excluded.
 */
export function isUnfinishedStatus(s: string): boolean {
  return s === 'pending' || s === 'planned' || s === 'in_progress';
}
/**
 * Whether a moderator may still REJECT a ticket in this status (`→ cancelled`
 * with the down-voter reward + up-voter hold economics). A ticket that is
 * already terminal (`cancelled`) or shipped (`merged` / `deployed` /
 * `deployed:<env>`) is past the point of rejection; the deprecated
 * `pending_approval` is a hidden pre-board state and also non-rejectable.
 * Everything else in flight (pending / planned / in_progress / reviewed /
 * needs_review / done) is rejectable. Single source of truth shared by the
 * client detail-panel Reject action and the BE widget reject route.
 */
export function isRejectableStatus(s: string): boolean {
  if (s === 'pending_approval') return false;
  if (s === 'cancelled' || s === 'merged') return false;
  if (isDeployedStatus(s)) return false;
  return true;
}
/**
 * Lifecycle rank used to gate monotonic status writes and to sort. Deploy envs
 * rank after `merged` in `environments` (deployConfig) order; legacy bare
 * `deployed` and unknown env ids sort after all known envs. `cancelled` is -1.
 */
export function todoStatusRank(status: string, environments: { id: string }[] = []): number {
  if (status === 'cancelled') return -1;
  if (isDeployedStatus(status)) {
    const base = TODO_STATUS_BASE_ORDER.merged + 1; // first deployed rank
    const envId = deployedEnvId(status);
    if (envId == null) return base + environments.length; // legacy bare `deployed`
    const idx = environments.findIndex((e) => e.id === envId);
    return idx >= 0 ? base + idx : base + environments.length + 1; // unknown env last
  }
  return TODO_STATUS_BASE_ORDER[status as TodoStatusBase] ?? 0;
}
/**
 * Whether a deploy to `targetEnvId` sweeps a task in `status`: at or past
 * `merged` and not yet at or past the target env. The single rule behind the
 * deploy's promotion, its "Next deploy" preview and the Deploy tab's decision
 * to re-read that preview, so the three cannot drift.
 */
export function isStagedForDeploy(status: string, targetEnvId: string, environments: { id: string }[] = []): boolean {
  const rank = todoStatusRank(status, environments);
  return rank >= todoStatusRank('merged', environments) && rank < todoStatusRank(makeDeployedStatus(targetEnvId), environments);
}
/**
 * `code` on the 409 a task-status write gets when it would discard a shipping
 * fact without an explicit `confirmStatusRegression`. Shared so the client can
 * recognize the refusal and prompt, instead of string-matching the message.
 */
export const STATUS_REGRESSION_CODE = 'status_regression_unconfirmed';

/** Wire field a caller sets to confirm it means the destructive status change. */
export const CONFIRM_STATUS_REGRESSION_FIELD = 'confirmStatusRegression';

/**
 * Targets for which moving a task BACKWARDS is routine and unambiguous: the
 * work isn't finished after all, or it's being abandoned. These are ordinary
 * edits, not something to confirm.
 */
const TASK_REOPEN_STATUSES = new Set<string>(['pending', 'planned', 'in_progress', 'cancelled']);

/**
 * Would writing `requested` over `current` throw away a shipping fact?
 *
 * The lifecycle splits into two halves with different owners:
 *
 *  - `pending` → `planned` → `in_progress` → `done` assert *work progress*, and
 *    a person or an agent owns them.
 *  - `reviewed` → `merged` → `deployed:<env>` assert *shipping facts* the system
 *    OBSERVED — a review landed, GitHub reported the PR merged, deploy run N
 *    succeeded. Nothing re-derives them: the deploy pipeline's promotion sweep
 *    only picks up tasks already at or past `merged`, and its merged-branch
 *    safety net only looks at commits inside the *current* deploy's range. So
 *    once a shipped task is knocked below `merged`, no later deploy can put it
 *    back — the fact is destroyed, not just hidden.
 *
 * True means exactly that one-way door: the write is legitimate (a user may
 * decide a shipped task is only "Done" after all) but it is destructive and
 * irreversible, so callers must confirm it rather than perform it silently.
 * Reopening a shipped task for more work, cancelling it, and every forward move
 * are all ordinary edits — false.
 *
 * Pass `environments` (the project's deployConfig) so two deploy statuses rank
 * against each other correctly — without it, `deployed:staging` and
 * `deployed:production` are indistinguishable and a staging status could
 * quietly overwrite production.
 */
export function isStatusRegression(
  current: string | null | undefined,
  requested: string,
  environments: { id: string }[] = [],
): boolean {
  if (!current || requested === current) return false;
  if (TASK_REOPEN_STATUSES.has(requested)) return false;
  return todoStatusRank(requested, environments) < todoStatusRank(current, environments);
}

/** Human label for any status, resolving the env name for deploy statuses. */
export function todoStatusLabel(status: string, environments: { id: string; name: string }[] = []): string {
  if (isDeployedStatus(status)) {
    const envId = deployedEnvId(status);
    const env = envId ? environments.find((e) => e.id === envId) : null;
    return env ? `Deployed → ${env.name}` : 'Deployed';
  }
  const labels: Record<TodoStatusBase, string> = {
    pending: 'Pending', planned: 'Planned', in_progress: 'In Progress',
    done: 'Done', reviewed: 'Reviewed', merged: 'Merged', cancelled: 'Cancelled',
  };
  return labels[status as TodoStatusBase] ?? status;
}

/**
 * The set of todo statuses that are valid as auto-archive targets. `needs_review`
 * was removed from the lifecycle (folded into `done`); deploy statuses are too
 * aggressive to apply automatically. The remaining two cover "auto-finalize"
 * (`done`) and "auto-abandon" (`cancelled`).
 */
export const AUTO_CLOSE_MIN_THRESHOLD_MS = 60 * 60 * 1000;

/**
 * Auto-close policy for the job sessions of shipped work: once a task has been
 * in a `deployed` status for `deployedThresholdMs`, its job's live session is
 * torn down (agent/terminal/container, preview port, browser, activity monitor)
 * and the job row is archived. Non-destructive — the worktree and the archived
 * job row are preserved and remain reachable from the parent todo. Project-scoped;
 * newly created projects are seeded with {@link DEFAULT_AUTO_CLOSE_DEPLOYED_JOBS_CONFIG}
 * (enabled), while projects that predate that seeding have no stored config at
 * all and stay off until the user opts in.
 */
export interface AutoCloseDeployedJobsConfig {
  enabled: boolean;
  /**
   * How long a task must have been deployed before its job session is closed.
   * Min enforced server-side: `AUTO_CLOSE_MIN_THRESHOLD_MS` (1 hour).
   */
  deployedThresholdMs: number;
  /**
   * Which deploy environments this rule applies to, by {@link DeployEnvironment.id}.
   * A job is only auto-closed when its task's current status is `deployed:<id>`
   * for one of these ids. Absent or empty = apply to ALL deployed environments
   * (including the legacy bare `deployed` status) — the original behavior, kept
   * as the backward-compatible default.
   */
  environmentIds?: string[];
}

/**
 * How long a task stays deployed before its job session is closed, when nobody
 * has chosen a value. Shared by the server (seeds new projects) and the settings
 * UI (the value the form shows for a project with no stored config), so the two
 * can never drift apart.
 */
export const DEFAULT_AUTO_CLOSE_DEPLOYED_THRESHOLD_MS = 24 * 60 * 60 * 1000;

/**
 * The auto-close policy a newly created project starts with: on, applied to every
 * deploy environment, after a day of being deployed. Persisted at project
 * creation rather than inferred from an absent config, so existing projects that
 * never opted in are left alone.
 */
export const DEFAULT_AUTO_CLOSE_DEPLOYED_JOBS_CONFIG: AutoCloseDeployedJobsConfig = {
  enabled: true,
  deployedThresholdMs: DEFAULT_AUTO_CLOSE_DEPLOYED_THRESHOLD_MS,
};

/** Per-channel configuration for todo-type channels. */
export interface TodoChannelConfig {
  /** Default visibility applied to newly created todos in this channel when the create request omits `visibility`. Falls back to 'public' when unset. */
  defaultVisibility?: TodoVisibility;
}

export interface TodoAttachment {
  filename: string;
  mimeType: string;
  originalName?: string;
  storageProvider?: 'workspace-local' | 'r2' | 's3';
  storageKey?: string;
  canonicalAttachmentId?: string | null;
  url?: string | null;
}

export interface GitVoteData {
  yes: string;
  no: string;
  totalVoters: number;
  quorumReached: boolean;
  votingEndsAt: string;
}

/**
 * Where a todo came from, as the workspace sees it. `native`: written by a
 * member or an agent here. `widget`: filed by a visitor through the public
 * widget. `evolve`: written by the platform from a model-written payload of
 * the retired Evolve loop. Nothing writes it any more, but stored rows still
 * carry it and must stay untrusted, so it is also how a source this build
 * does not know is read. `errors`: a fix task for a group of
 * errors the SDK reported — its text quotes error messages and stacks, which
 * arrive through a public intake anyone who can read a page's source can
 * write to. Only `native` is trusted.
 */
export type TodoSourceType = 'native' | 'widget' | 'evolve' | 'errors';

/** The canonical source as the workspace names it. Anything unknown is read as not-native: untrusted until proven otherwise. */
export function todoSourceTypeOf(source: string): TodoSourceType {
  switch (source) {
    case 'workspace': return 'native';
    case 'widget': return 'widget';
    case 'errors': return 'errors';
    default: return 'evolve';
  }
}

/**
 * What a widget ticket is about, as the cloud classifies it when the ticket is
 * filed (`workspace_tasks.category`). Tickets a member writes carry none.
 * Mirrors `TicketCategory` in the cloud's protocol: the two lists move together.
 */
export type TicketCategory = 'bugfix' | 'feature' | 'improvement' | 'other';

/** All ticket categories, in display order. */
export const TICKET_CATEGORIES: readonly TicketCategory[] = ['bugfix', 'feature', 'improvement', 'other'];

/** Narrow an arbitrary value to a known {@link TicketCategory}, or null. */
export function parseTicketCategory(value: unknown): TicketCategory | null {
  return typeof value === 'string' && (TICKET_CATEGORIES as readonly string[]).includes(value)
    ? (value as TicketCategory)
    : null;
}

/**
 * Whether a job driven by this todo is confined as untrusted. The one place
 * that decides it: every job creator calls this, never a literal comparison.
 * A todo with no recorded source predates sources and was a member's.
 */
export function isUntrustedTodoSource(source: TodoSourceType | null | undefined): boolean {
  return source !== null && source !== undefined && source !== 'native';
}

/**
 * Auto-merge's rules ("Merge when ready", `ProjectGithubLink.autoMergeEnabled`)
 * that do not need GitHub to answer. The workspace's AutoMergeService decides by
 * them and publishes what it decided ({@link AutoMergeStatus}); the job header
 * shows that rather than deciding again, so the two cannot disagree.
 */

/** The task statuses at which the coder has declared its round over. */
export function isAutoMergeReadyTaskStatus(status: TodoStatus): boolean {
  return status === 'done' || status === 'reviewed';
}

/**
 * A task that has already shipped (`merged`, `deployed:<env>`). Its job may
 * still carry a follow-up pull request — the coder was asked for more after
 * the first one merged — and the task keeps its shipped status meanwhile
 * (`ready-for-review` never moves a ticket backwards). Auto-merge reads it
 * as past done: whether that PR's round is finished is the job's to say.
 */
export function isShippedTaskStatus(status: TodoStatus): boolean {
  return status === 'merged' || isDeployedStatus(status);
}

/**
 * Whether auto-merge may treat a job as at rest — its coder is not working on
 * the branch. `completed` does not last: opening a finished job, the 24h
 * stale-completed sweep and a restart all settle it to `idle`, and its round is
 * just as over (the task's `done` is what says so — see
 * {@link isAutoMergeReadyTaskStatus}). `needs_help` is a coder waiting on a
 * person mid-round, and the rest are a round in progress.
 */
export function isAutoMergeRestingJobStatus(status: JobStatus): boolean {
  return status === 'completed' || status === 'idle';
}

/** Who the project lets auto-merge, per kind of person — see `ProjectGithubLink.autoMergeUserIds` / `autoMergeAppUserIds`. */
export interface AutoMergeTrust {
  /** Team members' workspace user ids. */
  memberIds: readonly string[];
  /** App users' widget user ids. */
  appUserIds: readonly string[];
}

/** The project's auto-merge lists, read off its GitHub link (absent lists are empty). */
export function autoMergeTrustOf(link: Pick<ProjectGithubLink, 'autoMergeUserIds' | 'autoMergeAppUserIds'> | null | undefined): AutoMergeTrust {
  return { memberIds: link?.autoMergeUserIds ?? [], appUserIds: link?.autoMergeAppUserIds ?? [] };
}

/**
 * Is this work by people the project lets auto-merge? Everyone who ran its job —
 * the one who started it and the one who owns it now (a reassigned job is steered
 * by its new owner) — must be a listed team member; a job started by the system
 * or the widget has no member to vet. And its task's author must be listed:
 * a member's own task by `memberIds`, a widget ticket by its reporter in
 * `appUserIds`. A widget ticket's job is confined (`untrusted`) by its source;
 * listing the reporter is the admin vouching for that work, so it may still
 * merge. Error-report and Evolve tasks never qualify.
 */
export function isAutoMergeTrustedWork(
  trust: AutoMergeTrust,
  todo: Pick<Todo, 'sourceType' | 'createdBy' | 'createdByType'>,
  job: Pick<Job, 'untrusted' | 'startedByUserId' | 'ownerUserId'>,
): boolean {
  return autoMergeTrustGap(trust, todo, job) === null;
}

/**
 * Why work is NOT trusted to merge itself ({@link isAutoMergeTrustedWork}), or
 * null when it is. Said precisely so the job header can name the fix: the
 * people to add to which list, or that this kind of task never merges itself.
 */
export type AutoMergeTrustGap =
  /** The job runs confined as untrusted. */
  | { kind: 'job_untrusted' }
  /** The task came through an intake that never merges itself (error report, Evolve, or a widget ticket no app user filed). */
  | { kind: 'source'; source: TodoSourceType }
  /** The task wasn't written by a member (an agent, the system, an outside person). */
  | { kind: 'author_not_member' }
  /** These team members wrote or ran the work and aren't on the members list. */
  | { kind: 'people'; userIds: string[] }
  /** The app user who filed this widget ticket isn't on the app users list. */
  | { kind: 'app_user'; userId: string };

export function autoMergeTrustGap(
  trust: AutoMergeTrust,
  todo: Pick<Todo, 'sourceType' | 'createdBy' | 'createdByType'>,
  job: Pick<Job, 'untrusted' | 'startedByUserId' | 'ownerUserId'>,
): AutoMergeTrustGap | null {
  if (!todo.createdBy) return { kind: 'author_not_member' };
  const members = new Set(trust.memberIds);
  const runners = [...new Set([job.startedByUserId, job.ownerUserId])]
    .filter((id): id is string => !!id && !members.has(id));
  if (todo.sourceType === 'widget') {
    if (runners.length > 0) return { kind: 'people', userIds: runners };
    if (todo.createdByType !== 'external') return { kind: 'source', source: 'widget' };
    return trust.appUserIds.includes(todo.createdBy) ? null : { kind: 'app_user', userId: todo.createdBy };
  }
  if (job.untrusted) return { kind: 'job_untrusted' };
  if (todo.sourceType && isUntrustedTodoSource(todo.sourceType)) return { kind: 'source', source: todo.sourceType };
  if (todo.createdByType !== 'member') return { kind: 'author_not_member' };
  const missing = [...new Set([todo.createdBy, ...runners])].filter((id) => !members.has(id));
  return missing.length > 0 ? { kind: 'people', userIds: missing } : null;
}

/**
 * What the workspace's AutoMergeService last concluded about a branch, in the
 * order it checks. The server is the authority: the job header shows this
 * rather than re-deriving it, so the two cannot disagree.
 */
export type AutoMergeDecision =
  | 'off'            // the project hasn't opted in (or isn't linked)
  | 'no_job'         // no job of this project on the branch
  | 'private_job'    // the branch is a private (browser) job's: its member's alone to merge
  | 'job_busy'       // the job is not at rest
  | 'task_not_done'  // the task isn't done / reviewed (or couldn't be read)
  | 'not_trusted'    // someone who wrote or ran the work isn't on the auto-merge list
  | 'no_pr'          // no open PR for the branch (or GitHub couldn't be asked)
  | 'draft'          // the PR is still a draft
  | 'foreign_head'   // the PR's head lives in another repository (a fork)
  | 'audit_pending'  // audits are on and haven't passed at this head
  | 'conflicts'      // the branch conflicts with the PR's base
  | 'in_flight'      // a merge of this PR is running (RunHQ's or someone's)
  | 'refused'        // GitHub declined; a retry is scheduled or the loop stopped
  | 'merged';

/** GitHub declined auto-merge's request: why, and what happens next. */
export interface AutoMergeRefusal {
  /** GitHub's reason, in words a person can act on. */
  reason: string;
  /** Refusals at this head so far (1-based). */
  attempt: number;
  /** Refusals at one head before auto-merge stops trying and hands it back. */
  maxAttempts: number;
  /** epoch ms of the next try; null once auto-merge has stopped trying. */
  retryAt: number | null;
}

/**
 * Auto-merge's current word on one branch — pushed as `auto-merge:status`
 * whenever it changes, and served by GET /projects/:id/github/auto-merge.
 */
export interface AutoMergeStatus {
  projectId: string;
  branch: string;
  /**
   * The job on the branch; null when there is none. Named so the WebSocket
   * privacy filter (JobPrivacy.filterMessage) withholds a private browser job's
   * status from teammates — a branch name alone is not something it can see.
   */
  jobId: string | null;
  decision: AutoMergeDecision;
  /** The PR it judged; null when it stopped before asking GitHub. */
  prNumber: number | null;
  /** The PR head it judged; null when it stopped before asking GitHub. */
  headSha: string | null;
  /** epoch ms since auto-merge has held this conclusion about this head. */
  since: number;
  /** Set when `decision` is 'not_trusted'. */
  trustGap: AutoMergeTrustGap | null;
  /** Set when `decision` is 'refused'. */
  refusal: AutoMergeRefusal | null;
}

/**
 * Did the audit pass at the PR's current head? Anything else (running, failed,
 * or passed at an older head) holds auto-merge. An unknown head (an older
 * cloud API) accepts any passing audit.
 */
export function isAuditPassedAtHead(
  audit: Pick<PrAudit, 'status' | 'verdict' | 'headSha'> | null | undefined,
  headSha: string | null | undefined,
): boolean {
  return audit?.status === 'completed' && audit.verdict === 'pass' && (!headSha || audit.headSha === headSha);
}

export interface Todo {
  id: string;
  serverId: string;
  canonicalTaskId?: string | null;
  canonicalTaskSyncedAt?: number | null;
  visibility?: TodoVisibility;
  isPublished: boolean;
  /** The todo-type channel this todo belongs to */
  channelId: string;
  /** @deprecated — use channelId instead; retained for backward compatibility during migration */
  projectId?: string;
  /** The CANONICAL title — what the reporter wrote. The coding agent works from this. */
  title: string;
  /**
   * The full body. ABSENT (`undefined`) on a list-shaped row — what `/api/init`
   * and paged lists carry — and fetched on open; `null` when the todo has none.
   * A row with `description === undefined` is a summary: see `descriptionPreview`.
   */
  description?: string | null;
  /**
   * The first ~200 characters of the body, single-line, for list rows. Always
   * present on a list-shaped row; may also accompany a full row.
   */
  descriptionPreview?: string | null;
  /**
   * The PUBLIC copy of the title (personal data replaced by placeholders), or null when the
   * canonical title needed no redaction. Any surface that shows this ticket to OTHER end
   * users — the widget chat agent's ticket search — must use this, never `title`.
   */
  publicTitle?: string | null;
  /** Whether the ticket's privacy scan has cleared it. `pending`/`failed` ⇒ nothing is known safe. */
  sensitivityStatus?: 'pending' | 'clean' | 'redacted' | 'failed';
  status: TodoStatus;
  upvotes: number;
  sortOrder: number;
  upvotedByMe?: boolean;
  assignedAgentId?: string | null;
  jobId?: string | null;
  createdBy?: string | null;
  createdByName?: string | null;
  createdByType?: CanonicalTaskActorType;
  createdAt: number;
  updatedAt: number;
  completedAt?: number | null;
  isArchived?: boolean;
  isDeleted?: boolean;
  isPinned?: boolean;
  commentsDisabled?: boolean;
  /** When true, the assigned coding job runs in an isolated git worktree+branch. */
  useWorktree?: boolean;
  /**
   * The isolated branch this ticket's work lives on (`ticket-<8hex>`), once a
   * worktree job has provisioned one; null until then and for tickets whose
   * work went straight into the base branch. The branch belongs to the TICKET
   * and outlives its jobs — it is what a `done` ticket has left to review and
   * merge, so "awaiting review" is defined on it (see `isTodoAwaitingHuman`).
   * Absent only on rows from a server older than the field.
   */
  gitBranch?: string | null;
  attachments?: TodoAttachment[] | null;
  type: TodoType;
  schedule?: string | null;
  scheduledAt?: number | null;
  timezone?: string | null;
  sourceType?: TodoSourceType;
  /** What the ticket is about, as the cloud classified it when filed (see {@link TicketCategory}); null when unclassified. */
  category?: TicketCategory | null;
  /**
   * The tool that filed this task on a person's behalf — Settings › SDK's
   * "Ask the coding agent", say — rather than the person writing it. A job
   * started for the task inherits it as {@link Job.origin}. Null for a task a
   * person wrote. See {@link workOriginOf}.
   */
  origin?: ToolId | null;
  sourceId?: string | null;
  sourceUrl?: string | null;
  sourceVoteData?: GitVoteData | null;
  moderationStatus?: 'pending' | 'approved' | 'rejected' | null;
  metadata?: Record<string, unknown> | null;
  // Populated on read
  assignedAgent?: AgentEntity;
  job?: Job;
}

/**
 * One entry per todo the viewer can see, for counts and "what exists" — the
 * whole workspace's history in a few dozen bytes per todo, where a full row is
 * ~1.8 KB. `/api/init` ships this alongside the list-shaped rows of the
 * active todos and the most recently settled ones; older settled rows are
 * paged in on demand.
 */
export interface TodoIndexEntry {
  id: string;
  channelId: string;
  status: TodoStatus;
  isArchived: boolean;
  updatedAt: number;
  /** See {@link Todo.gitBranch}; carried so "awaiting review" counts over the whole history. */
  gitBranch: string | null;
  /** See {@link Todo.sourceType}; carried so the CRM Tickets' widget-only counts cover the whole history. */
  sourceType: TodoSourceType;
}

/** Statuses of work still in flight; everything else is settled (done or beyond, cancelled). */
export const TODO_ACTIVE_STATUSES: ReadonlySet<string> = new Set(['pending', 'planned', 'in_progress']);
export function isActiveTodoStatus(s: string): boolean {
  return TODO_ACTIVE_STATUSES.has(s);
}

/** The list-shaped copy of a todo: everything a list row renders, no body, no attachments, no metadata. */
export function toTodoSummary<T extends Pick<Todo, 'description'>>(todo: T): Omit<T, 'description' | 'attachments' | 'metadata'> & { descriptionPreview: string | null } {
  const { description, attachments: _attachments, metadata: _metadata, ...rest } = todo as T & { attachments?: unknown; metadata?: unknown };
  return { ...rest, descriptionPreview: descriptionPreview(description ?? null) };
}

export const TODO_DESCRIPTION_PREVIEW_CHARS = 200;
/** The first ~200 characters of a body as one line, or null for an empty body. */
export function descriptionPreview(description: string | null | undefined): string | null {
  if (!description) return null;
  const oneLine = description.replace(/\s+/g, ' ').trim();
  if (!oneLine) return null;
  return oneLine.length > TODO_DESCRIPTION_PREVIEW_CHARS ? `${oneLine.slice(0, TODO_DESCRIPTION_PREVIEW_CHARS - 1)}…` : oneLine;
}

export function toTodoIndexEntry(todo: Pick<Todo, 'id' | 'channelId' | 'status' | 'isArchived' | 'updatedAt' | 'gitBranch' | 'sourceType'>): TodoIndexEntry {
  return {
    id: todo.id,
    channelId: todo.channelId,
    status: todo.status,
    isArchived: !!todo.isArchived,
    updatedAt: todo.updatedAt,
    gitBranch: todo.gitBranch ?? null,
    sourceType: todo.sourceType ?? 'native',
  };
}

export interface CreateTodoInput {
  /** The todo-type channel to create this todo in */
  channelId: string;
  /** @deprecated — use channelId instead */
  projectId?: string;
  visibility?: TodoVisibility;
  isPublished?: boolean;
  title?: string;
  description?: string;
  attachments?: TodoAttachment[];
  type?: TodoType;
  schedule?: string;
  scheduledAt?: number;
  timezone?: string;
  sourceType?: 'native' | 'widget';
  sourceId?: string;
  sourceUrl?: string;
  sourceVoteData?: GitVoteData;
}

export interface UpdateTodoInput {
  visibility?: TodoVisibility;
  isPublished?: boolean;
  title?: string;
  description?: string | null;
  status?: TodoStatus;
  sortOrder?: number;
  attachments?: TodoAttachment[] | null;
  channelId?: string; // Move todo to a different channel
  isArchived?: boolean;
  isDeleted?: boolean;
  isPinned?: boolean;
  commentsDisabled?: boolean;
  type?: TodoType;
  schedule?: string | null;
  scheduledAt?: number | null;
  timezone?: string | null;
  sourceVoteData?: GitVoteData | null;
  moderationStatus?: 'pending' | 'approved' | 'rejected';
}

export interface TodoComment {
  id: string;
  todoId: string;
  content: string;
  createdBy?: string | null;
  createdByName?: string | null;
  createdAt: number;
  attachments?: TodoAttachment[] | null;
}

// --- Activity Log ---

export type ActivityType =
  | 'comment'
  | 'task_created'
  | 'status_change'
  | 'agent_assigned'
  | 'agent_unassigned'
  | 'task_archived'
  | 'task_unarchived'
  | 'task_deleted'
  | 'branch_pushed'
  | 'pr_linked'
  // Agent-authored, customer-facing ticket status update. The ONLY activity
  // type whose free-form `content` is intended for external widget viewers; it
  // is produced exclusively through the screening gate (charset validation →
  // exact-value scrubbing → deny-by-default LLM screen) before it is persisted.
  | 'agent_update'
  // A GitHub follow-up was dispatched onto the ticket's coder: fixing PR-audit
  // findings or resolving merge conflicts. `metadata.kind`
  // ('audit_fix' | 'resolve_conflicts') says which, and `metadata.trigger`
  // ('manual' | 'auto') says whether a human pressed the button or the project's
  // auto-behavior fired it. Internal (staff) only — stripped from the widget feed.
  | 'coder_followup';

export interface ActivityLogEntry {
  id: string;
  todoId: string;
  type: ActivityType;
  content?: string | null;
  metadata?: Record<string, any> | null;
  attachments?: TodoAttachment[] | null;
  createdBy?: string | null;
  createdByName?: string | null;
  createdAt: number;
  // Populated via join for server-wide queries
  todoTitle?: string;
  todoChannelId?: string;
  /** The project the task belongs to — what the server-wide Reports names and opens it in. */
  todoProjectId?: string;
}

// --- Canonical workspace/public tasks (BE-backed) ---

export type CanonicalTaskStatus = TodoStatus;
export type CanonicalTaskType = TodoType;
export type CanonicalTaskVisibility = 'public' | 'private';
/** `evolve`: written by the platform from a payload of the retired Evolve loop. Nothing writes it any more; stored rows keep it. Never public, never trusted. */
export type CanonicalTaskSourceType = 'workspace' | 'widget' | 'evolve' | 'errors';
export type CanonicalTaskActorType = 'member' | 'external' | 'system' | 'agent';

export interface CanonicalTaskAttachment {
  id: string;
  taskId: string;
  ownerType: 'task' | 'comment' | 'activity';
  ownerId: string;
  storageProvider: 'workspace-local' | 'r2' | 's3';
  storageKey: string;
  mimeType: string;
  originalName?: string | null;
  url?: string | null;
  /**
   * True when this screenshot shows the reporter's personal data. Hidden from the PUBLIC
   * widget board; still shown to the reporter, to moderators, and to the coding agent that
   * has to reproduce the bug.
   */
  sensitive?: boolean;
  createdAt: string;
}

export interface CanonicalTask {
  id: string;
  serverId: string;
  workspaceProjectId?: string | null;
  workspaceChannelId?: string | null;
  /** The CANONICAL text — what the reporter wrote. The coding agent works from this. */
  title: string;
  description?: string | null;
  /** The PUBLIC copy of the title, or null when the canonical title needed no redaction. */
  publicTitle?: string | null;
  /** Whether the ticket's privacy scan has cleared it. `pending`/`failed` ⇒ nothing is known safe. */
  sensitivityStatus?: 'pending' | 'clean' | 'redacted' | 'failed';
  status: CanonicalTaskStatus;
  visibility: CanonicalTaskVisibility;
  isPublished: boolean;
  sourceType: CanonicalTaskSourceType;
  createdByType: CanonicalTaskActorType;
  createdById?: string | null;
  createdByName?: string | null;
  commentsDisabled: boolean;
  /** When true, this task's coding job runs in an isolated git worktree+branch. */
  useWorktree?: boolean;
  type: CanonicalTaskType;
  schedule?: string | null;
  scheduledAt?: number | null;
  timezone?: string | null;
  completedAt?: string | null;
  archivedAt?: string | null;
  deletedAt?: string | null;
  upvoteCount: number;
  downvoteCount?: number;
  moderationStatus?: 'pending' | 'approved' | 'rejected';
  votingEndsAt?: string | null;
  upvotedByMe?: boolean;
  attachments?: CanonicalTaskAttachment[] | null;
  metadata?: Record<string, unknown> | null;
  /** See {@link Todo.category}. Absent from a cloud older than the field. */
  category?: string | null;
  /**
   * The tool that filed the task, as the workspace named it (see
   * {@link Todo.origin}). Opaque to the cloud, which only keeps it; the
   * workspace reads it back through {@link workOriginOf}. Null for a task a
   * person filed, and absent from a cloud older than the field.
   */
  origin?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CanonicalTaskComment {
  id: string;
  taskId: string;
  content: string;
  createdByType: CanonicalTaskActorType;
  createdById?: string | null;
  createdByName?: string | null;
  attachments?: CanonicalTaskAttachment[] | null;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

export interface CanonicalTaskActivityEntry {
  id: string;
  taskId: string;
  type: ActivityType;
  content?: string | null;
  metadata?: Record<string, any> | null;
  createdByType: CanonicalTaskActorType;
  createdById?: string | null;
  createdByName?: string | null;
  attachments?: CanonicalTaskAttachment[] | null;
  createdAt: string;
}

/**
 * One task with its comments and activity, as the cloud's batched feed read
 * (`POST /api/server/workspace-tasks/feeds`) answers it: the set-based form of
 * reading the task, its comments and its activity one task at a time.
 * Comments exclude deleted ones; both lists are in created order.
 */
export interface CanonicalTaskFeed {
  task: CanonicalTask;
  comments: CanonicalTaskComment[];
  activity: CanonicalTaskActivityEntry[];
}

export interface CanonicalTaskAttachmentInput {
  storageProvider: 'workspace-local' | 'r2' | 's3';
  storageKey: string;
  mimeType: string;
  originalName?: string | null;
}

export interface MemberStats {
  userId: string;
  userName: string;
  isAgent: boolean;
  tasksCreated: number;
  tasksCompleted: number;
  agentsAssigned: number;
  comments: number;
}

export interface MemberActivityEntry {
  userId: string;
  userName: string;
  isAgent: boolean;
  total: number;
  created: number;
  completed: number;
  assigned: number;
  comments: number;
}

export interface MemberActivityBucket {
  period: string;
  members: MemberActivityEntry[];
}

export interface MemberActivityResponse {
  buckets: MemberActivityBucket[];
}

/**
 * One author's commits in a period. Members are keyed by their cloud user id —
 * the same `userId` as {@link MemberActivityEntry}, so a person is one series
 * across task activity and commits. An author outside the member directory is
 * keyed `git:<lower-cased email>` and named by their git author name.
 */
export interface MemberCommitEntry {
  userId: string;
  userName: string;
  commits: number;
}

export interface MemberCommitBucket {
  /** UTC period start as YYYY-MM-DD (week = its Monday, month = its 1st) — the same keys as {@link MemberActivityBucket}. */
  period: string;
  members: MemberCommitEntry[];
}

export interface MemberCommitActivityResponse {
  /** Non-merge commits on each project's base branch, by author date, ascending by period. */
  buckets: MemberCommitBucket[];
  /** Projects whose history could not be read — their commits are missing from `buckets`. */
  unreadableProjects: string[];
}

// --- Jobs ---

/** A widget user who started a job (see {@link Job.startedByWidgetUser}). */
export interface JobWidgetStarter {
  /** Their widget identity (the host app's user id, or `runhq:<userId>` for a teammate signed in to the widget). */
  id: string;
  /** Their display name, as the widget knows them. */
  name: string;
}

export interface Job {
  id: string;
  serverId: string;
  projectId: string;
  /**
   * Null when the job has no persistent agent_entities row (QuickTask
   * "+ New Agent" path). The job's display name/character come from the
   * backing channel; its workflow comes from the forked job workflow.
   */
  agentId: string | null;
  todoId?: string | null;
  name?: string | null;
  status: JobStatus;
  /** True when this job is driven by an untrusted (not member-written: widget, errors, or a legacy Evolve source) ticket; see isUntrustedTodoSource. */
  untrusted: boolean;
  /**
   * Immutable creation-time choice for the job's coder surface. Legacy,
   * system-created, and otherwise unsnapshotted jobs are `terminal`.
   */
  coderLaunchMode: CoderLaunchMode;
  /**
   * The model its starter chose for the job's coder (`opus`, `gpt-6-astra`, …);
   * null for the coder's own default. Its first conversation starts on it; from
   * then on the conversation keeps its own (a model switched in the chat holds).
   */
  coderModel?: string | null;
  statusSummary?: string | null;
  objective?: string | null;
  result?: string | null;
  error?: string | null;
  currentNode?: string | null;
  currentNodeType?: string | null;
  activeModality?: Modality | null;
  executionType?: ExecutionType | null;
  gitBranch?: string | null;
  gitWorktreePath?: string | null;
  previewUrl?: string | null;
  previewPort?: number | null;
  lastSeen?: number | null;
  openclawPort?: number | null;
  openclawPid?: number | null;
  nextCheckAt?: number | null;
  /** Epoch ms when the job was placed in the CPU admission queue (status 'queued'); null otherwise. */
  queuedAt?: number | null;
  summary?: string | null;
  configSnapshot?: JobAgentConfig | null;
  channelId?: string | null;
  /**
   * The job's owner — the user it's grouped under in the sidebar. Initialised at
   * creation to whoever triggered the job (null for system: cron/scheduled todos,
   * agent-/workflow-spawned jobs, and pre-existing rows) and mutable thereafter
   * (e.g. drag-to-reassign between sidebar groups).
   */
  ownerUserId?: string | null;
  /**
   * Who started the job — the user who triggered it. Set once at creation and
   * never changed (reassigning {@link ownerUserId} leaves it alone). Null for
   * system-started jobs and for jobs created before this was recorded.
   */
  startedByUserId?: string | null;
  /**
   * Who started the job when it was not a workspace member: the widget user
   * whose ticket the job was started for. The Jobs list groups the job under
   * their name and its header says they started it. Display only — it grants
   * nothing a member's {@link startedByUserId} does (their browser, their git
   * identity, their private jobs). Set once at creation and never changed. Null
   * for a member's job, for a system job, and for jobs created before this was
   * recorded.
   */
  startedByWidgetUser?: JobWidgetStarter | null;
  /**
   * The tool that started this job — Evolve suggesting variations, Analytics
   * connecting a data source, Settings › SDK setting the app up — as opposed
   * to a person asking for it. A system job: the Jobs list marks it with the
   * tool's icon. Set once at creation (from the request, else from the task
   * the job is for) and never changed. Null for a person's own job and for
   * jobs created before this was recorded. See {@link workOriginOf}.
   */
  origin?: ToolId | null;
  /**
   * The member whose own browser this job uses: it was started with "Use my browser". Set by
   * the server at creation, never by a client, and never cleared. The job is the team's to read (its chat, terminal,
   * steps and screenshots), but only this member may instruct it (messages, terminal input, Done, reassign, delete);
   * anyone with the rights may still stop it or end its session. Its live screen is this member's alone.
   */
  browserOf?: string | null;
  sortOrder: number;
  createdAt: number;
  updatedAt: number;
  closedAt?: number | null;
  /**
   * Set when a job has been archived — automatically (a deploy shipped its work,
   * the deployed-jobs reaper swept it) or by a user. Archived jobs are filtered
   * out of default list queries and hidden from active job UI; the row,
   * transcript, and on-disk worktree/context remain intact.
   */
  archivedAt?: number | null;
  /**
   * WHY the job was archived, recorded by whoever archived it. Null on rows
   * archived before this was recorded (and on every job that is not archived).
   * See {@link JobArchiveReason}.
   */
  archiveReason?: JobArchiveReason | null;
  /**
   * When the job last came back from the archive (a user's Unarchive, or its
   * task going back to work). Null on a job never un-archived. An automatic
   * archive whose cause predates this — the deployed-jobs reaper judging the
   * same deployment the user already overruled — does not fire; a NEWER
   * deployment of the task is a new verdict and does.
   */
  unarchivedAt?: number | null;
  /**
   * When a person brought the job back from the archive. While set, no
   * automatic archive (a deploy's fully-merged close, the deployed-jobs
   * reaper) touches the job, whatever happens to its task; archiving it by
   * hand clears it. Null otherwise — including when the job came back because
   * its task went back to work, which is not a person's instruction.
   */
  keptAt?: number | null;
  /**
   * When a person ended the job's session (End session); null once the job is
   * worked again, and on a job that simply finished its round. No automatic
   * follow-up (auto-resolve, auto-fix, auto-sync-base) reopens an ended job —
   * only a person does, by messaging it, resuming it or pressing a follow-up
   * button.
   */
  endedAt?: number | null;
  /**
   * Set when a user pinned the job. A pinned job is never removed
   * AUTOMATICALLY — the deployed-jobs reaper and the post-deploy fully-merged
   * auto-close both skip it, however long it has been done/deployed. Explicit
   * user actions (End Session / Delete) are unaffected.
   */
  pinnedAt?: number | null;
  /**
   * The commit the coder last declared ready (`runhq ready-for-review`) — its
   * worktree's HEAD then. Null before any declaration. The coder's own word
   * that this commit is the finished work; `status` is re-guessed from the
   * screen afterwards and may say `working` / `needs_help` of a coder sitting
   * at its prompt.
   */
  readyHeadSha?: string | null;
  // Populated on read
  agent?: AgentEntity;
  todo?: Todo;
  project?: Project;
}

/**
 * Has a person said this job is not for automatic removal? A pin says so
 * directly; un-archiving the job by hand (`keptAt`) says so about the archive
 * itself. Every automatic close (a deploy's fully-merged close, the
 * deployed-jobs reaper) asks this before doing anything irreversible; the
 * server's archive write enforces the same rule in SQL.
 */
export function isJobKeptFromAutomaticArchive(job: Pick<Job, 'pinnedAt' | 'keptAt'>): boolean {
  return job.pinnedAt != null || job.keptAt != null;
}

/**
 * Why a job was archived, stamped on the job at archive time.
 *
 * Archiving is mostly something that happens TO a user's job while they are not
 * looking: a deploy ships the task and the environment's action closes its
 * finished jobs, or the deployed-jobs reaper sweeps it days later. Before this
 * existed, `archivedAt` was a bare timestamp, so a job that vanished from the
 * list could not be explained to the person it vanished on — the only way to
 * work out which of the two automatic paths had fired was to line its timestamp
 * up against the deploy history by hand.
 *
 * Every archive path names itself here, and the union is closed: `JobService`
 * takes the reason as a required argument, so a new archive path cannot be added
 * without saying what it is. Rendered for humans by
 * {@link describeJobArchiveReason}.
 */
export type JobArchiveReason =
  /**
   * A successful deploy promoted this job's task to a deploy environment whose
   * action closes finished jobs (`promote_and_close`), and the job's branch had
   * nothing left to ship. This is the common one.
   */
  | {
      kind: 'deploy_promotion';
      /** The environment the task was promoted to. */
      environmentId: string;
      environmentName: string | null;
      /** The deploy record that did it — which run in the deploy history. */
      deployId: string | null;
      /** The commit that was deployed. */
      commitSha: string | null;
      /** The job's branch at archive time — what the user recognises it by. */
      gitBranch: string | null;
      /** Who pressed Deploy; null for an automated/unattributed deploy. */
      triggeredByUserId: string | null;
    }
  /**
   * The project's auto-close-deployed-jobs rule: the task had been sitting in a
   * deployed status for longer than the configured threshold.
   */
  | {
      kind: 'deployed_threshold';
      canonicalTaskId: string;
      /** The task's deployed status at sweep time, e.g. `deployed:denv_1`. */
      taskStatus: string;
      environmentId: string | null;
      environmentName: string | null;
      /** The rule's threshold, in ms, as configured when it fired. */
      thresholdMs: number;
    }
  /**
   * A deploy audit's job (DeployAuditJobs): its report is recorded on the
   * deploy, and it sat quiet long enough after that for its session and its
   * snapshot of what shipped to be cleared away (DeployAuditJobReaper).
   */
  | {
      kind: 'deploy_audit_reported';
      auditName: string;
      /** The deploy its report is recorded on (the latest, when several waited on it). */
      deployId: string;
      environmentName: string | null;
    }
  /** A user archived the job by hand from the job's context menu. */
  | { kind: 'manual'; userId: string | null };

/** The archive reasons an automatic sweep may use — everything but a user's own. */
export type AutomaticJobArchiveReason = Exclude<JobArchiveReason, { kind: 'manual' }>;

/**
 * A ms duration in the coarse unit a threshold is configured in.
 *
 * Rounds DOWN, because the only sentence this feeds reads "for more than
 * <duration>" — rounding 90 seconds up to "2 minutes" would make that sentence
 * false, while "1 minute" stays true at every input.
 */
function describeDuration(ms: number): string {
  const units: Array<[number, string]> = [
    [24 * 60 * 60 * 1000, 'day'],
    [60 * 60 * 1000, 'hour'],
    [60 * 1000, 'minute'],
  ];
  for (const [size, label] of units) {
    if (ms >= size) {
      const n = Math.floor(ms / size);
      return `${n} ${label}${n === 1 ? '' : 's'}`;
    }
  }
  return `${Math.max(1, Math.floor(ms / 1000))} seconds`;
}

/**
 * One sentence saying why a job was archived, for the archived badge's tooltip
 * and the archived list. Shared by every surface so they cannot drift.
 *
 * `null` covers both "not archived" and "archived before the reason was
 * recorded" — the caller knows which from `archivedAt`, and only asks about a
 * job that IS archived, so the fallback says the honest thing: it happened, and
 * the record of why predates the recording.
 *
 * `actorName` resolves `manual`'s user id for the caller that has a directory;
 * without one the sentence stays truthful, just less specific.
 */
export function describeJobArchiveReason(
  reason: JobArchiveReason | null | undefined,
  opts?: { actorName?: string | null },
): string {
  if (!reason) {
    return 'Archived. This job was archived before RunHQ recorded why — most likely by a deploy that shipped its task.';
  }
  switch (reason.kind) {
    case 'deploy_promotion': {
      const branch = reason.gitBranch ? `${reason.gitBranch} ` : '';
      const env = reason.environmentName ?? 'a deploy environment';
      const sha = reason.commitSha ? ` (${reason.commitSha.slice(0, 7)})` : '';
      return `Archived by the deploy to ${env}${sha}: the task shipped and ${branch}was fully merged, and that environment is set to close finished jobs.`;
    }
    case 'deployed_threshold': {
      const env = reason.environmentName ? ` to ${reason.environmentName}` : '';
      return `Archived by this project's auto-close rule: the task had been deployed${env} for more than ${describeDuration(reason.thresholdMs)}.`;
    }
    case 'deploy_audit_reported':
      return `Archived after its report: the ${reason.auditName} audit is recorded on the deploy${reason.environmentName ? ` to ${reason.environmentName}` : ''}.`;
    case 'manual':
      return opts?.actorName
        ? `Archived by ${opts.actorName}.`
        : 'Archived by a user from the job menu.';
  }
}

/** Agent config snapshot stored on a job at creation time */
export interface JobAgentConfig {
  systemPrompt?: string | null;
  model?: string | null;
  character?: AgentCharacter | null;
  enabledTools?: string[];
  runtime?: AgentRuntime;
  config?: Record<string, unknown> | null;
}

/**
 * Inline agent config used when creating a job WITHOUT a persistent
 * agent_entities row (the QuickTask "+ New Agent" path). The job's backing
 * channel + forked workflow are built directly from these fields; no row is
 * inserted into `agent_entities`.
 */
export interface InlineAgentConfig {
  name: string;
  character?: string | null;
  template?: string;
  systemPrompt?: string | null;
  model?: string | null;
  runtime?: AgentRuntime;
  enabledTools?: string[];
}

export interface CreateJobInput {
  /**
   * Optional. Provide exactly one of `agentId` (reference an existing agent)
   * or `agentConfig` (mint an agent-less job with inline config). If both
   * are provided, `agentId` wins; if neither, the request is rejected.
   */
  agentId?: string | null;
  agentConfig?: InlineAgentConfig;
  projectId: string;
  todoId?: string;
  name?: string;
  createBranch?: boolean; // default false — when true, creates a git branch for isolation
  untrusted?: boolean; // default false; set from isUntrustedTodoSource(todo.sourceType)
  /** Where the coder runs. Server-owned: {@link DEFAULT_CODER_LAUNCH_MODE} unless the launch types the coder into a PTY. */
  coderLaunchMode?: CoderLaunchMode;
  /** See {@link Job.coderModel}. Set by the server from the request's {@link NewJobCoderChoice}. */
  coderModel?: string | null;
  /**
   * The coder and model the person picked in New job. Only for a job with no
   * agent of its own (no `agentId`): such a job runs the built-in coder, and
   * this says which. Omitted: Claude Code on its default model.
   */
  coder?: NewJobCoderChoice;
  /** The tool starting the job, when one is (see {@link Job.origin}). Defaults to the task's own origin. */
  origin?: ToolId | null;
  /**
   * "Use my browser": the job may drive the starting member's own browser. The team may read
   * it; only that member may instruct it. Refused for a job from a customer's ticket and for a member with no browser.
   */
  remoteBrowser?: boolean;
}

/**
 * Reads a stored or requested work origin ({@link Job.origin},
 * {@link Todo.origin}): a tool id the catalog knows, else null. A tool that
 * has since been retired or renamed reads as no origin — the work is shown as
 * anyone's would be rather than with a tool that no longer exists.
 */
export function workOriginOf(value: unknown): ToolId | null {
  return isToolId(value) ? value : null;
}

export type CoderLaunchMode = 'chat' | 'terminal';

/** A New job coder pick: which coder CLI, and which of its models (null: the coder's default). */
export interface NewJobCoderChoice {
  kind: 'claude' | 'codex';
  model: string | null;
}

/** One coder New job offers, with the models its CLI lists for this workspace's account. */
export interface NewJobCoderOption {
  kind: 'claude' | 'codex';
  label: string;
  /** Signed in (its own account, or the RunHQ pool). */
  loggedIn: boolean;
  /** As the CLI lists them; `value` is what is sent back. Empty: the CLI has not reported any yet. */
  models: Array<{ value: string; displayName: string; description: string }>;
}

/** `GET /api/jobs/coder-options`: what New job offers, and the caller's last pick (null: never picked). */
export interface NewJobCoderOptions {
  coders: NewJobCoderOption[];
  last: NewJobCoderChoice | null;
}

/**
 * Where every job runs its coder — a person's, a widget ticket's, a cron's, a
 * workflow's, a deploy fix's: the Formatted view, which is how every job is read. The raw terminal is one click away in the job's [⋯] menu.
 *
 * Inert for a Codex job: every consumer of `coderLaunchMode` sits behind a
 * `liveCoder.kind === 'claude'` guard (see the workflow terminal executor), so
 * a Codex job carrying it simply launches in its PTY as always.
 */
export const DEFAULT_CODER_LAUNCH_MODE: CoderLaunchMode = 'chat';

// --- Job Conversation Types ---

export interface JobConversation {
  id: string;
  jobId: string;
  title?: string | null;
  createdAt: number;
}

export interface JobMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  metadata?: Record<string, unknown> | null;
  createdAt: number;
}

// --- New Subscription Channels ---

export type RedesignSubscriptionChannel = 'projects' | 'todos' | 'jobs';

// ============================================================================
// Legacy: Unified Agent Model (deprecated — use AgentEntity + Job)
// ============================================================================
// Kept for backward compatibility during migration.
// ============================================================================

export type AgentStatus = 'idle' | 'working' | 'needs_help' | 'completed';
export type JobStatus = 'idle' | 'working' | 'running' | 'queued' | 'needs_help' | 'closing' | 'completed';
export type ExecutionType = 'local' | 'ssh' | 'cloud';
export type Modality = 'browser' | 'terminal' | 'ssh' | 'files' | 'chat';
export type AgentCharacter = 'bot' | 'dog' | 'fish' | 'lobster' | 'man' | 'witch' | 'woman' | 'worker';
export type AgentRuntime = 'peonbot' | 'openclaw';

export interface Agent {
  id: string;
  serverId: string;

  // Identity
  name: string;
  jobTitle: string | null;

  // Persona/Configuration
  systemPrompt: string | null;
  model: string | null;
  config: Record<string, unknown> | null;
  character: AgentCharacter | null;

  // Status
  status: AgentStatus;
  statusSummary: string | null;

  // Work
  objective: string | null;
  result: string | null;
  error: string | null;

  // Runtime state (for real-time UI)
  currentNode: string | null;
  currentNodeType: string | null;
  activeModality: Modality | null;

  // Execution environment
  executionType: ExecutionType | null;
  capabilities: string[] | null;
  lastSeen: Date | null;

  // Flags
  undeletable: boolean;
  /** When true, use the system prompt as-is without injecting platform/behavioral rules */
  rawSystemPrompt: boolean;

  // Monitoring
  monitoringIntervalMs: number | null;
  nextCheckAt: number | null;

  // Category (for organizing agents in sidebar)
  categoryId: string | null;
  sortOrder: number;

  /** @deprecated Use categoryId */
  groupId: string | null;

  // Runtime type (peonbot or openclaw)
  runtime: AgentRuntime;

  // OpenClaw-specific fields (only set when runtime === 'openclaw')
  openclawPort: number | null;
  openclawPid: number | null;

  // Timestamps
  createdAt: Date;
  updatedAt: Date;
  createdBy: string | null;
}

// ============================================================================
// Categories (unified sidebar organization for agents + channels)
// ============================================================================

/** @deprecated Use Project */
export interface Category {
  id: string;
  serverId: string;
  name: string;
  sortOrder: number;
  createdAt: Date;
}

/** @deprecated Use Project */
export type AgentGroup = Category;

// ============================================================================
// Conversations & Messages
// ============================================================================

export interface Conversation {
  id: string;
  agentId: string;
  createdAt: Date;
}

export interface Message {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  metadata: Record<string, unknown> | null;
  createdAt: Date;
}

// Simplified chat message for API responses
export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  metadata?: Record<string, unknown>;
  /**
   * Monotonic per-conversation sequence number. Always present on
   * messages created on or after control-room M3; legacy rows return
   * undefined and are ordered by createdAt.
   */
  seq?: number;
  createdAt: string;
  // Sender info for multiplayer - identifies who sent the message
  senderId?: string;
  senderName?: string;
}

// ============================================================================
// Server Info
// ============================================================================

export interface ServerInfo {
  id: string;
  serverId: string;
  name: string | null;
  version: string;
  createdAt: Date;
}

// ============================================================================
// Input Types
// ============================================================================

export interface CreateAgentInput {
  name: string;
  serverId: string;
  jobTitle?: string;
  systemPrompt?: string;
  model?: string;
  config?: Record<string, unknown>;
  character?: AgentCharacter;
  objective?: string;
  executionType?: ExecutionType;
  capabilities?: string[];
  categoryId?: string;
  /** @deprecated Use categoryId */
  groupId?: string;
  runtime?: AgentRuntime; // defaults to 'peonbot'
  /** When true, use the system prompt as-is without injecting platform/behavioral rules */
  rawSystemPrompt?: boolean;
}

export interface UpdateAgentInput {
  name?: string;
  jobTitle?: string;
  systemPrompt?: string;
  model?: string;
  config?: Record<string, unknown>;
  character?: AgentCharacter;
  status?: AgentStatus;
  statusSummary?: string | null;
  objective?: string;
  result?: string;
  error?: string | null;
  currentNode?: string | null;
  currentNodeType?: string | null;
  activeModality?: Modality | null;
  executionType?: ExecutionType;
  capabilities?: string[];
  lastSeen?: Date;
  categoryId?: string | null;
  /** @deprecated Use categoryId */
  groupId?: string | null;
  // Monitoring configuration
  monitoringIntervalMs?: number | null;
  sortOrder?: number;
  /** When true, use the system prompt as-is without injecting platform/behavioral rules */
  rawSystemPrompt?: boolean;
}

export interface CreateCategoryInput {
  name: string;
  serverId: string;
  sortOrder?: number;
}

export interface UpdateCategoryInput {
  name?: string;
  sortOrder?: number;
}

/** @deprecated Use CreateCategoryInput */
export type CreateAgentGroupInput = CreateCategoryInput;

/** @deprecated Use UpdateCategoryInput */
export type UpdateAgentGroupInput = UpdateCategoryInput;

// ============================================================================
// WebSocket Protocol
// ============================================================================

/**
 * Per-run last-seen sequence supplied by the client on (re)subscribe so the
 * server can replay the gap from `workflow_run_events` before going live.
 *
 * The list is keyed by `runId` because a single channel may be observing
 * multiple runs concurrently (e.g. Operator's previous run finishing while
 * a fresh `run_now` is starting). Each entry is the highest seq the client
 * has observed for that run.
 */
export interface WorkflowStateLastSeen {
  runId: string;
  seq: number;
}

export type SubscriptionChannel = 'agents' | 'messages' | 'chat' | 'channels' | 'projects' | 'todos' | 'jobs';

// Client → Server messages
export type ClientMessage =
  | { type: 'auth'; token?: string }
  /**
   * A NEW token for the session this socket already authenticated. Server
   * session tokens are short-lived and the client refreshes them on a timer;
   * without this the socket keeps the token it connected with forever, and
   * anything the server does with it on the user's behalf (the assistant's
   * cloud reads) starts failing the moment that first token expires.
   *
   * Identity is not negotiable here: the server keeps the socket's existing
   * user and rejects a token belonging to anyone else.
   */
  | { type: 'auth:refresh'; token: string }
  | { type: 'subscribe'; channels: SubscriptionChannel[] }
  | { type: 'unsubscribe'; channels: SubscriptionChannel[] }
  | { type: 'ping' }
  | { type: 'presence:set_name'; userName: string }
  | { type: 'presence:set_focus'; channelId: string | null; jobId?: string | null }
  // Agent operations
  | { type: 'agent:create'; data: CreateAgentInput }
  | { type: 'agent:update'; agentId: string; data: UpdateAgentInput }
  | { type: 'agent:delete'; agentId: string }
  | { type: 'agent:start'; agentId: string; prompt?: string }
  | { type: 'agent:stop'; agentId: string }
  | { type: 'agent:viewed'; agentId: string }
  // Channel operations (unified)
  | { type: 'channel:create'; data: CreateChannelInput }
  | { type: 'channel:update'; channelId: string; data: UpdateChannelInput }
  | { type: 'channel:delete'; channelId: string }
  // Category operations
  | { type: 'category:create'; data: CreateCategoryInput }
  | { type: 'category:update'; categoryId: string; data: UpdateCategoryInput }
  | { type: 'category:delete'; categoryId: string }
  // Group operations (deprecated, mapped to category)
  | { type: 'group:create'; data: CreateCategoryInput }
  | { type: 'group:update'; groupId: string; data: UpdateCategoryInput }
  | { type: 'group:delete'; groupId: string }
  // Channel agent management
  | { type: 'channel:add_agent'; channelId: string; agentChannelId: string }
  | { type: 'channel:remove_agent'; channelId: string; agentChannelId: string }
  // Project operations (redesign)
  | { type: 'project:create'; data: CreateProjectInput }
  | { type: 'project:update'; projectId: string; data: UpdateProjectInput }
  | { type: 'project:delete'; projectId: string }
  | { type: 'project:link_repo'; projectId: string; repoUrl: string; branch?: string }
  | { type: 'project:unlink_repo'; projectId: string }
  // Agent entity operations (redesign — server-wide agents)
  | { type: 'agent_entity:create'; data: CreateAgentEntityInput }
  | { type: 'agent_entity:update'; agentId: string; data: UpdateAgentEntityInput }
  | { type: 'agent_entity:delete'; agentId: string }
  // Todo operations (redesign — project todo list)
  | { type: 'todo:create'; data: CreateTodoInput }
  | { type: 'todo:update'; todoId: string; data: UpdateTodoInput }
  | { type: 'todo:delete'; todoId: string }
  | { type: 'todo:upvote'; todoId: string }
  | { type: 'todo:assign'; todoId: string; agentId: string }
  // Job operations (redesign)
  | { type: 'job:create'; data: CreateJobInput }
  | { type: 'job:close'; jobId: string }
  | { type: 'job:start'; jobId: string; prompt?: string }
  | { type: 'job:stop'; jobId: string }
  | { type: 'job:resume'; jobId: string; message?: string }
  | { type: 'job:viewed'; jobId: string }
  // Workflow control-room canvas state (M2)
  | { type: 'workflow:state:subscribe'; channelId: string; lastSeenSeq: WorkflowStateLastSeen[] }
  | { type: 'workflow:state:unsubscribe'; channelId: string }
  | import('./remoteBrowser.js').RemoteBrowserClientMessage;

// Server → Client messages
/**
 * Approval gates: an action an agent may only take once a person says yes,
 * held outside any coder CLI's own permission prompt (the egress proxy, a deploy an assistant triggers).
 * Nobody answering before `expiresAt` is a denial.
 */
export type AgentApprovalKind = 'egress-host' | 'deploy' | 'git-push' | 'sandbox-escape';
export type AgentApprovalDecision = 'allow' | 'allowAlways' | 'deny';
export interface AgentApproval {
  id: string;
  kind: AgentApprovalKind;
  projectId: string | null;
  jobId: string | null;
  /** What exactly is asked about: `host:port`, the environment, the refspec. */
  subject: string;
  /** One sentence for the person. */
  summary: string;
  /** Whether "Always allow" may be offered (it persists, e.g. adds the host to the project's allowlist). */
  offerAlways?: boolean;
  /** Epoch ms. */
  createdAt: number;
  expiresAt: number;
}

export type ServerMessage =
  | import('./remoteBrowser.js').RemoteBrowserServerMessage
  | {
      type: 'auth:result';
      success: boolean;
      userId?: string;
      serverId?: string;
      isOwner?: boolean;
      error?: string;
      /** The refusal, when error === 'IP_NOT_ALLOWED' (networkPolicy.ts); the socket then closes with 4403. */
      network?: import('./networkPolicy.js').IpNotAllowedBody;
    }
  | { type: 'subscribed'; channels: SubscriptionChannel[] }
  | { type: 'unsubscribed'; channels: SubscriptionChannel[] }
  | { type: 'pong' }
  | { type: 'error'; message: string; code?: string }
  // Agent events
  | { type: 'agent:created'; agent: Agent }
  | { type: 'agent:updated'; agent: Agent }
  | { type: 'agent:deleted'; agentId: string }
  | { type: 'agent:message'; agentId: string; message: ChatMessage }
  | { type: 'agent:message_updated'; agentId: string; message: ChatMessage }
  // Channel events (unified)
  | { type: 'channel:created'; channel: Channel }
  | { type: 'channel:updated'; channel: Channel }
  | { type: 'channel:deleted'; channelId: string }
  // Category events
  | { type: 'category:created'; category: Category }
  | { type: 'category:updated'; category: Category }
  | { type: 'category:deleted'; categoryId: string }
  // Group events (deprecated, kept for backward compat)
  | { type: 'group:created'; group: Category }
  | { type: 'group:updated'; group: Category }
  | { type: 'group:deleted'; groupId: string }
  // Streaming
  | { type: 'stream:start'; agentId: string }
  | { type: 'stream:chunk'; agentId: string; chunk: string }
  | { type: 'stream:end'; agentId: string }
  // Tool execution events
  | { type: 'tool:start'; agentId: string; tool: { name: string; input: Record<string, unknown> } }
  | { type: 'tool:end'; agentId: string; tool: { name: string }; result: ToolResultMessage }
  // Server-side tool events (Claude's built-in tools like web_search)
  | { type: 'server_tool:used'; agentId: string; toolName: string; input: Record<string, unknown>; result: unknown }
  // Claude events
  | { type: 'claude:thinking'; agentId: string; text: string }
  | { type: 'claude:response'; agentId: string; text: string }
  // State changes
  | { type: 'state:waiting_for_user'; agentId: string; question: string; reason?: string }
  | { type: 'state:waiting_for_choice'; agentId: string; question: string; options: string[]; context?: string; allowCustom: boolean }
  | { type: 'state:complete'; agentId: string; summary: string }
  | { type: 'state:error'; agentId: string; error: string }
  | {
      type: 'state:usage_limit';
      agentId: string;
      code: 'INSUFFICIENT_CREDITS' | 'PAYMENT_PAST_DUE' | 'NO_SUBSCRIPTION';
      message: string;
      balanceCents: number;
      plan: string;
      hasPaymentMethod: boolean;
      /** ISO-8601 timestamp when the current billing period ends */
      periodEnd: string;
      /**
       * ISO-8601: when the credit grace period ends and the workspace itself is
       * suspended. Null when no grace clock is running.
       * Optional for servers predating the field.
       */
      graceEndsAt?: string | null;
      /** What fixes it; absent from older servers. */
      fix?: 'add_credit' | 'update_card' | 'add_card' | 'raise_limit' | 'wait_for_refill' | null;
    }
  // Terminal activity events
  | { type: 'terminal:cli-detected'; agentId: string; sessionId: string; cliName: string; cliIcon: string }
  // Channel agent events
  // A membership change is one frame per link SET: every (channelId × agentChannelId)
  // pair named here was linked. Clients hold every channel object already, so only
  // ids travel. (Servers before 2026-09 sent `{ channelId, agentChannel }` per link.)
  | { type: 'channel:agent_added'; channelIds: string[]; agentChannelIds: string[] }
  | { type: 'channel:agent_removed'; channelId: string; agentChannelId: string }
  | { type: 'chat:agent_typing'; channelId: string; agentChannelId: string; agentName: string }
  // Presence
  | { type: 'presence:update'; users: ConnectedUser[] }
  // Project events (redesign)
  | { type: 'project:created'; project: Project }
  | { type: 'project:updated'; project: Project }
  | { type: 'project:deleted'; projectId: string }
  // Agent entity events (redesign)
  | { type: 'agent_entity:created'; agent: AgentEntity }
  | { type: 'agent_entity:updated'; agent: AgentEntity }
  | { type: 'agent_entity:deleted'; agentId: string }
  // Todo events (redesign)
  | { type: 'todo:created'; todo: Todo }
  | { type: 'todo:updated'; todo: Todo }
  | { type: 'todo:deleted'; todoId: string }
  | { type: 'todo:upvoted'; todo: Todo }
  | { type: 'todo:assigned'; todo: Todo }
  // Job events (redesign)
  | { type: 'job:created'; job: Job }
  | { type: 'job:updated'; job: Job }
  | { type: 'job:closed'; jobId: string }
  // What "Merge when ready" is doing with a branch (AutoMergeService)
  | { type: 'auto-merge:status'; status: AutoMergeStatus }
  // The agent actions waiting for a person changed (services/agentSafety/approvalGate.ts).
  // Carries nothing: each client re-reads GET /api/agent-approvals, which answers only what the reader may see.
  | { type: 'agent-approvals:changed' }
  | { type: 'job:message'; jobId: string; message: ChatMessage }
  | { type: 'job:tool_start'; jobId: string; tool: { name: string; input: Record<string, unknown> } }
  | { type: 'job:tool_end'; jobId: string; tool: { name: string }; result: ToolResultMessage }
  | { type: 'job:thinking'; jobId: string; text: string }
  | { type: 'job:response'; jobId: string; text: string }
  | { type: 'job:stream_start'; jobId: string }
  | { type: 'job:stream_end'; jobId: string }
  | { type: 'job:server_tool_used'; jobId: string; toolName: string; input: Record<string, unknown>; result: unknown }
  | { type: 'job:state_waiting_for_user'; jobId: string; question: string; reason?: string }
  | { type: 'job:state_waiting_for_choice'; jobId: string; question: string; options: string[]; context?: string; allowCustom: boolean }
  | { type: 'job:state_complete'; jobId: string; summary: string }
  | { type: 'job:state_error'; jobId: string; error: string }
  // Workflow control-room canvas state (M2)
  | { type: 'workflow:state:event'; channelId: string; runId: string; seq: number; event: WorkflowEvent }
  | { type: 'workflow:state:replay_done'; channelId: string }
  | { type: 'workflow:state:lagged'; channelId: string; runId: string };

export interface ConnectedUser {
  userId: string;
  name: string;
  avatar?: string;
  focusedChannelId?: string | null;
  focusedJobId?: string | null;
  connectedAt: Date;
}

// ============================================================================
// Tool Events (for WebSocket)
// ============================================================================

export interface ToolResultMessage {
  success: boolean;
  error?: string;
  output?: string;
  exitCode?: number;
  waitingForUser?: boolean;
  completed?: boolean;
  summary?: string;
}

// ============================================================================
// API Response Types
// ============================================================================

export interface ApiResponse<T> {
  success: boolean;
  data?: T;
  error?: string;
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  offset: number;
  limit: number;
}

export interface HealthResponse {
  status: 'ok' | 'degraded' | 'error';
  version: string;
  uptime: number;
}

/**
 * What the workspace server's own AI features run on (server: services/modelProvider):
 * RunHQ's metered proxy, a coder CLI's own sign-in, or a model provider the
 * owner configured with their own key or endpoint ({@link ModelProviderKind}).
 */
export type ServerAiProviderId = 'runhq-hosted' | 'claude-code' | 'codex' | ModelProviderKind;

/**
 * A model provider the owner configures on the workspace:
 *
 *   anthropic-key       the Anthropic Messages API on the owner's API key
 *   openai-compatible   any OpenAI Chat Completions endpoint: OpenAI, Ollama, LM Studio, vLLM, OpenRouter, Groq…
 *   gemini              Google's Generative Language API (generateContent)
 */
export type ModelProviderKind = 'anthropic-key' | 'openai-compatible' | 'gemini';

/** What a server model call is for (server: modelProvider/ModelProvider.ts ModelRole). */
export type ServerAiRole = 'labeling' | 'summary' | 'reply' | 'routing' | 'screen' | 'analysis';

/**
 * How a model can be made to answer in a schema's shape, best first:
 *   json_schema   the API constrains the answer to the schema
 *   tool          a forced call of a tool whose parameters are the schema
 *   json_mode     the API guarantees JSON; the server checks it against the schema
 */
export type StructuredOutputMode = 'json_schema' | 'tool' | 'json_mode';

export interface ModelCapabilities {
  /** The model can call tools (what an agent loop needs). Null: not known. */
  toolCalling: boolean | null;
  /** Ways it can answer in a schema's shape, best first; empty: none. Null: not known. */
  structuredOutput: StructuredOutputMode[] | null;
  /** Its context window in tokens. Null: not known. */
  contextTokens: number | null;
}

/** A model on a configured provider: what the owner declared, what the last test found, and what is used. */
export interface ConfiguredModelView {
  id: string;
  /** Stated by the owner; wins over `probed` field by field. */
  declared: Partial<ModelCapabilities>;
  /** Measured by the last test of this model; null until tested. */
  probed: (ModelCapabilities & { testedAt: string }) | null;
  /** What the server goes by. */
  effective: ModelCapabilities;
}

/** A configured model provider as any GET returns it: never its key. */
export interface ModelProviderView {
  id: string;
  kind: ModelProviderKind;
  name: string;
  /** The endpoint; null: the kind's public API. The key is only ever sent here. */
  baseUrl: string | null;
  hasApiKey: boolean;
  models: ConfiguredModelView[];
  lastTest: ModelProviderTestResult | null;
  createdAt: string;
  updatedAt: string;
}

/** A provider and one of its models. */
export interface ModelRoleTarget {
  providerId: string;
  model: string;
}

/** Which configured model answers each role; a role not listed takes `default`; with no default, the built-in rule. */
export interface ModelRoleMapping {
  default: ModelRoleTarget | null;
  roles: Partial<Record<ServerAiRole, ModelRoleTarget>>;
}

/** Why a test or a call got no answer (server: ModelCallFailure). */
export type ModelCallFailureKind =
  | 'no_provider' | 'plan' | 'billing' | 'sign_in' | 'rate_limited' | 'bad_request' | 'unsupported' | 'network' | 'timeout' | 'failed';

export interface ModelProviderTestResult {
  ok: boolean;
  model: string;
  testedAt: string;
  latencyMs: number;
  failure?: ModelCallFailureKind;
  message?: string;
  /** What the test measured (present when the provider answered). */
  capabilities?: ModelCapabilities;
}

export interface ModelProvidersResponse {
  providers: ModelProviderView[];
  mapping: ModelRoleMapping;
  status: ServerAiStatus;
}

/** A model as written on an add or edit: its id, and what the owner states it can do. */
export interface ModelProviderModelInput {
  id: string;
  declared?: Partial<ModelCapabilities>;
}

/** `POST /api/server-ai/providers`. */
export interface ModelProviderInput {
  kind: ModelProviderKind;
  name: string;
  /** Null or absent: the kind's public API. */
  baseUrl?: string | null;
  apiKey?: string | null;
  models: ModelProviderModelInput[];
  /** Test the first model straight away (default true). */
  test?: boolean;
}

/** `PATCH /api/server-ai/providers/:id`: `apiKey` string sets, null clears, absent keeps. */
export interface ModelProviderPatch {
  name?: string;
  baseUrl?: string | null;
  apiKey?: string | null;
  models?: ModelProviderModelInput[];
  test?: boolean;
}

/** What an add, edit or test answers: the provider as it now is, the test it ran (if any), and the router's state. */
export interface ModelProviderOutcome {
  provider: ModelProviderView;
  test: ModelProviderTestResult | null;
  status: ServerAiStatus;
}

/**
 * Something a configured model cannot do for a role it is mapped to, stated
 * instead of failing silently on the call:
 *   no_structured_output  it cannot answer in a schema's shape (names, verdicts, analysis results)
 *   no_tool_calling       it cannot call tools, so it cannot run agents
 *   small_context         its window is smaller than the role needs
 *   untested              its abilities are not known yet: test it, or declare them
 *   missing_key           its provider needs an API key and has none
 */
export interface ServerAiCapabilityIssue {
  role: ServerAiRole | 'default';
  providerId: string;
  model: string;
  issue: 'no_structured_output' | 'no_tool_calling' | 'small_context' | 'untested' | 'missing_key';
  message: string;
}

/**
 * Per-project coder gateway: where
 * the project's coder CLIs send their model calls. Tokens are never returned.
 */
export interface CoderGatewayView {
  projectId: string;
  /** Claude Code: `ANTHROPIC_BASE_URL` (a LiteLLM / Bedrock / Vertex gateway). Null: the CLI's own sign-in. */
  claude: { baseUrl: string; hasAuthToken: boolean; model: string | null } | null;
  /** Codex: a `model_providers` entry (an OpenAI Responses-compatible endpoint, Ollama's included). Null: the CLI's own sign-in. */
  codex: { baseUrl: string; hasApiKey: boolean; model: string } | null;
  updatedAt: string | null;
}

/** `PUT /api/projects/:projectId/coder-gateway`: a side set, removed (`null`) or left alone (absent). Tokens absent keep the saved one. */
export interface CoderGatewayInput {
  claude?: { baseUrl: string; authToken?: string; model?: string | null } | null;
  codex?: { baseUrl: string; apiKey?: string | null; model: string } | null;
}

/**
 * The state of the server's own AI features — job and chat names, summaries,
 * the status screen, project setup, the API audit, the room assistant's
 * non-coder agents. Coder jobs are not part of it: they always run on the
 * coder's own sign-in.
 */
export interface ServerAiStatus {
  /** What answers right now; null when nothing can (`unavailableReason` says why). */
  provider: ServerAiProviderId | null;
  /**
   * Why `provider` is null. `coder_sign_in_required`: the owner's plan has no
   * RunHQ AI (RunHQ Free) and neither Claude Code nor Codex is signed in on
   * this computer. The fix is the OWNER signing in to one of them there.
   */
  unavailableReason?: 'coder_sign_in_required';
  /** Whether the owner's plan includes RunHQ AI; null until the cloud API has said (or with no cloud API). */
  hostedAi: boolean | null;
  /** The configured model answering roles not mapped elsewhere, when one does. Absent on servers that predate it. */
  configured?: ModelRoleTarget & { kind: ModelProviderKind };
  /** Roles mapped to a configured model of their own. */
  roles?: Partial<Record<ServerAiRole, ModelRoleTarget & { kind: ModelProviderKind }>>;
  /** What the mapped models cannot do (empty or absent: nothing). */
  capabilityIssues?: ServerAiCapabilityIssue[];
  /**
   * Only the workspace's owner may sign its coders in or out, or change which
   * account is live. True whenever the plan has no RunHQ AI (the sign-in on a
   * Free computer is its owner's), and on an owner's own computer while
   * `hostedAi` is still null. A client offers nobody else the sign-in.
   */
  coderSignInOwnerOnly: boolean;
}

/**
 * Where the server's GitHub credential comes from: the RunHQ GitHub App (cloud),
 * a personal access token the owner saved, the GitHub CLI's login on the
 * server's machine, or nothing at all.
 */
export type GitHubCredentialSource = 'runhq-app' | 'pat' | 'gh-cli' | 'none';

/** Settings › GitHub (Community): `GET /api/settings/github`. The token itself is never sent. */
export interface GitHubCredentialStatus {
  source: GitHubCredentialSource;
  /** The account a saved token authenticated as when saved. */
  login: string | null;
  apiBaseUrl: string;
  gitHost: string;
  tokenSaved: boolean;
  /** Epoch ms. */
  savedAt: number | null;
  savedByUserId: string | null;
}

/** Which RunHQ edition a server was built as (server/src/edition/contracts.ts). */
export type ServerEditionId = 'community' | 'cloud';

/**
 * What a server's edition can do, so the client renders only what exists.
 * Community's set is fixed at build time; the cloud set is narrowed further per
 * plan by the cloud API's entitlements.
 */
export type ServerEditionCapability =
  | 'tickets'
  | 'workflows'
  | 'deployEnvironments'
  | 'prAudit'
  | 'autoMerge'
  | 'localAccounts'
  | 'byoModel'
  // Cloud-only below: never present in Community.
  | 'cloudServers'
  | 'computers'
  | 'hostedAi'
  | 'widget'
  | 'paidModules'
  | 'publicPorts'
  | 'mobilePush'
  | 'cloudDictation'
  | 'teamBrowser';

/** How browsers address a server's previews under a loopback preview domain (InfoResponse.loopbackPreviewOrigin). */
export interface LoopbackPreviewOrigin {
  protocol: 'http:' | 'https:';
  machineLabel: string;
  domain: string;
  /** The port the server listens on: every preview origin carries it. */
  port: number;
}

/** The origin of `port`'s preview under a loopback preview domain, e.g. `http://5173-local.localhost:3001`. */
export function loopbackPreviewOriginFor(origin: LoopbackPreviewOrigin, port: number): string {
  return `${origin.protocol}//${port}-${origin.machineLabel}.${origin.domain}:${origin.port}`;
}

/**
 * The query parameter a preview sign-in ticket rides in: `<preview origin>/<path>?__runhq_preview_ticket=<ticket>`.
 * RunHQ's own: the preview proxy never forwards it to the project.
 */
export const PREVIEW_TICKET_QUERY_PARAM = '__runhq_preview_ticket';

/**
 * `POST /auth/preview-ticket` (RunHQ Community): a single-use ticket that signs this browser in to one preview.
 * The app's session is a cookie no page can read, so the app cannot hand a preview a credential itself; it asks for
 * this instead and opens the preview with it (PREVIEW_TICKET_QUERY_PARAM). The preview trades it, once, for a
 * preview-only credential of its own.
 */
export interface PreviewTicketRequest {
  /** The port the preview serves. */
  port: number;
}

export interface PreviewTicketResponse {
  ticket: string;
  /** When the ticket stops being accepted (ISO 8601): it is meant to be used at once. */
  expiresAt: string;
}

export interface InfoResponse {
  serverId: string;
  /** The edition this server was built as. Absent on servers that predate editions (all of them cloud). */
  edition?: ServerEditionId;
  /** What the edition can do. Absent on servers that predate editions. */
  capabilities?: ServerEditionCapability[];
  name: string | null;
  /** The build's identity (git SHA) — what update detection compares. */
  version: string;
  /** The release name people see: `vX.Y.Z`, `vX.Y.Z-N-gSHA` between releases. Null/absent when unknown (local builds, older servers). */
  release?: string | null;
  authMode: 'none' | 'token' | 'cloud' | 'local';
  /** The server's own AI: what it runs on, or why it cannot. Absent on servers that predate it. */
  serverAi?: ServerAiStatus;
  previewDomain?: string | null;
  /**
   * Extra suffix appended to the leftmost label of preview hostnames so the
   * Cloudflare preview-router Worker can dispatch per-tenant staging URLs to
   * the right Fly app. Empty string for legacy / prod / non-Fly workspaces.
   * See server/src/http/preview-host.ts.
   */
  previewHostExtraSuffix?: string;
  /**
   * Set when previews live under a loopback domain (RunHQ Community's default,
   * `localhost`): no edge stands in front, so the preview of port P is
   * `${protocol}//P-${machineLabel}.${domain}:${port}`, on this server's own
   * scheme and port. Null/absent: the edge's shape,
   * `https://${port}-${machineId}${previewHostExtraSuffix}.${previewDomain}`.
   */
  loopbackPreviewOrigin?: LoopbackPreviewOrigin | null;
  /**
   * Where the server makes new projects' folders (`<base>/<folder name>`): the cloud workspace's `/app/data/home`,
   * Community's `<DATA_DIR>/projects`, or `PROJECT_BASE_DIR`. Absent from servers that predate it.
   */
  projectBaseDir?: string;
  /**
   * Server feature flags surfaced to the client so additive, default-off
   * features can gate their UI. Absent / false → the feature is hidden.
   */
  features?: {
    /**
     * The Claude Code chat surface — a project tab (and its Preview `+` entry)
     * that drives the `claude` CLI in stream-json mode, sharing conversations
     * with terminal tabs via `claude --resume`. On by default; a workspace can
     * switch it off with `RUNHQ_CLAUDE_CODE_TAB_ENABLED=false`.
     */
    claudeCodeTab?: boolean;
    /**
     * Server can reopen a job and drive its coder to carry out a GitHub
     * follow-up action — resolving PR-audit findings, resolving merge
     * conflicts, or syncing the local base branch after a merge
     * (POST .../github/pulls/:n/audit/fix, .../resolve-conflicts,
     * .../github/base-sync/resolve). Structural, not config: a server old
     * enough to lack these routes also omits this flag, so the client gates
     * those one-click actions on it instead of dispatching into a 404 and
     * mislabelling the failure "workspace server is out of date".
     */
    githubJobDispatch?: boolean;
    /**
     * This workspace has the team browser: its
     * service, routes and Server settings › Browser. Off unless the server runs
     * with `RUNHQ_TEAM_BROWSER_ENABLED=true`; the client shows the Browser
     * settings section only when this is true.
     */
    teamBrowser?: boolean;
    /**
     * Server answers `claude:task_output` (a background shell's output tail)
     * and `claude:stop_task` (stop one background task). Structural, not
     * config: an image built before those frames also omits this flag, so the
     * client shows background work as a plain list there instead of offering
     * output/stop that the server would refuse as an unknown message.
     */
    backgroundTaskControl?: boolean;
    /**
     * Server answers `claude:agent_transcript` (a subagent's own conversation,
     * read from its transcript). Structural, like `backgroundTaskControl`: an
     * image built before it omits this, and the client leaves agent rows
     * closed there.
     */
    agentTranscript?: boolean;
  };
}

/** The feature flags a workspace server reports on `GET /info`. */
export type ServerFeatures = NonNullable<InfoResponse['features']>;

export interface StatusResponse {
  activeSessions: {
    terminals: number;
  };
}

// ============================================================================
// Project Settings
// ============================================================================

/**
 * Tool category names that can be enabled/disabled
 */
export type ToolCategory =
  | 'terminal'
  | 'ssh'
  | 'user'
  | 'login'
  | 'monitoring'
  | 'configuration'
  | 'memory'
  | 'tasks'
  | 'files'
  | 'project'
  | 'operator'
  | 'skills'
  | 'graph';

/**
 * Which engine produces a PR audit's findings (the "find issues" half).
 *   'auto'             — Claude Code when the workspace is signed in to it, else
 *                        the Claude API. Decided per audit. The DEFAULT: a
 *                        workspace with a Claude Code sign-in stops paying per
 *                        audit, and one without still gets audited.
 *   'claude' | 'codex' — run the review through that coder CLI, headlessly (no
 *                        AI credits — rides the workspace's CLI subscription).
 *   'api'              — the metered Claude API call through the cloud proxy.
 * The default is server-configured (RUNHQ_AUDIT_ENGINE, else 'auto'); a
 * server-settings override of `null` inherits that default.
 */
export const AUDIT_ENGINE_KINDS = ['auto', 'claude', 'codex', 'api'] as const;
export type AuditEngineKind = (typeof AUDIT_ENGINE_KINDS)[number];

/** Claude Code models offered for PR audits: the current generation, in menu order. */
export const CURRENT_AUDIT_CLAUDE_MODELS = ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5'] as const;
export type CurrentAuditClaudeModel = (typeof CURRENT_AUDIT_CLAUDE_MODELS)[number];

/**
 * Models the audit picker offered before the current generation. Still served
 * by Anthropic and still accepted, so a server that chose one keeps running it
 * (and the picker keeps showing it) until the owner picks something else —
 * dropping them would silently move that server to the default model.
 */
export const LEGACY_AUDIT_CLAUDE_MODELS = ['claude-fable-5-1', 'claude-fable-5', 'claude-opus-4-8', 'claude-sonnet-4-6'] as const;
export type LegacyAuditClaudeModel = (typeof LEGACY_AUDIT_CLAUDE_MODELS)[number];

/** Every Claude Code model a PR-audit setting may hold. */
export const AUDIT_CLAUDE_MODELS: readonly AuditClaudeModel[] = [...CURRENT_AUDIT_CLAUDE_MODELS, ...LEGACY_AUDIT_CLAUDE_MODELS];
export type AuditClaudeModel = CurrentAuditClaudeModel | LegacyAuditClaudeModel;

/** Selectable Codex CLI models for PR audits. */
export type AuditCodexModel = 'gpt-5.5' | 'gpt-5.6-sol';

/** Claude Code thinking-effort levels exposed for PR audits. */
export type AuditClaudeThinkingEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Codex reasoning-effort levels common to the selectable audit models. */
export type AuditCodexThinkingEffort = 'low' | 'medium' | 'high' | 'xhigh';

/**
 * What each `null` (inherit) PR-audit setting actually resolves to on this
 * server, so the UI can name the fallback instead of showing a bare
 * "Server default" the owner has to guess at.
 *
 * Computed from server config, not from the settings row — these are the values
 * an audit uses when the corresponding `ServerSettings.audit*` override is null.
 * Sent with `GET /api/server-settings`.
 */
export interface ResolvedAuditDefaults {
  /** Engine used when `auditEngine` is null (RUNHQ_AUDIT_ENGINE, itself defaulting to 'auto'). */
  engine: AuditEngineKind;
  /**
   * Model the Claude Code audit asks for when `auditClaudeModel` is null.
   * `null` means the CLI's own default is used — the deployment set
   * RUNHQ_AUDIT_CLI_MODEL to an empty value, which the engine reads as
   * "whatever the CLI picks", so there is no name to show.
   */
  claudeModel: string | null;
  /** Same, for Codex when `auditCodexModel` is null. */
  codexModel: string | null;
  /**
   * Thinking effort used when `auditClaudeThinkingEffort` is null. Always
   * `null` today: no effort flag is passed unless the owner sets one, so the
   * CLI/model default applies and the server has no value to name. Modelled as
   * a field rather than omitted so a future server-side default surfaces in the
   * UI without a protocol change.
   */
  claudeThinkingEffort: string | null;
  /** Same, for Codex when `auditCodexThinkingEffort` is null. */
  codexThinkingEffort: string | null;
}

/**
 * Project-level settings for persona and tools
 */
/** What the team browser waits for a person's OK on (ServerSettings.teamBrowserApprovals). */
export const TEAM_BROWSER_APPROVALS = ['everything', 'what-matters', 'never'] as const;
export type TeamBrowserApprovals = (typeof TEAM_BROWSER_APPROVALS)[number];

export interface ServerSettings {
  id: string;
  serverId: string;
  defaultSystemPrompt: string | null;
  enabledToolCategories: Record<ToolCategory, boolean> | null;
  logChannelId: string | null;
  // --- Agent defaults ---
  /** Server-wide default: when true, the chat panel opens by default on agent job views. */
  defaultPinnedChat: boolean;
  // --- Task defaults ---
  /**
   * Server-wide default for the "Run on an isolated branch" checkbox on new
   * tasks. When false the checkbox starts unchecked and the AI assignment
   * suggestion no longer proposes a worktree — a human must opt in explicitly.
   * Defaults to true for servers that never configured it.
   */
  defaultTaskUseWorktree: boolean;
  /**
   * The agent every job runs on (an agent_entities id). When set, starting a
   * job or a task never asks which agent — New Job, New Task's "Create & start"
   * and a task's start dialog all use this one, and `POST /jobs` without an
   * agent falls back to it. `null` keeps the per-job agent picker. An id that
   * no longer names an agent (the agent was deleted) reads as unset.
   */
  defaultJobAgentId: string | null;
  // --- CPU admission queue ---
  /** When true, new job starts are held in a FIFO queue while CPU is at/over the threshold. */
  cpuQueueEnabled: boolean;
  /** CPU busy-% at/above which new jobs queue instead of starting. Clamped 50–95, default 70. */
  cpuQueueThreshold: number;
  /**
   * Isolate jobs: every job and personal terminal runs as its own OS user, so no job can
   * read another's environment, files or processes. Needed for jobs that use a member's own browser. Off by default.
   */
  isolateJobs: boolean;
  /**
   * The team browser: one real Chrome in this workspace, signed in to the TEAM's accounts, which
   * every job of the workspace (never a customer ticket's) and every member can use. Off by default.
   */
  teamBrowser: boolean;
  /**
   * What the team browser waits for a person's OK on: every action a job takes
   * (`everything`), only what pays, sends, posts, deletes, submits or changes settings (`what-matters`, the default),
   * or nothing (`never`: full autonomy — a job, or a page that tricks it, can do all of that on its own).
   */
  teamBrowserApprovals: TeamBrowserApprovals;
  // --- Memory admission queue ---
  /** When true, new job starts are held in a FIFO queue while memory is at/over the threshold. */
  memoryQueueEnabled: boolean;
  /** Memory used-% at/above which new jobs queue instead of starting. Clamped 50–95, default 80. */
  memoryQueueThreshold: number;
  // --- PR audit ---
  /**
   * Which engine finds the issues in a PR audit. `null` inherits the server's
   * configured default (RUNHQ_AUDIT_ENGINE, itself defaulting to 'api'); a
   * concrete value is an owner override applied live, no restart.
   */
  auditEngine: AuditEngineKind | null;
  /** Claude Code model override for CLI PR audits. `null` uses the server/default CLI model. */
  auditClaudeModel: AuditClaudeModel | null;
  /** Claude Code thinking-effort override for CLI PR audits. `null` uses the CLI/model default. */
  auditClaudeThinkingEffort: AuditClaudeThinkingEffort | null;
  /** Codex model override for CLI PR audits. `null` uses the server/default CLI model. */
  auditCodexModel: AuditCodexModel | null;
  /** Codex reasoning-effort override for CLI PR audits. `null` uses the CLI/model default. */
  auditCodexThinkingEffort: AuditCodexThinkingEffort | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Input for updating server settings
 */
export interface UpdateServerSettingsInput {
  defaultSystemPrompt?: string | null;
  enabledToolCategories?: Record<ToolCategory, boolean> | null;
  logChannelId?: string | null;
  defaultPinnedChat?: boolean;
  defaultTaskUseWorktree?: boolean;
  /** `null` (or an empty string) clears it — jobs ask for their agent again. */
  defaultJobAgentId?: string | null;
  cpuQueueEnabled?: boolean;
  cpuQueueThreshold?: number;
  isolateJobs?: boolean;
  teamBrowser?: boolean;
  teamBrowserApprovals?: TeamBrowserApprovals;
  memoryQueueEnabled?: boolean;
  memoryQueueThreshold?: number;
  /** `null` clears the override and falls back to the server default. */
  auditEngine?: AuditEngineKind | null;
  auditClaudeModel?: AuditClaudeModel | null;
  auditClaudeThinkingEffort?: AuditClaudeThinkingEffort | null;
  auditCodexModel?: AuditCodexModel | null;
  auditCodexThinkingEffort?: AuditCodexThinkingEffort | null;
}

// ============================================================================
// Chat Channels (Discord-style text channels)
// ============================================================================

/** 'terminal' is deprecated — legacy terminal channels are now treated as agent channels by the client */
/** 'assistant': the RunHQ assistant answers every message (an agent chat — see `AGENT_CHAT_FEATURES`) */
export type ChannelFeature = 'chat' | 'preview' | 'agent' | 'agents' | 'terminal' | 'assistant';

export const DEFAULT_CHANNEL_FEATURES: ChannelFeature[] = ['chat', 'agents'];

export const CHANNEL_FEATURE_CONFIG: Record<ChannelFeature, { label: string; description: string }> = {
  chat: { label: 'Chat', description: 'Text messaging between members' },
  preview: { label: 'Preview', description: 'Live preview of a dev server' },
  agent: { label: 'Agent', description: 'AI agent execution environment' },
  agents: { label: 'Agents', description: 'Allow AI agents to participate in this channel' },
  terminal: { label: 'Terminal', description: 'Dedicated terminal and file browsing' },
  assistant: { label: 'Assistant', description: 'The RunHQ assistant answers every message here' },
};

export interface ChatChannel {
  id: string;
  serverId: string;
  name: string;
  description: string | null;
  previewUrl: string | null;
  enabledFeatures: ChannelFeature[] | null;
  isPrivate: boolean;
  categoryId: string | null;
  sortOrder: number;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt?: string;
  agentConfig?: AgentConfig | null;
  agentRuntime?: AgentRuntimeState | null;
  todoConfig?: TodoChannelConfig | null;
  /** The agent (an AgentEntity id; null = the server's default agent) an agent chat runs on. */
  assistantAgentId?: string | null;
}

// ============================================================================
// Unified Channel (replaces separate Agent + ChatChannel)
// ============================================================================

/**
 * One auto-started process for a preview channel. Either a browser tab
 * (loads `url`) or a terminal tab (runs `command`). The id must be stable
 * across saves so server-side reconcilers can tag sessions per-entry.
 */
export type PreviewStartupEntry =
  | { id: string; type: 'browser';  name?: string; url: string }
  | { id: string; type: 'terminal'; name?: string; command: string };

/**
 * One tab in a project's workspace tab strip. `folder` and `activity` are
 * intrinsic (always present, non-deletable, reorderable); `browser`/`terminal`
 * are user-managed and reuse the PreviewStartupEntry shape. Array order is
 * display order — index 0 is the default-selected tab.
 */
export type ProjectTabEntry =
  | { id: 'folder'; type: 'folder' }
  | { id: 'activity'; type: 'activity' }
  | { id: 'repository'; type: 'repository' }
  | { id: string; type: 'browser';  name?: string; url: string; public?: boolean }
  | { id: string; type: 'terminal'; name?: string; command: string };

export interface AgentConfig {
  systemPrompt?: string | null;
  model?: string | null;
  character?: AgentCharacter | null;
  runtime?: AgentRuntime;
  config?: Record<string, unknown> | null;
  undeletable?: boolean;
  monitoringIntervalMs?: number | null;
  startingFolder?: string | null;
  startingCommand?: string | null;
  /** Command template to run in terminal on job launch. Supports {{TASK_ID}}, {{ALL_TASK_DETAILS}}, etc. */
  jobStartCommand?: string | null;
  /** Tool panels to auto-open when the channel loads (e.g. ['terminal', 'browser', 'files']) */
  startupTools?: string[] | null;
  /** When true, use the system prompt as-is without injecting platform/behavioral rules */
  rawSystemPrompt?: boolean;
  /** @deprecated Mirror of `previewStartups` terminal entries. Will be removed once server paths read `previewStartups`. */
  previewStartCommand?: string | null;
  /**
   * @deprecated Mirror of `previewStartups` terminal entries. Will be removed once server paths read `previewStartups`.
   *
   * Multiple start commands that auto-run in parallel, each in its own terminal tab.
   * When present and non-empty, takes precedence over `previewStartCommand`.
   * Each entry has a stable `id` (uuid) so terminal sessions can be tagged per-command.
   */
  previewStartCommands?: Array<{
    id: string;
    name?: string;
    command: string;
  }> | null;
  /**
   * Unified list of startup processes (browser tabs + terminal tabs) shown in
   * the preview channel. When non-empty, takes precedence over the legacy
   * `previewUrl` / `previewStartCommand` / `previewStartCommands` fields,
   * which are kept populated as a mirror for older server paths.
   */
  previewStartups?: PreviewStartupEntry[] | null;
  /**
   * Optional command run once in a PR-preview worktree before the start
   * commands (e.g. `pnpm install`, `uv sync`). Empty/absent = skipped.
   */
  previewSetupCommand?: string | null;
  /**
   * Basename glob patterns of gitignored files copied from the main checkout
   * into a PR-preview worktree (env inheritance). Default when absent: [".env*"].
   */
  previewCopyGlobs?: string[] | null;
}

export interface AgentRuntimeState {
  channelId: string;
  status: AgentStatus;
  statusSummary?: string | null;
  objective?: string | null;
  result?: string | null;
  error?: string | null;
  currentNode?: string | null;
  currentNodeType?: string | null;
  activeModality?: Modality | null;
  executionType?: ExecutionType | null;
  capabilities?: string[] | null;
  lastSeen?: string | null;
  openclawPort?: number | null;
  openclawPid?: number | null;
  nextCheckAt?: number | null;
  summary?: string | null;
}

/** Unified Channel — replaces both Agent and ChatChannel */
export interface Channel {
  id: string;
  serverId: string;
  name: string;
  description: string | null;
  /** Channel content type: chat, todo, or browser */
  type: AppChannelType;
  enabledFeatures: ChannelFeature[];
  previewUrl: string | null;
  isPrivate: boolean;
  /** The project (category) this channel belongs to */
  projectId: string | null;
  /** @deprecated — use projectId instead */
  categoryId: string | null;
  sortOrder: number;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  updatedAt: string;
  agentConfig: AgentConfig | null;
  agentRuntime: AgentRuntimeState | null;
  todoConfig: TodoChannelConfig | null;
  /** The agent (an AgentEntity id; null = the server's default agent) an agent chat runs on. */
  assistantAgentId: string | null;
  /** The engine's resumable conversation for this room (a claude session id or codex thread id); server-owned. */
  assistantSessionId: string | null;
}

export interface CreateChannelInput {
  name: string;
  serverId: string;
  description?: string;
  /** Channel content type — defaults to 'chat' if omitted */
  type?: AppChannelType;
  enabledFeatures?: ChannelFeature[];
  previewUrl?: string;
  isPrivate?: boolean;
  /** The project (category) to place this channel in */
  projectId?: string;
  /** @deprecated — use projectId instead */
  categoryId?: string;
  agentConfig?: AgentConfig;
  todoConfig?: TodoChannelConfig;
  /** The agent (an AgentEntity id; null = the server's default agent) an agent chat runs on. */
  assistantAgentId?: string | null;
  /** Shortcut: initial objective for agent channels */
  objective?: string;
}

export interface UpdateChannelInput {
  name?: string;
  description?: string | null;
  enabledFeatures?: ChannelFeature[];
  previewUrl?: string | null;
  isPrivate?: boolean;
  /** Move channel to a different project (category) */
  projectId?: string | null;
  /** @deprecated — use projectId instead */
  categoryId?: string | null;
  sortOrder?: number;
  agentConfig?: AgentConfig | null;
  todoConfig?: TodoChannelConfig | null;
  /** The agent (an AgentEntity id; null = the server's default agent) an agent chat runs on. */
  assistantAgentId?: string | null;
}

export interface ChatMessageAttachment {
  type: 'image';
  ref: string;
  mimeType: string;
}

export interface ChatChannelMessage {
  id: string;
  channelId: string;
  userId: string;
  userName: string;
  content: string;
  /**
   * Free-form structured metadata round-tripped from the server. Carries
   * `choiceRequest` + `workflowApproval.token` for destructive-op
   * confirmation prompts (the chat UI renders these as Approve/Reject
   * buttons) and card snapshots. Mirrors the conversation-message metadata
   * contract.
   */
  metadata?: Record<string, unknown> | null;
  agentChannelId?: string | null;
  attachments?: ChatMessageAttachment[] | null;
  createdAt: string;
  editedAt?: string | null;
  deleted?: boolean;
}

// ============================================================================
// Channel Agent Membership
// ============================================================================

export interface ChannelAgentMembership {
  channelId: string;
  agentChannelId: string;
  joinedAt: number;
}

// ============================================================================
// Group Chat Coordinator Types
// ============================================================================

export type CoordinatorAction = 'ignore' | 'respond' | 'todo' | 'work' | 'command' | 'cancel';

export interface CoordinatorAssignment {
  agent: string;
  action: CoordinatorAction;
  task: string | null;
  reason: string | null;
}

// ============================================================================
// Roles & Permissions (Discord-style)
// ============================================================================

export type PermissionFlag =
  | 'administrator'
  | 'view_channel'
  | 'send_messages'
  | 'manage_messages'
  | 'manage_channel'
  | 'mention_everyone'
  | 'pin_messages'
  | 'view_agent'
  | 'interact_agent'
  | 'manage_agent'
  | 'delete_agent'
  | 'manage_category'
  | 'manage_roles'
  // Project permissions (redesign)
  | 'manage_project'
  | 'view_preview'
  | 'view_todos'
  | 'create_todo'
  | 'comment_todo'
  | 'upvote_todo'
  | 'manage_todos'
  // Jobs. A job is always fully its own people's — its owner and whoever started
  // it see it and act on it whatever their roles (RoleService). These two are
  // about everyone ELSE's jobs: open them (conversation, terminals, graph), and
  // act on them. Every member sees every job's row and status either way.
  | 'view_jobs'
  | 'manage_jobs';

export type PermissionSet = Partial<Record<PermissionFlag, boolean>>;

export const DEFAULT_EVERYONE_PERMISSIONS: PermissionSet = {
  administrator: false,
  view_channel: true,
  send_messages: true,
  manage_messages: false,
  manage_channel: false,
  mention_everyone: false,
  pin_messages: false,
  view_agent: false,
  interact_agent: false,
  manage_agent: false,
  delete_agent: false,
  manage_category: false,
  manage_roles: false,
  view_jobs: true,
};

export const ALL_PERMISSIONS: PermissionSet = {
  administrator: true,
  view_channel: true,
  send_messages: true,
  manage_messages: true,
  manage_channel: true,
  mention_everyone: true,
  pin_messages: true,
  view_agent: true,
  interact_agent: true,
  manage_agent: true,
  delete_agent: true,
  manage_category: true,
  manage_roles: true,
  manage_project: true,
  view_preview: true,
  create_todo: true,
  comment_todo: true,
  upvote_todo: true,
  manage_todos: true,
  view_jobs: true,
  manage_jobs: true,
};

export interface ServerRole {
  id: string;
  serverId: string;
  name: string;
  color: string | null;
  position: number;
  permissions: PermissionSet;
  isEveryone: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface UserRoleAssignment {
  id: string;
  serverId: string;
  userId: string;
  roleId: string;
  assignedAt: string;
}

export interface ChannelRoleOverride {
  id: string;
  channelId: string;
  roleId: string;
  allow: PermissionSet;
  deny: PermissionSet;
  createdAt: string;
}

export interface CreateRoleInput {
  name: string;
  color?: string;
  position?: number;
  permissions?: PermissionSet;
}

export interface UpdateRoleInput {
  name?: string;
  color?: string;
  position?: number;
  permissions?: PermissionSet;
}

export interface CategoryRoleOverride {
  id: string;
  categoryId: string;
  roleId: string;
  allow: PermissionSet;
  deny: PermissionSet;
  createdAt: string;
}

export interface AgentRoleOverride {
  id: string;
  agentId: string;
  roleId: string;
  allow: PermissionSet;
  deny: PermissionSet;
  createdAt: string;
}

export interface SetChannelOverrideInput {
  roleId: string;
  allow?: PermissionSet;
  deny?: PermissionSet;
}

export interface SetCategoryOverrideInput {
  roleId: string;
  allow?: PermissionSet;
  deny?: PermissionSet;
}

export interface SetAgentOverrideInput {
  roleId: string;
  allow?: PermissionSet;
  deny?: PermissionSet;
}

export interface ProjectRoleOverride {
  id: string;
  projectId: string;
  roleId: string;
  allow: PermissionSet;
  deny: PermissionSet;
  createdAt: string;
}

export interface SetProjectOverrideInput {
  roleId: string;
  allow?: PermissionSet;
  deny?: PermissionSet;
}

// ============================================================================
// Channel Types (for external messaging integration)
// ============================================================================

export * from './channels.js';
export * from './publicPreviewPort.js';
export * from './remoteBrowser.js';
export * from './workflow.js';
export * from './nodeOutputSchemas.js';
export * from './operator.js';

// ============================================================================
// MCP Server Configuration
// ============================================================================

/**
 * MCP server configuration for an individual server
 */
export interface MCPServerConfig {
  command: string;          // Path to executable or command
  args?: string[];          // Command line arguments
  env?: Record<string, string>; // Environment variables
  cwd?: string;             // Working directory
  enabled?: boolean;        // Whether this server is enabled (default: true)
}

/**
 * MCP servers configuration for an agent
 */
export interface AgentMCPConfig {
  servers: Record<string, MCPServerConfig>;
}

/**
 * Extended agent config with MCP support
 */
export interface AgentConfigWithMCP {
  mcp?: AgentMCPConfig;
  [key: string]: unknown;
}

// ============================================================================
// Cloud API Protocol Types (Desktop ↔ Cloud WebSocket)
// ============================================================================

// Job identifier
export type JobId = string;

// ============================================================================
// Cloud Data Types
// ============================================================================

export interface AgentData {
  id: string;
  name: string;
  description?: string;
  systemPrompt?: string;
  isPublic?: boolean;
  ownerId?: string;
  isSystemDefault?: boolean;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type TaskStatus = 'idle' | 'working' | 'paused' | 'completed' | 'error';

export interface TaskBrowserState {
  currentUrl?: string;
  tabs?: string[];
}

export interface TaskData {
  id: string;
  name: string;
  description?: string;
  agentId: string;
  agentName?: string;
  agentVersionNumber?: number;
  agentVersion?: number;
  agentIsSystemDefault?: boolean;
  status: TaskStatus;
  browserState?: TaskBrowserState;
  lastObjective?: string;
  createdAt: string;
  updatedAt: string;
  lastActiveAt?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens?: number;
  model?: string;
  costCents: number;
}

export type AgentVersionReason = 'manual_update' | 'improvement' | 'publish' | 'import' | 'initial';

export interface AgentVersionData {
  id: string;
  agentId: string;
  versionNumber: number;
  systemPrompt?: string;
  createdById?: string;
  reason: AgentVersionReason;
  notes?: string;
  createdAt: string;
}

export interface Screenshot {
  imageBase64: string;
  url?: string;
  title?: string;
  timestamp?: number;
  width?: number;
  height?: number;
}

// ============================================================================
// Cloud Auth Messages
// ============================================================================

export interface AuthMessage {
  type: 'auth';
  token: string;
  sessionId?: JobId;
}

export interface AuthResultMessage {
  type: 'auth_result';
  success: boolean;
  userId?: string;
  error?: string;
  /** The refusal, when error === 'IP_NOT_ALLOWED' (see networkPolicy.ts). */
  network?: import('./networkPolicy.js').IpNotAllowedBody;
  timestamp: number;
}

// ============================================================================
// Cloud Agent CRUD Messages
// ============================================================================

export interface GetAgentsMessage {
  type: 'get_agents';
  timestamp?: number;
}

export interface CreateAgentMessage {
  type: 'create_agent';
  agentId?: string;
  name: string;
  description?: string;
  systemPrompt?: string;
  isPublic?: boolean;
  timestamp?: number;
}

export interface UpdateAgentMessage {
  type: 'update_agent';
  agentId: string;
  name?: string;
  description?: string;
  systemPrompt?: string;
  isPublic?: boolean;
  timestamp?: number;
}

export interface DeleteAgentMessage {
  type: 'delete_agent';
  agentId: string;
  timestamp?: number;
}

export interface AgentsListMessage {
  type: 'agents_list';
  agents: AgentData[];
  timestamp: number;
}

export interface AgentCreatedMessage {
  type: 'agent_created';
  agent: AgentData;
  timestamp: number;
}

export interface AgentUpdatedMessage {
  type: 'agent_updated';
  agent: AgentData;
  timestamp: number;
}

export interface AgentDeletedMessage {
  type: 'agent_deleted';
  agentId: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

// ============================================================================
// Cloud Task CRUD Messages
// ============================================================================

export interface GetTasksMessage {
  type: 'get_tasks';
  timestamp?: number;
}

export interface CreateTaskMessage {
  type: 'create_task';
  name: string;
  agentId: string;
  description?: string;
  timestamp?: number;
}

export interface UpdateTaskMessage {
  type: 'update_task';
  taskId: string;
  name?: string;
  description?: string;
  status?: TaskStatus;
  browserState?: TaskBrowserState;
  lastObjective?: string;
  timestamp?: number;
}

export interface DeleteTaskMessage {
  type: 'delete_task';
  taskId: string;
  timestamp?: number;
}

export interface GetTaskConversationMessage {
  type: 'get_task_conversation';
  taskId: string;
  timestamp?: number;
}

export interface TasksListMessage {
  type: 'tasks_list';
  tasks: TaskData[];
  timestamp: number;
}

export interface TaskCreatedMessage {
  type: 'task_created';
  task: TaskData;
  timestamp: number;
}

export interface TaskUpdatedMessage {
  type: 'task_updated';
  task: TaskData;
  timestamp: number;
}

export interface TaskDeletedMessage {
  type: 'task_deleted';
  taskId: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface TaskConversationMessage {
  type: 'task_conversation';
  taskId: string;
  conversationId: string | null;
  messages: Array<{
    role: string;
    content: string;
    createdAt: string;
    metadata?: unknown;
  }>;
  timestamp: number;
}

// ============================================================================
// Cloud Organization Messages
// ============================================================================

export interface OrgInfo {
  id: string;
  name: string;
  slug?: string;
  ownerId: string;
  avatarUrl?: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  createdAt: string;
  updatedAt: string;
}

export interface OrgMemberInfo {
  user: { id: string; email: string | null; name: string | null; avatarUrl?: string | null };
  role: 'owner' | 'admin' | 'member' | 'viewer';
  joinedAt: string;
}

export interface PendingInviteInfo {
  token: string;
  orgName: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  expiresAt: string;
}

export interface GetOrgsMessage {
  type: 'get_orgs';
  timestamp?: number;
}

export interface CreateOrgMessage {
  type: 'create_org';
  name: string;
  slug?: string;
  timestamp?: number;
}

export interface UpdateOrgMessage {
  type: 'update_org';
  orgId: string;
  name?: string;
  slug?: string;
  avatarUrl?: string;
  timestamp?: number;
}

export interface DeleteOrgMessage {
  type: 'delete_org';
  orgId: string;
  workspaceName?: string;
  timestamp?: number;
}

export interface GetOrgMembersMessage {
  type: 'get_org_members';
  orgId: string;
  timestamp?: number;
}

export interface InviteOrgMemberMessage {
  type: 'invite_org_member';
  orgId: string;
  email: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  timestamp?: number;
}

export interface RemoveOrgMemberMessage {
  type: 'remove_org_member';
  orgId: string;
  userId: string;
  timestamp?: number;
}

export interface UpdateOrgMemberRoleMessage {
  type: 'update_org_member_role';
  orgId: string;
  userId: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  timestamp?: number;
}

export interface LeaveOrgMessage {
  type: 'leave_org';
  orgId: string;
  timestamp?: number;
}

export interface AcceptOrgInviteMessage {
  type: 'accept_org_invite';
  token: string;
  timestamp?: number;
}

export interface GetPendingInvitesMessage {
  type: 'get_pending_invites';
  timestamp?: number;
}

export interface OrgsListMessage {
  type: 'orgs_list';
  orgs: OrgInfo[];
  timestamp: number;
}

export interface OrgCreatedMessage {
  type: 'org_created';
  org: OrgInfo;
  timestamp: number;
}

export interface OrgUpdatedMessage {
  type: 'org_updated';
  org: OrgInfo;
  timestamp: number;
}

export interface OrgDeletedMessage {
  type: 'org_deleted';
  orgId: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface OrgMembersListMessage {
  type: 'org_members_list';
  orgId: string;
  members: OrgMemberInfo[];
  timestamp: number;
}

export interface OrgInviteSentMessage {
  type: 'org_invite_sent';
  orgId: string;
  email: string;
  expiresAt: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface OrgMemberRemovedMessage {
  type: 'org_member_removed';
  orgId: string;
  userId: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface OrgMemberRoleUpdatedMessage {
  type: 'org_member_role_updated';
  orgId: string;
  userId: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface OrgLeftMessage {
  type: 'org_left';
  orgId: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface OrgInviteAcceptedMessage {
  type: 'org_invite_accepted';
  orgId: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface PendingInvitesListMessage {
  type: 'pending_invites_list';
  invites: PendingInviteInfo[];
  timestamp: number;
}

// ============================================================================
// Cloud Task Sharing Messages
// ============================================================================

export interface ShareTaskWithOrgMessage {
  type: 'share_task_with_org';
  taskId: string;
  orgId: string;
  timestamp?: number;
}

export interface UnshareTaskMessage {
  type: 'unshare_task';
  taskId: string;
  timestamp?: number;
}

export interface GetOrgTasksMessage {
  type: 'get_org_tasks';
  orgId: string;
  timestamp?: number;
}

export interface TaskSharedMessage {
  type: 'task_shared';
  taskId: string;
  orgId: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface TaskUnsharedMessage {
  type: 'task_unshared';
  taskId: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface OrgTasksListMessage {
  type: 'org_tasks_list';
  orgId: string;
  tasks: TaskData[];
  timestamp: number;
}

// ============================================================================
// Cloud Task Streaming Messages (real-time collaboration)
// ============================================================================

export interface SubscribeTaskViewMessage {
  type: 'subscribe_task_view';
  taskId: string;
  timestamp?: number;
}

export interface UnsubscribeTaskViewMessage {
  type: 'unsubscribe_task_view';
  taskId: string;
  timestamp?: number;
}

export interface TaskViewFrameMessage {
  type: 'task_view_frame';
  taskId: string;
  frameType: string;
  data: unknown;
  timestamp?: number;
}

export interface TaskViewSubscribedMessage {
  type: 'task_view_subscribed';
  taskId: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

export interface TaskViewUnsubscribedMessage {
  type: 'task_view_unsubscribed';
  taskId: string;
  timestamp: number;
}

export interface TaskViewFrameRelayMessage {
  type: 'task_view_frame_relay';
  taskId: string;
  frameType: string;
  data: unknown;
  fromUserId: string;
  timestamp: number;
}

// ============================================================================
// Cloud Task File Operation Messages
// ============================================================================

export interface TaskFileRequestMessage {
  type: 'task_file_request';
  taskId: string;
  path: string;
  timestamp?: number;
}

export interface TaskFileResponseMessage {
  type: 'task_file_response';
  taskId: string;
  path: string;
  content?: string;
  error?: string;
  timestamp: number;
}

export interface TaskFileRequestRelayMessage {
  type: 'task_file_request_relay';
  taskId: string;
  path: string;
  requesterId: JobId;
  timestamp: number;
}

export interface TaskFileWriteMessage {
  type: 'task_file_write';
  taskId: string;
  path: string;
  content: string;
  timestamp?: number;
}

export interface TaskFileWriteRelayMessage {
  type: 'task_file_write_relay';
  taskId: string;
  path: string;
  content: string;
  requesterId: JobId;
  timestamp: number;
}

export interface TaskFileWriteResultMessage {
  type: 'task_file_write_result';
  taskId: string;
  path: string;
  success: boolean;
  error?: string;
  timestamp: number;
}

// ============================================================================
// Cloud Task Remote Input Messages
// ============================================================================

export interface TaskRemoteInputMessage {
  type: 'task_remote_input';
  taskId: string;
  input: string;
  timestamp?: number;
}

export interface TaskRemoteInputRelayMessage {
  type: 'task_remote_input_relay';
  taskId: string;
  input: string;
  fromUserId: string;
  fromUserName: string;
  timestamp: number;
}

// ============================================================================
// Cloud Agent Action Messages (legacy)
// ============================================================================

export interface AgentActionMessage {
  type: 'agent_action';
  agentId: string;
  action: { type: string; [key: string]: unknown };
  timestamp?: number;
}

export interface StartAgentMessage {
  type: 'start_agent';
  agentId: string;
  objective: string;
  timestamp?: number;
}

export interface StopAgentMessage {
  type: 'stop_agent';
  agentId: string;
  timestamp?: number;
}

export interface ActionResultMessage {
  type: 'action_result';
  success: boolean;
  error?: string;
  output?: string;
  screenshot?: Screenshot;
  timestamp: number;
}

// ============================================================================
// Cloud WebSocket Union Types
// ============================================================================

export type DesktopToCloudMessage =
  | AuthMessage
  | GetAgentsMessage
  | CreateAgentMessage
  | UpdateAgentMessage
  | DeleteAgentMessage
  | GetTasksMessage
  | CreateTaskMessage
  | UpdateTaskMessage
  | DeleteTaskMessage
  | GetTaskConversationMessage
  | GetOrgsMessage
  | CreateOrgMessage
  | UpdateOrgMessage
  | DeleteOrgMessage
  | GetOrgMembersMessage
  | InviteOrgMemberMessage
  | RemoveOrgMemberMessage
  | UpdateOrgMemberRoleMessage
  | LeaveOrgMessage
  | AcceptOrgInviteMessage
  | GetPendingInvitesMessage
  | ShareTaskWithOrgMessage
  | UnshareTaskMessage
  | GetOrgTasksMessage
  | SubscribeTaskViewMessage
  | UnsubscribeTaskViewMessage
  | TaskViewFrameMessage
  | TaskFileRequestMessage
  | TaskFileWriteMessage
  | TaskRemoteInputMessage
  | AgentActionMessage
  | StartAgentMessage
  | StopAgentMessage
  | { type: 'heartbeat' };

export type CloudToDesktopMessage =
  | AuthResultMessage
  | AgentsListMessage
  | AgentCreatedMessage
  | AgentUpdatedMessage
  | AgentDeletedMessage
  | TasksListMessage
  | TaskCreatedMessage
  | TaskUpdatedMessage
  | TaskDeletedMessage
  | TaskConversationMessage
  | OrgsListMessage
  | OrgCreatedMessage
  | OrgUpdatedMessage
  | OrgDeletedMessage
  | OrgMembersListMessage
  | OrgInviteSentMessage
  | OrgMemberRemovedMessage
  | OrgMemberRoleUpdatedMessage
  | OrgLeftMessage
  | OrgInviteAcceptedMessage
  | PendingInvitesListMessage
  | TaskSharedMessage
  | TaskUnsharedMessage
  | OrgTasksListMessage
  | TaskViewSubscribedMessage
  | TaskViewUnsubscribedMessage
  | TaskViewFrameRelayMessage
  | TaskFileResponseMessage
  | TaskFileRequestRelayMessage
  | TaskFileWriteRelayMessage
  | TaskRemoteInputRelayMessage
  | TaskFileWriteResultMessage
  | ActionResultMessage;

export { normalizeFolderNameInput, slugifyFolderName } from './slug.js';
export { CHAT_TERMINAL_LABEL, NUMBERED_TERMINAL_LABEL_RE, TERMINAL_TITLE_MAX_LENGTH, isReservedChatTerminalLabel, normalizeTerminalTitle, terminalDisplayLabel } from './terminal.js';
export * from './workflowZod.js';
export * from './modifyWorkflow.js';
export * from './nodeIdentity.js';
export * from './chatMentions.js';
export * from './assistantCommand.js';
export * from './assistant.js';
export * from './ticketText.js';
export * from './chatAutomation.js';
export * from './tools/index.js';
export * from './projectSettings.js';
export * from './accountSettings.js';
export * from './dictation.js';
export * from './projectFigures.js';
export * from './claudeAccounts.js';

// ============================================================================
// Notification Platform — wire types
// ============================================================================

/** Every kind of notification the platform emits. The BE's `notifications.event_type` enum mirrors this. */
export type NotificationEventType =
  | 'need_help'
  | 'completed'
  | 'preview_freed'
  | 'preview_taken'
  | 'preview_waiting'
  | 'chat_mention'
  | 'deploy_succeeded'
  | 'deploy_failed'
  | 'marketing_post_scheduled'
  | 'support_agent_down'
  | 'browser_needs_you'
  | 'job_needs_you'
  | 'widget_ticket';

/** Serialised notification as returned by GET /api/notifications and WS push. */
export type NotificationWire = {
  id: string
  /** Recipient user id. Used by server-side WS routing to target a specific
   *  socket; harmless on the client because /api/notifications is scoped by
   *  auth, but client code should still treat the recipient as itself. */
  user_id: string
  server_id: string
  server_name: string
  project_id: string
  project_name: string
  /** Null for events that are not about a task (preview-slot events). */
  task_id: string | null
  /** Subject line of the notification. For task events this is the task's
   *  title; for preview-slot events it is the human-readable event summary
   *  (the column predates non-task notifications, hence the name). */
  task_title: string
  /** Workspace channel the task/job lives in. Used as the deep-link fallback
   *  when there is no running session. Null on test notifications. */
  channel_id: string | null
  /** Workspace job/session the task is bound to. When present the client
   *  deep-links to /server/:server_id/session/:job_id — the actual job, not
   *  the todo's channel. Null when no session exists yet. */
  job_id: string | null
  /** `preview_freed`/`preview_taken`/`preview_waiting` are preview-slot
   *  events (no task): the slot a user watched became free / a user's
   *  running preview was displaced by a teammate's / a teammate started
   *  waiting on the user's running preview. `chat_mention` is a teammate
   *  @mentioning the user in a chat room (`channel_id` names the room).
   *  `deploy_succeeded`/`deploy_failed` report a deploy run reaching a
   *  terminal outcome; they carry neither task nor channel nor job, and
   *  deep-link to `project_id`'s Deploy tab. `marketing_post_scheduled`
   *  announces a post the automated marketer composed and scheduled — the
   *  team's window to edit, reschedule or cancel it before it publishes
   *  itself; it likewise carries no task, channel or job and deep-links to
   *  `project_id`'s Marketing tab. `support_agent_down` says the project's
   *  support agent stopped answering widget chats (once per incident); it
   *  carries no task, channel or job and deep-links to `project_id`'s CRM.
   *  `browser_needs_you` says a job of the user's, working in their own
   *  browser through the remote-browser provider, needs them at a page (a sign-in, a code); it
   *  carries `job_id` and deep-links to that job. `widget_ticket` says
   *  someone filed a ticket through the project's widget (sent to the server's
   *  owner and admins); `task_id` + `channel_id` open that ticket. */
  event_type: NotificationEventType
  read_at: string | null
  archived_at: string | null
  created_at: string
}

/** All notification-related WebSocket messages (BE→client and client→BE). */
export type NotificationWsMessage =
  // BE → client pushes
  | { type: 'notification:new';                  notification: NotificationWire }
  | { type: 'notification:browser-popup';        notification: NotificationWire }
  | { type: 'notification:read';                 id: string; read_at: string }
  | { type: 'notification:archived';             id: string }
  | { type: 'notification:preferences-updated';  preferences: { in_app_enabled: boolean; browser_enabled: boolean; push_enabled: boolean; email_enabled: boolean } }
  | { type: 'notification:mute-updated';         scope_type: 'server' | 'project'; scope_id: string; expires_at: string | null }
  // client → BE commands
  | { type: 'notification:mark-read';            id: string }
  | { type: 'notification:mark-all-read' }
  | { type: 'notification:archive';              id: string }

// ── Repository (git) surface ────────────────────────────────────────────────
export interface RepoStatus {
  isGitRepo: boolean;
  currentBranch: string | null;
  head: string | null;
  /**
   * Whether the repo has any commit. Unlike `head` it survives the masking of a
   * private job's checkout, since it names nothing: how a repo gets linked depends
   * on it whoever is looking. Absent on legacy servers (version skew).
   */
  hasCommits?: boolean;
  /**
   * Whether the project folder is empty (or doesn't exist yet). Lets the GitHub
   * settings picker tell "empty folder → clone" apart from "folder has files but
   * is not a git repo → adopt or replace". Absent on legacy servers (version
   * skew): treat `undefined` as "unknown", never as "has files".
   */
  isEmpty?: boolean;
  /**
   * The GitHub repo this folder's `origin` remote points at, when it has one.
   * Lets the GitHub settings picker offer "Link existing repo" (no clone) on the
   * matching repo — and avoid offering a clone into an already-occupied folder —
   * instead of attempting a clone that would only fail. Absent on legacy servers
   * (version skew); null when the folder has no GitHub origin.
   */
  githubOrigin?: { owner: string; repo: string } | null;
}

export interface RepoCommit {
  sha: string;
  shortSha: string;
  author: string;
  email: string;
  /** Committer name (%cn) — the agent ("Claude") when author is a human. */
  committer: string;
  /** Committer email (%ce). */
  committerEmail: string;
  /** Author time, epoch milliseconds. */
  timestamp: number;
  parents: string[];
  subject: string;
  /**
   * Change stats from `git log --shortstat`. Absent on legacy servers (version
   * skew) and on commits git emits no stat line for (e.g. merge commits).
   */
  stats?: RepoCommitStats;
}

export interface RepoCommitStats {
  filesChanged: number;
  additions: number;
  deletions: number;
}

export interface RepoBranchInfo {
  name: string;
  /** Last-commit (committer) time on this branch, epoch ms. */
  updatedAt: number;
}

export interface RepoBranches {
  current: string | null;
  branches: RepoBranchInfo[];
}

/**
 * Aggregate, branch-level summary shown above a selected branch's commit list:
 * how it diverges from the repo's base branch and who/when it started. Computed
 * from git (not by summing per-commit stats, which double-counts files touched
 * by more than one commit).
 */
export interface RepoBranchSummary {
  /** The branch this summary describes. */
  branch: string;
  /**
   * The base branch the divergence stats are computed against (the repo's
   * default branch, else a detected `master`/`main`). null when this branch IS
   * the base, or no base could be resolved — in that case there is no diff and
   * `stats`/`ahead`/`behind` are omitted/null.
   *
   * Every divergence signal below is measured against what ORIGIN holds for
   * this base (`origin/<baseBranch>`, falling back to the local branch only when
   * no remote-tracking ref exists) — the base GitHub opens PRs against and
   * merges into. The workspace's local base is a mirror that can lag origin
   * (its post-merge fast-forward is refused on a dirty checkout), and measured
   * against it a merged branch would keep reading as unmerged work.
   */
  baseBranch: string | null;
  /** Commits on this branch not on `baseBranch` (as origin holds it). null when there's no base. */
  ahead: number | null;
  /** Commits on `baseBranch` (as origin holds it) not on this branch. null when there's no base. */
  behind: number | null;
  /**
   * Aggregate diff of the whole branch vs its merge-base with `baseBranch`.
   * Absent when there's no base to diff against.
   */
  stats?: RepoCommitStats;
  /** Author of the branch's first unique commit (its "creator"). */
  createdBy: string | null;
  /** Author time of that first commit, epoch ms. */
  createdAt: number | null;
  /** Last-commit (committer) time on the branch, epoch ms. */
  updatedAt: number | null;
  /** Distinct author names contributing to the branch's unique commits. */
  authors: string[];
  /** Whether this branch is the repo's current HEAD. */
  isCurrent: boolean;
  /**
   * Whether every change on this branch is already present in `baseBranch` —
   * i.e. the branch's work has LANDED, by whatever route. Lets the UI reflect
   * "already merged" when a branch was merged outside the in-app Merge button
   * (GitHub UI, `gh`, a cherry-pick that was pushed), where the GitHub PR may
   * still read as "open".
   *
   * Two measurements, because no single one covers both shapes of a merge:
   * a branch still carrying commits of its own (`ahead > 0`) is judged by
   * patch-id equivalence (`git rev-list --cherry-pick`), so a squash/rebase/
   * cherry-pick that gave the work new SHAs still reads as merged; a branch with
   * nothing base lacks (`ahead === 0`) is judged by whether base took it in —
   * see `mergedIntoBaseAt`, the same evidence. The latter is the ordinary
   * "Merge pull request" outcome, and it is NOT true of every 0-ahead branch: a
   * branch cut from base that never committed anything is 0-ahead with nothing
   * ever landed, and reads false.
   *
   * Measured against `origin/<baseBranch>` (see `baseBranch`), so work that only
   * landed in the LOCAL base and was never pushed does not count — GitHub can't
   * see it, and the Merge/Open-PR buttons act through GitHub.
   * null when there's no base to compare against, or this branch IS the base.
   */
  mergedIntoBase: boolean | null;
  /**
   * When the branch's work actually landed in `baseBranch`, epoch ms — the
   * committer time of the base commit that first incorporated the branch tip
   * (the merge commit for a "Merge pull request"/fast-forward merge). This is the
   * authoritative "time of merge" for the UI: unlike a GitHub PR's `merged_at`,
   * it reflects the real land regardless of merge path and stays correct when the
   * branch is re-merged after an earlier PR. null when the branch is not (yet)
   * fully in base, or when its tip is not a literal ancestor of base (a
   * squash/rebase gave the work new SHAs) — callers fall back to the PR's own
   * `merged_at` in that case.
   */
  mergedIntoBaseAt: number | null;
  /**
   * Whether merging this branch into its base would hit a content conflict —
   * computed locally with `git merge-tree` against the freshest base ref
   * available (`origin/<base>` when present, else the local base). Lets the UI
   * explain a failed merge ("this branch conflicts with <base>") and offer to
   * spin up a job to resolve it, instead of GitHub's opaque "not mergeable".
   * Best-effort: only as current as the workspace's last fetch of the base.
   * null when there's no base, this branch IS the base, or it's already merged.
   */
  conflictsWithBase: boolean | null;
}

/**
 * The LEAN subset of {@link RepoBranchSummary} the job/task header actually
 * needs to decide which affordance to show (Merge / Already-merged / New PR /
 * Resolve-conflicts). Deliberately excludes the Git tab's `stats`, `authors`,
 * `createdBy/At`, `updatedAt`, `behind` and `isCurrent`, each of which costs an
 * extra git subprocess per branch — so a header refresh spawns ~4 git calls
 * instead of ~9, and a bulk warm of N branches doesn't melt the workspace.
 *
 * `conflictsWithBase` is `null` when it was NOT computed for this request (the
 * `git merge-tree` probe is the single most expensive op, so callers opt in per
 * branch via `conflictsFor`) as well as when it's genuinely unknown. Callers
 * that need to distinguish "not asked" from "unknown" must track their own ask.
 */
export interface RepoBranchStatus {
  branch: string;
  baseBranch: string | null;
  /** @see RepoBranchSummary.ahead */
  ahead: number | null;
  /** @see RepoBranchSummary.mergedIntoBase */
  mergedIntoBase: boolean | null;
  /** @see RepoBranchSummary.mergedIntoBaseAt */
  mergedIntoBaseAt: number | null;
  /** @see RepoBranchSummary.conflictsWithBase — null when not requested. */
  conflictsWithBase: boolean | null;
}

/** Response of `POST /projects/:id/repo/branch-statuses`. */
export interface RepoBranchStatuses {
  statuses: RepoBranchStatus[];
  /** Branches that could not be resolved (unknown ref, bad name) — not an error. */
  unknown: string[];
}

/**
 * Server → client push: the named branches' git status may have changed, because
 * something the server itself did moved a ref (a PR merged, the local base was
 * synced, a worktree/branch was created or deleted, a PR was linked or closed).
 *
 * This is an INVALIDATION, not a value: recomputing status for every branch on
 * every ref move would do git work for branches nobody is looking at. The client
 * marks what it tracks as stale and revalidates it in the background, so the user
 * keeps seeing the last-known status rather than a loading flash.
 *
 * `branches: null` means "everything in this project" — the correct semantic when
 * the BASE branch moved (a merge, a base-sync), since every branch's ahead-count
 * and merged-ness is measured against that base.
 *
 * Note this cannot cover ref moves the server never observes — most importantly a
 * coding agent committing/pushing inside its worktree, which changes `ahead`. The
 * client's focus/poll revalidation remains the backstop for those.
 */
export interface BranchStatusInvalidatedPayload {
  projectId: string;
  branches: string[] | null;
}

/**
 * Whether a task branch's work is ready to become a pull request, measured from
 * the workspace's OWN git (not GitHub). Lets the "Open PR" flow tell the user
 * precisely why a PR can't be opened yet and offer to commit + push the work in
 * one click, instead of failing with GitHub's opaque "no commits" message.
 *
 * The classification answers "what stands between this branch and a PR?", so it
 * is ordered by what BLOCKS the PR — not by how dirty the worktree looks. A PR
 * is made of the commits the remote holds, so a pushed branch stays `pushed`
 * even with a dirty tree (base = the repo's resolved default branch):
 *  - `pushed`      — the remote branch already contains every commit ahead of
 *                    base. A PR should be openable directly; if it still isn't,
 *                    the reason is on GitHub's side (e.g. already merged). Wins
 *                    over `uncommitted`: incidental local edits (runtime lock
 *                    files, agent scratch, editor artifacts) are NOT part of the
 *                    PR and must not force a commit the user didn't ask for.
 *  - `uncommitted` — the working tree has changes that aren't committed AND the
 *                    remote has no PR-able commits yet, so the tree is (part of)
 *                    the work. Opening a PR needs a commit, then a push.
 *  - `unpushed`    — clean tree, commits exist ahead of base, but the remote
 *                    branch is missing or behind. Opening a PR needs a push.
 *  - `empty`       — clean working tree AND no commits ahead of base. The agent
 *                    hasn't produced any committed work yet; there is nothing to
 *                    open a PR for.
 */
export interface BranchWorkState {
  /** The task branch this state describes (the worktree's current HEAD branch). */
  branch: string;
  /** Count of uncommitted working-tree entries (staged + unstaged + untracked). */
  uncommittedFiles: number;
  /** Commits on HEAD not yet in the base branch (independent of push state). */
  aheadOfBase: number;
  /** True when the remote branch (`origin/<branch>`) exists and contains HEAD. */
  pushedUpToDate: boolean;
  /** One-word summary the UI keys off; see interface docs for the meanings. */
  classification: 'empty' | 'uncommitted' | 'unpushed' | 'pushed';
}

/**
 * How much NEW work a resumed session has produced in its worktree, measured
 * against the point the branch's previous round ended at.
 *
 * "Ahead of base" cannot answer that question. A branch whose PR merged is
 * either contained in base (merge commit — nothing is ahead, however hard the
 * agent is working) or permanently ahead of it (squash merge — its whole first
 * round reads as new work forever). Both are wrong in opposite directions.
 *
 * The anchor instead is the branch's own last published tip — `origin/<branch>`
 * when the remote holds the branch, else local `HEAD`. That commit is exactly
 * what the previous round shipped, under either merge strategy, so everything
 * measured from it is what happened AFTER the ticket finished: new local
 * commits, edits to tracked files, and new untracked files.
 *
 * Recording `anchorSha` alongside the counts is what makes a reopen reversible.
 * A ticket demoted out of a shipping status stores the anchor it was demoted
 * at; if the round later evaporates (the edits are thrown away and the anchor
 * has not moved) the shipping status can be restored, because nothing about
 * the published code ever changed.
 */
export interface ResumedRoundWork {
  /** The worktree's current HEAD branch. */
  branch: string;
  /** The commit the previous round ended at: `origin/<branch>`, else `HEAD`. */
  anchorSha: string;
  /** Commits on HEAD that the anchor does not contain (committed, not pushed). */
  commitsAhead: number;
  /** Files differing between the anchor and the working tree, runtime state excluded. */
  changedFiles: number;
  /**
   * Lines added + removed across those files. Binary files contribute to
   * `changedFiles` but not here — git cannot count their lines, and an agent
   * dropping a screenshot into the worktree is not a round of work.
   */
  changedLines: number;
}

/**
 * The task a managed worktree was provisioned for, resolved via the job that
 * created the worktree (job.gitBranch → job.todoId → canonical task). Absent
 * when no job/task can be matched (e.g. an orphaned worktree).
 */
/**
 * Why a job's worktree was (or could not be) removed when its session ended.
 * Ending a session never removes a worktree on its own — this reports the
 * outcome of an explicit opt-in, which the server only honours when the
 * branch's work has landed and the tree holds no uncommitted or untracked
 * files. Git-ignored files (`.env` and the like) are NOT protected: git treats
 * them as expendable, and removal discards them.
 */
export type WorktreeCleanupReason =
  /** Every change the branch introduced is already present in the base branch. */
  | 'merged'
  /** The branch carries no commits over base — nothing to lose. */
  | 'no_commits'
  /** The working tree holds modified or untracked files. */
  | 'uncommitted'
  /** The branch has commits the base branch does not have. */
  | 'unmerged'
  /** The job has no worktree on disk (or its recorded path is not a linked worktree of the repo). */
  | 'no_worktree'
  /** The project has no checkout the worktree could be removed from. */
  | 'no_repo'
  /** The worktree has the project's base branch checked out — never removable this way. */
  | 'base_branch'
  /** Another live job is still working in this worktree. */
  | 'in_use'
  /** The session's own teardown reported failures, so a process may still hold the tree. */
  | 'teardown_failed'
  /** Git could not answer for this branch — never to be read as permission. */
  | 'unknown';

/**
 * Response of `GET /jobs/:id/worktree-cleanup` — is removal safe right now?
 * "Safe" means the branch's work has landed, no other live job shares the
 * tree, and it holds nothing uncommitted or untracked. Git-ignored files are
 * discarded regardless; the UI says so.
 */
export interface WorktreeCleanupVerdict {
  safe: boolean;
  reason: WorktreeCleanupReason;
  branch: string | null;
  /**
   * Not safe, but the ONLY objection is the job's own work — commits not in the
   * base branch (`unmerged`) or uncommitted changes (`uncommitted`). The user
   * may still choose to throw that work away (`discardWork` on close/delete).
   * Never set for a tree another job is in, the base branch, or an unknown
   * verdict: those are not the user's work to discard. Absent from servers
   * that predate it — read as false.
   */
  discardable: boolean;
}

/** What a requested cleanup actually did, reported by `POST /jobs/:id/close`. */
export interface WorktreeCleanupResult {
  deleted: boolean;
  reason: WorktreeCleanupReason;
  branch: string | null;
}

export interface RepoWorktreeTask {
  /**
   * The LOCAL todo id (not the canonical task id) — this is what the Todo tab
   * deep-links on via `?todo=<id>`, so the client can navigate straight to it.
   */
  id: string;
  title: string;
  /** Channel the task lives in — the client routes through it to open the task. */
  channelId: string;
}

export interface RepoWorktree {
  /** Branch checked out in this worktree (e.g. `ticket-1a2b3c4d`). */
  branch: string;
  /** Absolute path of the worktree on the workspace server. */
  worktreePath: string;
  /** HEAD commit sha of the worktree. */
  headCommit: string;
  /** The task this worktree was provisioned for, when one can be resolved. */
  task: RepoWorktreeTask | null;
  /**
   * Disk actually attributable to this worktree, in bytes: the summed apparent
   * size of files unique to it (hard-link count 1). This is the space deleting
   * the worktree would reclaim. Dependencies installed by pnpm are hard links
   * into a shared global store, so they're excluded here — they cost real disk
   * once, not once per worktree, and deleting a worktree does not free them.
   *
   * Measuring this means walking every file in the checkout, so the listing
   * NEVER waits on it: the server answers with its last measurement (which may
   * be a few minutes stale) and measures again in the background. null when it
   * has never been measured — see {@link sizePending} — or couldn't be.
   */
  sizeBytes: number | null;
  /**
   * True while the server is (re)measuring this worktree's size. The result
   * arrives as a `worktree-metrics:updated` push carrying the same fields, so a
   * `null` {@link sizeBytes} with this set is "measuring…", not "unknown".
   */
  sizePending: boolean;
  /**
   * When the worktree was created on disk (ms epoch), from the birth/ctime of its
   * `.git` pointer file (written once at `git worktree add`). null when unknown.
   */
  createdAt: number | null;
  /**
   * When the worktree's branch was last committed to (ms epoch, HEAD commit time)
   * — its "last updated" time, distinct from {@link createdAt}. null when unknown.
   */
  updatedAt: number | null;
  /**
   * Whether every change on this worktree's branch is already present in the base
   * branch — INCLUDING via squash/rebase/cherry-pick that gave the work new SHAs,
   * and including a plain merge commit that left the branch 0-ahead. Same
   * semantics as {@link RepoBranchSummary.mergedIntoBase}, measured here against
   * the LOCAL base ref the worktree holds. null when there's no resolvable base
   * or it couldn't be computed.
   */
  mergedIntoBase: boolean | null;
  /** Commits this worktree's branch is ahead of the base branch. null when unknown. */
  aheadOfBase: number | null;
  /**
   * True while the server is (re)computing {@link mergedIntoBase} /
   * {@link aheadOfBase} — either tip moved since they were last computed. Like
   * the size, the listing never waits on this: the previous answer (if any) is
   * served meanwhile and the fresh one arrives as a `worktree-metrics:updated`
   * push.
   */
  divergencePending: boolean;
}

export interface RepoWorktrees {
  worktrees: RepoWorktree[];
}

/**
 * Pushed (on the `jobs` channel) when the server finishes a background
 * measurement for one worktree: a size walk or a base-divergence computation.
 * Carries that worktree's COMPLETE current metrics — every field a client would
 * otherwise read from {@link RepoWorktree} — so a receiver simply overwrites
 * those fields on the matching row (by `worktreePath`); it never has to merge
 * partial state or refetch the list. The `*Pending` flags say whether further
 * pushes for this worktree are still to come.
 */
export interface WorktreeMetricsUpdatedPayload {
  projectId: string;
  worktreePath: string;
  sizeBytes: number | null;
  sizePending: boolean;
  mergedIntoBase: boolean | null;
  aheadOfBase: number | null;
  divergencePending: boolean;
}

/** Request body for bulk-deleting managed worktrees by branch. */
export interface RepoWorktreeDeleteRequest {
  /** Branches whose worktrees should be removed (each must be a listed, managed worktree). */
  branches: string[];
}

/** Outcome of a bulk worktree delete: which branches were removed, which failed. */
export interface RepoWorktreeDeleteResult {
  /** Branches whose worktree + local branch were successfully removed. */
  deleted: string[];
  /** Branches that could not be removed, each with the reason. */
  failed: Array<{ branch: string; error: string }>;
}

export interface RepoFileStat {
  path: string;
  /** null for binary files (git reports "-"). */
  added: number | null;
  deleted: number | null;
}

/** One entry of a repository directory listing at a ref. */
export interface RepoTreeEntry {
  /** Basename, as shown in a file tree. */
  name: string;
  /** Path from the repository root. */
  path: string;
  type: 'dir' | 'file';
  /** Blob size in bytes; null for directories. */
  size: number | null;
}

/**
 * One directory of the repository, read at a revision — the model behind
 * browsing a branch's code rather than a diff of it.
 */
export interface RepoTree {
  /** The ref as requested (e.g. `main`). */
  ref: string;
  /** The commit `ref` resolved to. Entries are the state AT this commit. */
  sha: string;
  /** Directory listed; '' is the repository root. */
  path: string;
  /** Directories first, then files, each A→Z. */
  entries: RepoTreeEntry[];
}

/**
 * Every file path in the repository at a revision — one cheap call that backs
 * "go to file" across the whole tree, which per-directory listings can't do
 * without walking everything.
 */
export interface RepoPaths {
  /** The ref as requested. */
  ref: string;
  /** The commit `ref` resolved to. */
  sha: string;
  /** File paths from the repository root, A→Z. Directories are not listed. */
  paths: string[];
  /** The repository has more files than the cap; `paths` is a prefix. */
  truncated: boolean;
}

/** A single file's contents at a revision. */
export interface RepoBlob {
  /** The ref as requested. */
  ref: string;
  /** The commit `ref` resolved to. */
  sha: string;
  /** Path from the repository root. */
  path: string;
  /** UTF-8 text. Empty when {@link isBinary} or {@link tooLarge}. */
  content: string;
  /** Size of the blob in bytes. */
  size: number;
  /** The blob holds NUL bytes — there is no text to review. */
  isBinary: boolean;
  /** The blob exceeded the read cap; `content` is empty rather than partial. */
  tooLarge: boolean;
}

export interface RepoCommitDiff {
  sha: string;
  files: RepoFileStat[];
  /** Raw unified diff text (git show), header stripped. */
  patch: string;
}

export interface RepoPullRequest {
  number: number;
  title: string;
  state: 'open' | 'closed' | 'merged';
  isDraft: boolean;
  author: string;
  headRef: string;
  /**
   * The commit at the head of the PR, as GitHub sees it — the authoritative
   * answer to "what would an audit of this PR actually review?". Preferred over
   * anything derived from the workspace's local refs, which go stale the moment
   * a commit is pushed to the branch from anywhere else (a GitHub web edit,
   * another machine, another workspace).
   * Optional: absent when talking to a cloud API older than this field.
   */
  headSha?: string | null;
  /**
   * The repository the head branch lives in (`owner/name`), as GitHub reports
   * it; null when that repository was deleted. A PR from a fork names the fork
   * here, so a caller that must only ever act on the project's own branch
   * can tell. Populated only by the single-PR fetch;
   * absent from lists and from a cloud API older than this field.
   */
  headRepo?: string | null;
  /**
   * Set by the workspace server from its in-flight merge registry, so a client
   * that reloads mid-merge paints the busy state without an extra request.
   * `undefined` = this source doesn't report it (e.g. the BE's cross-server PR
   * listings) and callers must treat that as NO INFORMATION, not as "nobody is
   * merging". `null` = reported, and nobody is merging.
   */
  mergeInFlight?: PrMergeInFlight | null;
  baseRef: string;
  url: string;
  /**
   * The pull request's description — the markdown body GitHub renders as the
   * opening comment of the Conversation tab.
   *
   * Populated ONLY by the single-PR fetch (`GET .../github/pulls/:number`),
   * never by the list: the list crawls the repository's entire PR history 50 at
   * a time, and bodies (templates, checklists, pasted logs) would multiply that
   * payload for data no list row renders. So `undefined` means "not fetched
   * here", while `null` means "GitHub has no description for this PR".
   */
  body?: string | null;
  /** ISO timestamp the PR was merged (null unless `state === 'merged'`). */
  mergedAt?: string | null;
  /** ISO timestamp the PR was closed without merging (null unless `state === 'closed'`). */
  closedAt?: string | null;
}

/**
 * What happened to the workspace's LOCAL base-branch checkout after a PR was
 * merged on GitHub. The UI "Merge" button merges purely via GitHub's API, which
 * leaves the server's local checkout stale; this records the best-effort,
 * never-destructive attempt to bring the local base branch up to the freshly
 * merged origin tip — a fast-forward and nothing else.
 *
 * - `fast_forwarded`        — local base advanced to the merged origin tip.
 * - `already_current`       — local base was already at the origin tip.
 * - `dirty`                 — base is checked out here with uncommitted changes;
 *                             left untouched (only the remote ref was fetched).
 * - `checked_out_elsewhere` — base is checked out in another worktree, so its
 *                             pointer couldn't be moved safely; left untouched.
 * - `diverged`              — local base has commits not on origin (non-fast-
 *                             forward); left untouched to avoid a forced move.
 * - `no_local_base`         — no local base branch to update (fetched only).
 * - `not_a_repo`            — the project folder isn't a git checkout.
 * - `fetch_failed`          — `git fetch` itself failed (offline / no origin).
 * - `deferred_for_deploy`   — fetched, but a deploy is running in this checkout;
 *                             the fast-forward waits for it to end, and is then
 *                             reported as its own outcome.
 */
export type BaseBranchSyncOutcome =
  | 'fast_forwarded'
  | 'already_current'
  | 'dirty'
  | 'checked_out_elsewhere'
  | 'diverged'
  | 'no_local_base'
  | 'not_a_repo'
  | 'fetch_failed'
  /**
   * Git refused the fast-forward for an OPERATIONAL reason that has nothing to do
   * with the user's uncommitted work — a required clean/smudge filter that can't
   * run (Git LFS not installed), a disk error, an in-progress merge/rebase in that
   * checkout. Distinct from `dirty` on purpose: telling someone to "commit or stash
   * your changes" when the real problem is a broken LFS filter sends them chasing a
   * problem they don't have. Carries `error`.
   */
  | 'merge_failed'
  /**
   * A deploy (its tests or its deploy command) is running in this checkout, so
   * the checkout is not moved under it: tests loaded at one commit and app
   * files at another fail for neither commit's reasons. `origin/<base>` WAS
   * fetched. The fast-forward is applied when the last such deploy ends, and
   * that outcome is reported then (`fast_forwarded`, naming the merged
   * branch). Neither a failure nor a landing: nothing for the user to fix, and
   * nothing has reached the checkout yet.
   */
  | 'deferred_for_deploy';

export interface BaseBranchSyncResult {
  /** The base branch the PR merged into (e.g. `main`). */
  baseBranch: string;
  outcome: BaseBranchSyncOutcome;
  /**
   * `dirty` only: the paths that actually blocked the fast-forward — files the
   * merge changes that also carry uncommitted local work. Everything else in the
   * checkout can be dirty without blocking anything, so these are the exact files
   * to commit, stash, or stop generating. Empty/absent when they can't be listed.
   *
   * Filenames are user-controlled data. Never interpolate them into an agent
   * instruction unquoted — see `buildBaseSyncInstruction`.
   */
  blockedPaths?: string[];
  /** `merge_failed` / `fetch_failed`: git's own (sanitized, truncated) reason. */
  error?: string;
  /**
   * `fetch_failed` only: the commit `origin/<base>` still pointed at when the
   * fetch failed (absent if it has no such ref). The refs typically agree with
   * the local base already — against this stale tip — so "local == origin"
   * cannot end this failure. It is over once `origin/<base>` has moved past
   * this commit (a fetch got through) and the local base followed.
   */
  originTip?: string;
  /**
   * `deferred_for_deploy` only: the commit the local base stood at when its
   * move was deferred. When the deferred sync is applied, a base found past
   * it took the merge — even if someone else's pull got there first.
   */
  localTip?: string;
}

/**
 * Broadcast by the workspace after it reconciled a project's LOCAL base branch
 * because the base moved on GitHub WITHOUT going through the UI's Merge button:
 * a push straight to the base branch (an agent told to "merge to main and
 * push", a teammate's laptop, a bot), or a pull request merged on github.com.
 *
 * A UI merge returns its {@link BaseBranchSyncResult} to the client that
 * clicked; these syncs have no such client, so the result is pushed to every
 * viewer instead. What matters most is the failure case — the checkout the
 * project's preview and every new ticket branch are cut from is still stale,
 * and nobody clicked anything that could have told them.
 */
export interface BaseBranchSyncedPayload {
  projectId: string;
  /**
   * What prompted the sync: a push to the base, a PR merged on github.com, or
   * the workspace booting (it is not notified while asleep, so it catches up
   * on every linked base when it starts).
   */
  trigger: 'push' | 'pr_merged' | 'boot';
  sync: BaseBranchSyncResult;
  /**
   * The branch whose merge moved the base (the PR's head), when the move was a
   * pull request. That branch's job is the coder a viewer can hand the fix to
   * ("Sync in a job"); a push or a boot names no branch, so there is nothing to
   * hand it to and the action is not offered.
   */
  branch?: string | null;
  /**
   * Every branch whose merge this failure is holding back from the local
   * base: the owner (`branch`) and any later merge that ran into the same
   * refusal while it stood. Each of those jobs' work is on GitHub but not in
   * the local checkout, so each one's header says so — while the fix stays
   * with the owner. Kept by `foldBaseSyncArrival`; read it through
   * `baseSyncHeldBranches`, which also counts `branch`.
   */
  mergedBranches?: string[];
}

/** Result of merging a PR from the UI: GitHub's verdict plus the best-effort
 *  local base-branch reconciliation (null when sync wasn't attempted). */
export interface MergePullRequestResult {
  merged: boolean;
  message: string;
  baseSync?: BaseBranchSyncResult | null;
}

/**
 * Error `code` of a merge whose outcome GitHub never gave us: the merge call
 * failed on GitHub's side (5xx, e.g. its own 10 s timeout answering 502) or never
 * came back, and re-reading the pull request could not show it merged. Not a
 * refusal — there is nothing in the branch to fix — so clients must not present
 * it as one ("resolve conflicts or required checks").
 */
export const MERGE_UNCONFIRMED_CODE = 'merge_unconfirmed';

/**
 * Pushed by the BE → workspace when a job's branch gets linked to a GitHub PR
 * (the BE owns PR creation), then broadcast to clients as a `pr:linked` WS event
 * so the "PR #N" chip appears live without a page refresh.
 */
export interface PrLinkedPayload {
  projectId: string;
  jobId?: string | null;
  todoId?: string | null;
  /** The PR's head branch (== job.gitBranch). */
  branch: string;
  number: number;
  url: string;
  state: 'open' | 'closed' | 'merged';
  /**
   * Whether the PR is a draft, when the producer knows. The Merge button is
   * locked exactly while a PR is a draft, so consumers apply this over their
   * cached value; absent (a producer that predates the field, or a merge
   * broadcast where it is moot) means "no information", not "not a draft".
   */
  isDraft?: boolean;
  /**
   * On a `merged` push: the workspace fetched the merge into `origin/<base>`
   * and broadcast `branch-status:invalidated` for `projectId` BEFORE this push.
   * A consumer holding a branch status for the project that it has NOT marked
   * stale can therefore trust it was measured after the merge, and keep it in
   * preference to an optimistic "in base" placeholder. Absent (a producer that
   * predates the field — every one of which announced before it fetched — or
   * a merge whose fetch failed or had no linked project to fetch for) means no
   * such guarantee: whatever the consumer holds predates the merge.
   */
  refsFetched?: true;
}

/**
 * Who is merging a pull request right now, per the workspace server that owns
 * it. Attribution is best-effort: `userId`/`userName` are null when the server
 * runs with `authMode: 'none'`, which is an authorized request with no user.
 */
export interface PrMergeInFlight {
  userId: string | null;
  userName: string | null;
  /** epoch ms the merge was claimed. */
  startedAt: number;
}

/** Broadcast when a merge starts (`inFlight` set) or ends (`inFlight` null). */
export interface PrMergeChangePayload {
  projectId: string;
  prNumber: number;
  inFlight: PrMergeInFlight | null;
}

// ── PR preview (live per-PR dev server in the job worktree) ─────────────────

export type PrPreviewStatus = 'preparing' | 'starting' | 'ready' | 'failed' | 'stopped';

/**
 * Why a PR preview ended. Rides the terminal `status: 'stopped'` payload so the
 * UI can explain a teardown instead of silently reverting to idle — in
 * particular `'replaced'`, which is another member taking the workspace's
 * single preview slot.
 */
export type PrPreviewStopReason =
  | 'manual'            // someone pressed Stop
  | 'replaced'          // another branch took the single slot
  | 'restarted'         // the SAME branch was started again (retry of a failure)
  | 'idle'              // 30-min idle reaper
  | 'ttl'               // 4-hour max-lifetime reaper
  | 'pr_closed'         // the PR was merged or closed
  | 'worktree_deleted'; // the job worktree was removed

/**
 * State of the workspace's single PR preview (one at a time per server).
 * Broadcast as a `pr-preview:status` WS event on every transition and
 * returned by `GET /api/projects/:projectId/pr-preview`.
 */
export interface PrPreviewStatePayload {
  projectId: string;
  /**
   * Which checkout holds the slot. Absent on payloads from an older server,
   * which only ever previewed worktrees ⇒ treat absent as 'worktree'.
   */
  occupantKind?: 'main' | 'worktree';
  /** Null for a `main` occupant — the main checkout has no job. */
  jobId: string | null;
  /** The PR head branch (== job.gitBranch) being previewed; null for `main`. */
  branch: string | null;
  status: PrPreviewStatus;
  /** Allocated localhost port; null until allocation succeeds. */
  port: number | null;
  /** Failure detail when status === 'failed'. */
  error: string | null;
  /** Tail of setup-command output, populated when setup failed. */
  logTail: string | null;
  /** PTY sessions running the start commands (live logs in the terminal UI). */
  terminalSessionIds: string[];
  /**
   * Why the preview stopped. Present only when `status === 'stopped'`.
   * Optional so a client built against an older protocol simply ignores it.
   */
  stoppedReason?: PrPreviewStopReason;
  /**
   * Branch that took the slot. Present (non-null) only when
   * `stoppedReason === 'replaced'`.
   */
  replacedByBranch?: string | null;
  /**
   * Project owning {@link replacedByBranch}. The slot spans every project on
   * the workspace and branch names are not unique across them, so the branch
   * alone does not identify the successor.
   */
  replacedByProjectId?: string | null;
  /**
   * Who started this occupant — the authenticated user behind the start
   * request. Null for occupants with no human initiator (the main checkout's
   * boot restore, automation-triggered previews) and absent entirely on
   * payloads from an older server. The slot is team-shared, so "which branch"
   * without "whose" forces teammates to guess who they are about to displace.
   */
  startedByUserId?: string | null;
  /** Display name matching {@link startedByUserId}; null when unknown. */
  startedByName?: string | null;
  /** Epoch ms when this occupant was started. Absent on older servers. */
  startedAt?: number | null;
  /**
   * How many users have a pending "notify me when the slot is free" watch.
   * Workspace-wide (the watched resource is the single worktree capacity).
   * Surfaced so the OCCUPANT can see teammates are waiting on them — the
   * coordination pressure that replaces timer-based teardown. Absent on
   * older servers; null when the watch registry isn't wired.
   */
  watchersCount?: number | null;
  /** WHO is waiting, oldest first — names the queue, not just its size. */
  watchers?: Array<{ userId: string; name: string | null; since: number }> | null;
  /**
   * Epoch ms of the last proxied request served by this preview (the idle
   * reaper's clock). Snapshot at emit time — refreshed by GET, not by a WS
   * event per request. Absent on older servers.
   */
  lastActivityAt?: number | null;
}

// ── Pull-request AI audits ───────────────────────────────────────────────────

/**
 * `fixing` — the user pressed "Fix issues" on a failing audit: the producing
 * job has been reopened and the coder is working the findings. The verdict /
 * summary / issues are retained so the report still shows what is being fixed,
 * and the audit auto-re-runs when the fix job completes.
 */
export type PrAuditStatus = 'running' | 'completed' | 'error' | 'fixing';

/** Why auto-fix stopped on a failing audit (see {@link PrAudit.autoFixStopped}). */
export interface PrAuditAutoFixStop {
  reason: 'round_cap' | 'no_changes';
  /** Fix rounds it ran on this PR before stopping. */
  rounds: number;
  at: number;
}
export type PrAuditVerdict = 'pass' | 'fail';

export interface PrAuditIssue {
  severity: 'critical' | 'major' | 'minor';
  title: string;
  detail: string;
  /** Affected file path, when the issue is localized to one. */
  file?: string | null;
  /** 1-based line number on the NEW side of the diff, when localized. */
  line?: number | null;
}

/**
 * AI review of a pull request, stored one-per-(project, PR number) on the
 * workspace server — re-running an audit replaces the previous result. Runs
 * automatically when an implementation job completes (if the project link has
 * `autoAuditEnabled`) or on demand from the Pull Requests tab.
 */
export interface PrAudit {
  id: string;
  projectId: string;
  prNumber: number;
  status: PrAuditStatus;
  /** Review outcome; null while running or after an error. */
  verdict: PrAuditVerdict | null;
  /** Reviewer's overall assessment (short plain text). */
  summary: string | null;
  issues: PrAuditIssue[];
  /** Failure reason when status === 'error'. */
  error: string | null;
  trigger: 'auto' | 'manual';
  /** Job whose completion triggered an auto audit, when known. */
  jobId: string | null;
  /** PR head branch at audit time. */
  headRef: string | null;
  /**
   * The commit this audit actually reviewed. An audit is a function of a diff,
   * so the head it was taken at is what makes it re-usable or stale: a job that
   * completes without pushing needs no new audit (the stored one still describes
   * the branch), and findings that come back at a head a fix already ran against
   * mean that fix pushed nothing — re-feeding them would change nothing.
   * Optional: null for audits recorded before the head was tracked, and for
   * workspaces whose git head could not be resolved.
   */
  headSha?: string | null;
  model: string | null;
  /**
   * Live PTY session carrying out the review, so an in-progress audit can be
   * WATCHED rather than only waited on.
   *
   * Present only while `status === 'running'` on a coder-CLI engine (claude /
   * codex): those run the review in a real terminal, whereas the API engine is
   * an HTTP call with nothing to show. Its presence is therefore the honest
   * signal for whether the running badge can offer "watch it in a terminal" —
   * do NOT infer that from `model`, which records what produced a verdict and
   * stays set long after the session is gone.
   *
   * The id is process-local to the workspace server and is dropped the moment
   * the audit settles, so a stale one can never point at a recycled session.
   */
  terminalSessionId?: string | null;
  /** Channel the session above belongs to — what a terminal viewer subscribes on. */
  terminalAgentId?: string | null;
  /**
   * Set when auto-fix gave up on THIS failing verdict and handed it to a
   * person: the round cap was reached, or a round pushed nothing. Cleared when
   * the PR is audited again or a fix round starts. Durable (a restart does not
   * forget it), so the job header can say "Auto-fix stopped after 3 rounds"
   * instead of promising a fix that will not come.
   */
  autoFixStopped?: PrAuditAutoFixStop | null;
  createdAt: number;
  updatedAt: number;
}

// --- Preview Boot Diagnostics ---

/** Stage of the preview boot pipeline. */
export type BootStage = 'resolve_branch' | 'worktree' | 'env_copy' | 'setup' | 'start_command' | 'port_probe';

/** Record of one boot stage's execution. */
export interface StageRecord {
  stage: BootStage;
  status: 'running' | 'pass' | 'fail' | 'skipped';
  at: number;
  error?: string | null;
  outputTail?: string | null;
}

/** Report of a complete or in-flight preview boot pipeline. */
export interface PreviewBootReport {
  projectId: string;
  kind: 'baseline' | 'pr';
  startedAt: number;
  finishedAt: number | null;
  ok: boolean | null;
  stages: StageRecord[];
}

/**
 * Explicit "no boot attempted yet" shape returned by
 * `GET /api/projects/:projectId/preview/diagnostics` instead of a 404, so the
 * settings-card client always has something to render. Deliberately a
 * sibling of {@link PreviewBootReport} (not an intersection with it):
 * `kind` there is `'baseline' | 'pr'`, non-nullable, so
 * `PreviewBootReport & { kind: null }` is structurally uninhabited and would
 * force an unsafe cast. Shared by the server route
 * (`server/src/http/routes/preview-diagnostics.ts`) and the client
 * (`client/src/api/previewDiagnosticsApi.ts`) so the wire shape can't drift
 * between them.
 */
export interface EmptyPreviewBootReport {
  projectId: string;
  kind: null;
  startedAt: null;
  finishedAt: null;
  ok: null;
  stages: [];
}

/** The full response shape of the preview diagnostics endpoint. */
export type PreviewDiagnosticsReport = PreviewBootReport | EmptyPreviewBootReport;

// --- Client long-frame diagnostics ---

/**
 * One script's share of a long animation frame, as Chrome's Long Animation
 * Frames API attributes it (`PerformanceScriptTiming`): what invoked it, where
 * it lives, and how much of its time was forced style/layout.
 */
export interface ClientLongFrameScript {
  /** e.g. `HTMLLIElement.ondragover`, `Window.requestAnimationFrame`, `WebSocket.onmessage`. */
  invoker: string;
  invokerType: string;
  sourceURL: string;
  sourceFunctionName: string;
  sourceCharPosition: number;
  /** ms */
  duration: number;
  /** ms spent in synchronous style/layout the script forced (`getBoundingClientRect` and kin). */
  forcedStyleAndLayoutDuration: number;
  /** ms the script sat in a synchronous pause (alert, sync XHR). */
  pauseDuration: number;
}

/** A pointer drag that was in flight, or had just landed, when the frame stalled. */
export interface ClientLongFrameDragContext {
  phase: 'dragging' | 'dropped';
  /** The drag source element, summarised (`li.cursor-grab "evaluate agent chat…"`). */
  source: string;
  /** ms from `dragstart` to the start of the long frame. */
  sinceStartMs: number;
}

/**
 * A main-thread stall the client observed — one animation frame that ran far
 * past budget — reported to the workspace server so the cause of a "the client
 * froze" can be read from `GET /api/logs?category=browser` instead of
 * reconstructed from memory. Fields mirror `PerformanceLongAnimationFrameTiming`;
 * times are ms, offsets are relative to the frame's start.
 */
export interface ClientLongFrameReport {
  /** Total frame duration. */
  duration: number;
  /** Duration beyond the 50 ms budget that blocked input. */
  blockingDuration: number;
  /** When rendering began, relative to frame start; null when the frame never rendered. */
  renderStartOffset: number | null;
  /** When style/layout began, relative to frame start; null when it never ran. */
  styleAndLayoutStartOffset: number | null;
  /** When the first UI event of the frame was queued, relative to frame start; null when none. */
  firstUIEventOffset: number | null;
  /** The frame's scripts, longest first, capped. */
  scripts: ClientLongFrameScript[];
  drag: ClientLongFrameDragContext | null;
  /** `location.pathname` when the frame stalled. */
  route: string;
  userAgent: string;
  /** Epoch ms when the frame started. */
  at: number;
}

/**
 * The main thread stopped answering its watchdog. Observed from a worker
 * thread while the hang is happening, so it reaches the log even when the
 * page never recovers — a long-frame report needs the frame to end, and a
 * tab the user kills never ends one. `hung` is sent once the silence passes
 * the threshold; `recovered` follows the main thread's next heartbeat, with
 * the whole gap. Neither names a script: that is what the long-frame report
 * of the same stall is for, when there is one.
 */
export interface ClientMainThreadHangReport {
  phase: 'hung' | 'recovered';
  /** ms the main thread has been (`hung`) or was (`recovered`) silent. */
  unresponsiveMs: number;
  /** The pointer drag in flight, or just landed, at the last heartbeat. */
  drag: ClientLongFrameDragContext | null;
  /** `location.pathname` at the last heartbeat. */
  route: string;
  userAgent: string;
  /** Epoch ms of the last heartbeat — when the main thread was last known alive. */
  lastAliveAt: number;
}

/** What the client posts to `POST /api/logs/client`. */
export type ClientDiagnosticReport =
  | { kind: 'long-frame'; report: ClientLongFrameReport }
  | { kind: 'main-thread-hang'; report: ClientMainThreadHangReport };
export * from './baseSync.js';
export * from './autoDeploy.js';
export * from './deployEnvironment.js';
export * from './autoFixTests.js';
export * from './deployFixBrief.js';
export * from './deployFixLoop.js';
export * from './queuedDeploy.js';
export * from './deployAudits.js';
export * from './deployAuditFix.js';
export * from './contentDisposition.js';
export * from './codex.js';
export * from './storage.js';
export * from './formDrafts.js';
export * from './conversationOutline.js';
export * from './claudeGoal.js';
export * from './networkPolicy.js';
export * from './claudeToolPhrase.js';
export * from './desktopLink.js';
