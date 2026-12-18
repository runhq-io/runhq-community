/**
 * Browser jobs: jobs that drive a member's own browser.
 *
 * A member starts a job with "Use my browser": it may drive their own browser, signed in to their sites. It is an
 * ordinary TEAM job to READ — every member of the workspace may see its chat, conversation, terminal output, steps and
 * screenshots (never its live screen: RemoteBrowserService) — but only the member who started it may ACT on it: send
 * it messages, type into its terminal, press Done, reassign it, delete it, or any other write. Everyone else is refused
 * (teammates, owners and administrators, RunHQ's own automations, the assistant acting for someone else), and every
 * refused attempt is reported once, from here (onRefused), so whichever door it came through it reaches the job's
 * steps and its member. Stopping it, or ending its session, is the safe direction: any member with the rights may.
 *
 * Kept in `job_privacy`: the member a job belongs to never changes (unlike `jobs.owner_user_id`, which any member may
 * reassign); `team_visible_at` is when the team could read it (from its creation, for every job made since browser
 * jobs became the team's; migration 24 opened the ones made before). Held in memory too, by every id a job's content
 * is reached by: the job, its channel (which is also the "agent" id its terminals and coder sessions are keyed by)
 * and its terminal sessions, so the checks on every request and every broadcast are a map lookup.
 *
 * The checks themselves live where every path already passes: RoleService (another member's browser job grants only
 * what reading needs, before an owner's or administrator's bypass), the WebSocket server (its broadcasts, and the
 * read-only frames), the deny-by-default guards and the /jobs/:id routes (reads: canSee; stopping: canStop; anything
 * else: canAct). This class only knows who holds what, and is the one place a refusal to act is decided and reported.
 */
import type { Database } from 'better-sqlite3';
import type { Job } from '@runhq/server-protocol';

export type PrivacyReason = 'browser';

export class JobPrivacyError extends Error {
  readonly status = 403;
  constructor(message = 'This job uses a teammate’s own browser, so only they can instruct it.') {
    super(message);
    this.name = 'JobPrivacyError';
  }
}

/**
 * What someone tried to do to a browser job that is not theirs to instruct (the refusal's record names it). `act` is
 * any other write (rename, pin, archive, a pull request, its files or branch…).
 */
export type JobActAttempt = 'message' | 'terminal' | 'takeover' | 'done' | 'reassign' | 'delete' | 'act';

/** A refused attempt to act on a browser job: whose job, who tried (null: RunHQ itself), what. */
export interface RefusedAct {
  jobId: string;
  memberId: string;
  actorId: string | null;
  attempt: JobActAttempt;
}

/**
 * What every "act on a job" entry point asks (a message to its coder, opening its pull request…), whoever calls it:
 * a route, the assistant, an automation, RunHQ's own follow-ups. `userId` null is RunHQ itself, which acts on no
 * browser job: its follow-ups carry text a teammate controls (CI output, review findings, merged code). `attempt`:
 * this is a real attempt (not a check of what to offer), so a refusal is reported (JobPrivacy.onRefused).
 */
export interface JobActGuard {
  canAct(userId: string | null | undefined, jobId: string, attempt?: JobActAttempt): boolean;
  /** Stopping it or ending its session (the safe direction): any member; RunHQ itself only on a team job. */
  canStop?(userId: string | null | undefined, jobId: string): boolean;
  /** Whether any job is private at all (lets a check that costs a round trip skip it when none is). */
  hasPrivateJobs(): boolean;
  /** Every private job that ever held or published `branch` (JobPrivacy.recordBranch). */
  privateJobsOnBranch?(branch: string | null | undefined): string[];
}

/** What a private job is called for anyone it is not theirs to read (its own name is derived from its command). */
export const REDACTED_JOB_NAME = 'Private browser job';

/** A server without JobPrivacy has no browser job (nothing can have made one): every job is the team's. */
export const NOTHING_PRIVATE: JobActGuard = { canAct: () => true, canStop: () => true, hasPrivateJobs: () => false };

/** What a refused act is told: whose browser it is, and that only they instruct it. */
export const ONLY_ITS_MEMBER = 'This job uses its member’s own browser: only they can instruct it. RunHQ refused, and told them.';

/** Refuses unless `userId` may act on `jobId` (JobActGuard); a refusal of a real attempt is reported. */
export function assertMayActOnJob(guard: JobActGuard, userId: string | null | undefined, jobId: string, attempt: JobActAttempt = 'act'): void {
  if (!guard.canAct(userId, jobId, attempt)) throw new JobPrivacyError(ONLY_ITS_MEMBER);
}

/** Refuses unless `userId` may stop `jobId` (JobActGuard.canStop; a guard without it: canAct). */
export function assertMayStopJob(guard: JobActGuard, userId: string | null | undefined, jobId: string): void {
  const may = guard.canStop ? guard.canStop(userId, jobId) : guard.canAct(userId, jobId);
  if (!may) throw new JobPrivacyError('Only a member of this workspace can stop this job.');
}

/** How long one actor's refused attempts of one kind on one job are reported once. */
export const REFUSAL_REPORT_WINDOW_MS = 10 * 60_000;

/**
 * What a private job's terminals run, fixed at its creation (bindChannel). Every terminal of the job (opened by its
 * member, reconciled, reinitialized) runs this and nothing else: never the channel's `agentConfig` or the project's
 * tab and preview commands, which teammates can edit afterwards and would then run inside the member's private job.
 */
export interface PrivateLaunch {
  /** The project the job was created in (a channel's `projectId` is any manager's to change). */
  projectId: string | null;
  startupTools: string[];
  startingCommand: string | null;
  jobStartCommand: string | null;
  startingFolder: string | null;
}

/** A private job created before launches were snapshotted runs nothing it was not started with: no command at all. */
const NO_LAUNCH: Omit<PrivateLaunch, 'projectId'> = { startupTools: ['terminal'], startingCommand: null, jobStartCommand: null, startingFolder: null };

/**
 * Refuses unless `userId` may act on every job that holds or ever held `branch`: the private jobs that ever had it
 * (durable, JobPrivacy.recordBranch) and `holders`, the jobs on it now (every one, not the newest only). An unknown
 * branch (null) refuses while any job is private: what cannot be told apart is not acted on.
 */
export function assertMayActOnBranch(guard: JobActGuard, userId: string | null | undefined, branch: string | null | undefined, holders: Iterable<string> = []): void {
  if (!guard.hasPrivateJobs()) return;
  if (!branch) throw new JobPrivacyError('This pull request’s branch could not be read, so it cannot be told apart from a teammate’s browser job.');
  const jobs = new Set<string>([...(guard.privateJobsOnBranch?.(branch) ?? []), ...holders]);
  for (const jobId of jobs) assertMayActOnJob(guard, userId, jobId, 'act');
}

export interface PrivacyLookups {
  /** A job's channel id (its "agent" id), when it has one. */
  channelOf(jobId: string): string | null;
  /** The job a terminal session belongs to (by its id), if any. */
  jobOfTerminal(sessionId: string): string | null;
  /** The job behind a channel / agent id, if any. */
  jobOfChannel(channelId: string): string | null;
  /** The channel a chat message was posted in (its id is the message's), if it exists. */
  channelOfMessage?(messageId: string): string | null;
  /** A job's terminal session ids (unguessable tokens of its content, for a scan of free text). */
  terminalsOfJob?(jobId: string): string[];
}

/**
 * The only places a WebSocket message may name a private job to a teammate who may not read it (JobPrivacy
 * .filterMessage). By message type, then path (`[]` for any array element): 'keep' the reference — it says no more
 * than the job's redacted record does (that it exists) — or 'clear' it (null). Everywhere else, the message is refused.
 */
const PUBLIC_REFERENCES: Readonly<Record<string, Readonly<Record<string, 'keep' | 'clear'>>>> = {
  // That a job is gone, or closed, tells nothing of it, and every list must drop it.
  'job:deleted': { jobId: 'keep' },
  'job:closed': { jobId: 'keep' },
  // The task a private job works is the team's: it names its job (whose record is redacted wherever it is carried).
  'todo:created': { 'todo.jobId': 'keep' },
  'todo:updated': { 'todo.jobId': 'keep' },
  'todo:upvoted': { 'todo.jobId': 'keep' },
  'todo:assigned': { 'todo.jobId': 'keep' },
  // Who is online stays everyone's; what a member is looking at, when it is their private job, is not.
  'presence:update': { 'users.[].focusedJobId': 'clear', 'users.[].focusedChannelId': 'clear' },
};

/** Keys whose value is an id by contract: worth asking the store about when the in-memory index has not seen it. */
const ID_KEYS = new Set(['jobId', 'agentId', 'channelId', 'instanceId', 'sessionId', 'agentChannelId']);

interface MessageRef {
  jobId: string;
  /** Where in the message (array indexes as numbers). */
  at: (string | number)[];
  policy: 'keep' | 'clear' | null;
  /** Set when the reference is a record of the job itself. */
  record?: Job;
}

/** `root` with the value at `at` replaced, copying only the objects on the way (the rest is shared). */
function replaceAt(root: unknown, at: (string | number)[], value: unknown): unknown {
  if (at.length === 0) return value;
  const [head, ...rest] = at;
  if (Array.isArray(root)) {
    const copy = root.slice();
    copy[head as number] = replaceAt(root[head as number], rest, value);
    return copy;
  }
  const obj = (root ?? {}) as Record<string, unknown>;
  return { ...obj, [head]: replaceAt(obj[head as string], rest, value) };
}

export class JobPrivacy {
  /** job id → the member it belongs to. */
  private readonly jobs = new Map<string, string>();
  /** Browser jobs the team may read (every one made since they became the team's; migration 24 opened the rest). */
  private readonly teamVisible = new Set<string>();
  /** channel / agent id → job id, for private jobs. */
  private readonly channels = new Map<string, string>();
  private lookups: PrivacyLookups | null = null;
  private readonly listeners = new Set<(jobId: string, userId: string) => void>();
  /** What each outgoing message names (one walk per message, however many sockets it is sent to). */
  private readonly scanned = new WeakMap<object, MessageRef[]>();
  /** job id → its launch snapshot (bindChannel). */
  private readonly launches = new Map<string, PrivateLaunch>();
  private readonly refusalListeners = new Set<(refused: RefusedAct) => void>();
  /** `job\0actor\0attempt` → when it was last reported (REFUSAL_REPORT_WINDOW_MS). */
  private readonly reported = new Map<string, number>();
  private readonly now: () => number;

  constructor(
    private readonly sqlite: Database,
    opts: { now?: () => number } = {},
  ) {
    this.now = opts.now ?? Date.now;
    const rows = this.sqlite.prepare('SELECT job_id, user_id, team_visible_at, channel_id, launch_json FROM job_privacy').all() as { job_id: string; user_id: string; team_visible_at: number | null; channel_id: string | null; launch_json: string | null }[];
    for (const r of rows) {
      this.jobs.set(r.job_id, r.user_id);
      if (r.team_visible_at !== null) this.teamVisible.add(r.job_id);
      if (r.channel_id) this.channels.set(r.channel_id, r.job_id);
      if (r.launch_json) {
        try {
          this.launches.set(r.job_id, JSON.parse(r.launch_json) as PrivateLaunch);
        } catch {
          // An unreadable snapshot runs nothing (launchOf falls back to NO_LAUNCH).
        }
      }
    }
  }

  /** How ids are joined (the job service and terminal manager exist after this does). */
  attach(lookups: PrivacyLookups): void {
    this.lookups = lookups;
    for (const jobId of this.jobs.keys()) this.indexChannel(jobId);
  }

  /** Called when a job becomes a browser job (the job lists and open views must hear of it). */
  onChange(fn: (jobId: string, userId: string) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * Called with every refused attempt to act on a browser job (canAct with an `attempt`), at most once per job, actor
   * and kind of attempt in REFUSAL_REPORT_WINDOW_MS (a teammate's keystrokes are one attempt, not hundreds).
   */
  onRefused(fn: (refused: RefusedAct) => void): () => void {
    this.refusalListeners.add(fn);
    return () => this.refusalListeners.delete(fn);
  }

  /**
   * The job is `userId`'s browser job from now on: the team reads it, only they act on it. Idempotent for the same
   * member; refused for another (a job is never handed from one member to another).
   */
  makePrivate(jobId: string, userId: string, reason: PrivacyReason): void {
    const held = this.jobs.get(jobId);
    if (held === userId) return;
    if (held) throw new JobPrivacyError('This job already belongs to another member.');
    const at = this.now();
    this.sqlite.prepare('INSERT OR IGNORE INTO job_privacy (job_id, user_id, reason, created_at, team_visible_at) VALUES (?, ?, ?, ?, ?)').run(jobId, userId, reason, at, at);
    const stored = this.sqlite.prepare('SELECT user_id, team_visible_at FROM job_privacy WHERE job_id = ?').get(jobId) as { user_id: string; team_visible_at: number | null } | undefined;
    if (stored?.user_id !== userId) throw new JobPrivacyError('This job already belongs to another member.');
    this.jobs.set(jobId, userId);
    if (stored.team_visible_at !== null) this.teamVisible.add(jobId);
    this.indexChannel(jobId);
    for (const fn of this.listeners) fn(jobId, userId);
  }

  /**
   * The private job's channel (its "agent" id), and what its terminals run, recorded in the same step as the channel is
   * made and BEFORE anything names that channel to anyone (its creation, its links): from here every broadcast and
   * every check knows the channel is the job's. The launch is recorded once and never changes (whatever later edits
   * the channel's settings or the project's tabs, the job runs what it was started with).
   */
  bindChannel(jobId: string, channelId: string, launch: PrivateLaunch): void {
    if (!this.jobs.has(jobId)) throw new JobPrivacyError('This job is not private.');
    const bound = this.sqlite.prepare('SELECT channel_id, launch_json FROM job_privacy WHERE job_id = ?').get(jobId) as { channel_id: string | null; launch_json: string | null } | undefined;
    if (bound?.launch_json) {
      if (bound.channel_id !== channelId) this.sqlite.prepare('UPDATE job_privacy SET channel_id = ? WHERE job_id = ?').run(channelId, jobId);
    } else {
      const frozen: PrivateLaunch = {
        projectId: launch.projectId ?? null,
        startupTools: [...launch.startupTools],
        startingCommand: launch.startingCommand ?? null,
        jobStartCommand: launch.jobStartCommand ?? null,
        startingFolder: launch.startingFolder ?? null,
      };
      this.sqlite.prepare('UPDATE job_privacy SET channel_id = ?, launch_json = ? WHERE job_id = ?').run(channelId, JSON.stringify(frozen), jobId);
      this.launches.set(jobId, frozen);
    }
    this.channels.set(channelId, jobId);
  }

  /**
   * What the terminals of the private job behind `id` (its id, or its channel / agent id) run: its snapshot. Null when
   * `id` is not part of a private job (the team's configuration applies). A private job with no snapshot runs no
   * command at all, in the project its row names.
   */
  launchOf(id: string | null | undefined, jobProjectId?: string | null): PrivateLaunch | null {
    const jobId = this.jobOf(id);
    if (!jobId) return null;
    return this.launches.get(jobId) ?? { projectId: jobProjectId ?? null, ...NO_LAUNCH, startupTools: [...NO_LAUNCH.startupTools] };
  }

  /** The private job behind any id of its content (its id, its channel / agent id, a terminal session), or null. */
  privateJobOf(id: string | null | undefined): string | null {
    return this.jobOf(id);
  }

  /** The private job a chat message was posted in (by the message's id), or null. */
  privateJobOfMessage(messageId: string | null | undefined): string | null {
    if (!messageId || this.jobs.size === 0) return null;
    const channel = this.lookups?.channelOfMessage?.(messageId) ?? null;
    return channel ? this.jobOf(channel) : null;
  }

  /**
   * A branch the private job holds or published, recorded for good (`private_job_branches`): whatever job holds the
   * branch later, or none, it stays this job's. Ignored for a job that is not private.
   */
  recordBranch(jobId: string, branch: string | null | undefined): void {
    if (!branch || !this.jobs.has(jobId)) return;
    this.sqlite.prepare('INSERT OR IGNORE INTO private_job_branches (branch, job_id, recorded_at) VALUES (?, ?, ?)').run(branch, jobId, Date.now());
  }

  /** Every private job that ever held or published `branch` (any project: a branch name is matched, failing closed). */
  privateJobsOnBranch(branch: string | null | undefined): string[] {
    if (!branch || this.jobs.size === 0) return [];
    const rows = this.sqlite.prepare('SELECT job_id FROM private_job_branches WHERE branch = ?').all(branch) as { job_id: string }[];
    return rows.map((r) => r.job_id).filter((id) => this.jobs.has(id));
  }

  /**
   * The ids a private job's content is reached by that are unguessable tokens (its own id, its bound channel / agent
   * id), for a scan of text no parser could read (http/privacyGuard.ts): wherever one appears, it names the job.
   */
  privateContentTokens(): Array<{ jobId: string; token: string }> {
    const out: Array<{ jobId: string; token: string }> = [];
    for (const jobId of this.jobs.keys()) out.push({ jobId, token: jobId });
    for (const [channelId, jobId] of this.channels) out.push({ jobId, token: channelId });
    for (const jobId of this.jobs.keys()) {
      for (const sessionId of this.lookups?.terminalsOfJob?.(jobId) ?? []) if (sessionId) out.push({ jobId, token: sessionId });
    }
    return out;
  }

  /**
   * The private jobs `text` names anywhere in it — an id inside a sentence ("job job_x ended"), a path, a URL — by
   * their unguessable ids (privateContentTokens): for free text no walk of whole values can read (a log line).
   */
  privateJobsMentionedIn(text: string): string[] {
    if (this.jobs.size === 0 || !text) return [];
    const found = new Set<string>();
    for (const { jobId, token } of this.privateContentTokens()) if (text.includes(token)) found.add(jobId);
    return [...found];
  }

  /** Every private job that works (or worked) the task `todoId` (`jobs.todo_id`). */
  privateJobsOfTodo(todoId: string | null | undefined): string[] {
    if (!todoId || this.jobs.size === 0) return [];
    const rows = this.sqlite.prepare('SELECT p.job_id FROM job_privacy p JOIN jobs j ON j.id = p.job_id WHERE j.todo_id = ?').all(todoId) as { job_id: string }[];
    return rows.map((r) => r.job_id);
  }

  /** Every private job's id (its places are refused to the others: services/files/PathAuthority.ts). */
  privateJobIds(): string[] {
    return [...this.jobs.keys()];
  }

  hasPrivateJobs(): boolean {
    return this.jobs.size > 0;
  }

  /** The member a job belongs to, or null when the team may see it. */
  holderOfJob(jobId: string | null | undefined): string | null {
    return jobId ? (this.jobs.get(jobId) ?? null) : null;
  }

  /**
   * The member any id of a job's content belongs to: the job's own id, its channel / agent id, or one of its terminal
   * sessions. Null for anything that is not part of a private job.
   */
  holderOf(id: string | null | undefined): string | null {
    if (!id || this.jobs.size === 0) return null;
    const direct = this.jobs.get(id);
    if (direct) return direct;
    const byChannel = this.channels.get(id);
    if (byChannel) return this.jobs.get(byChannel) ?? null;
    // A channel or terminal session we have not indexed (made after the job became private).
    const viaChannel = this.lookups?.jobOfChannel(id);
    if (viaChannel && this.jobs.has(viaChannel)) {
      this.channels.set(id, viaChannel);
      return this.jobs.get(viaChannel)!;
    }
    const viaTerminal = this.lookups?.jobOfTerminal(id);
    return viaTerminal ? (this.jobs.get(viaTerminal) ?? null) : null;
  }

  /**
   * May this caller read the job? Any member of the workspace (`userId` is a signed-in member: the routes and sockets
   * authenticated them), and its member always. No member (`null`: RunHQ itself, an unauthenticated door) reads no
   * browser job.
   */
  canSee(userId: string | null | undefined, jobId: string): boolean {
    const holder = this.jobs.get(jobId);
    if (!holder) return true;
    if (!userId) return false;
    return holder === userId || this.teamVisible.has(jobId);
  }

  /**
   * May this caller act on the job (message it, type into it, press Done, reassign, delete it…)? Its member alone.
   * `attempt`: this is a real attempt, not a check of what to offer: a refusal is reported (onRefused).
   */
  canAct(userId: string | null | undefined, jobId: string, attempt?: JobActAttempt): boolean {
    const holder = this.jobs.get(jobId);
    if (!holder || (!!userId && holder === userId)) return true;
    if (attempt) this.reportRefusal({ jobId, memberId: holder, actorId: userId ?? null, attempt });
    return false;
  }

  /** May this caller stop the job or end its session (the safe direction)? Anyone who may read it. */
  canStop(userId: string | null | undefined, jobId: string): boolean {
    return this.canSee(userId, jobId);
  }

  /**
   * How a resource (a job's id, channel / agent id, or terminal session) stands for this caller: 'all' (theirs, or not
   * a browser job's), 'read' (another member's browser job: reading only), 'none' (no member, or a job not yet the
   * team's to read).
   */
  accessOf(id: string | null | undefined, userId: string | null | undefined): 'all' | 'read' | 'none' {
    const holder = this.holderOf(id);
    if (!holder || (!!userId && holder === userId)) return 'all';
    return this.canSee(userId, this.jobOf(id) ?? '') ? 'read' : 'none';
  }

  /** Reports a refused attempt, once per job, actor and kind in REFUSAL_REPORT_WINDOW_MS. */
  private reportRefusal(refused: RefusedAct): void {
    if (this.refusalListeners.size === 0) return;
    const key = `${refused.jobId}\0${refused.actorId ?? ''}\0${refused.attempt}`;
    const now = this.now();
    const last = this.reported.get(key);
    if (last !== undefined && now - last < REFUSAL_REPORT_WINDOW_MS) return;
    this.reported.set(key, now);
    // Which door it came through: the step the team reads says who and what, not where from. RunHQ itself has no
    // name to give, so its caller is logged.
    const by = refused.actorId ?? `RunHQ itself (${new Error().stack?.split('\n').slice(3, 7).map((l) => l.trim()).join(' < ')})`;
    console.log(`[job-privacy] refused ${refused.attempt} on job ${refused.jobId} by ${by}`);
    if (this.reported.size > 10_000) {
      for (const [k, at] of this.reported) if (now - at >= REFUSAL_REPORT_WINDOW_MS) this.reported.delete(k);
    }
    for (const fn of this.refusalListeners) {
      try {
        fn(refused);
      } catch (err) {
        console.warn(`[job-privacy] reporting a refused attempt on ${refused.jobId} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  assertCanSee(userId: string | null | undefined, jobId: string): void {
    if (!this.canSee(userId, jobId)) throw new JobPrivacyError();
  }

  /**
   * The job as a caller who may not read it sees it (no member: RunHQ itself, an unauthenticated door; a job not yet
   * the team's): that it exists, where, whose browser it uses, and its status: never what it did, what it was asked
   * (its name), or the ids its content is reached by. A whitelist, so a field added to Job later stays hidden until
   * chosen here.
   */
  redact<T extends Job>(job: T): T {
    const holder = this.jobs.get(job.id);
    if (!holder) return job;
    const kept: Partial<Job> = {
      id: job.id,
      serverId: job.serverId,
      projectId: job.projectId,
      // Not the job's agent nor its channel (its chat, terminals and coder sessions are keyed by that id: nothing to
      // reach for), and not its name: a job's name is derived from what it was asked to do. A neutral one instead.
      agentId: null,
      todoId: job.todoId ?? null,
      name: REDACTED_JOB_NAME,
      status: job.status,
      untrusted: job.untrusted,
      coderLaunchMode: job.coderLaunchMode,
      channelId: null,
      ownerUserId: job.ownerUserId ?? null,
      startedByUserId: job.startedByUserId ?? null,
      origin: job.origin ?? null,
      sortOrder: job.sortOrder,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      closedAt: job.closedAt ?? null,
      archivedAt: job.archivedAt ?? null,
      archiveReason: job.archiveReason ?? null,
      queuedAt: job.queuedAt ?? null,
      browserOf: holder,
    };
    return kept as T;
  }

  /** The job as `viewer` may see it: whole, marked with whose browser it uses, when they may read it; else redacted. */
  forViewer<T extends Job>(job: T, viewer: string | null | undefined): T {
    const holder = this.jobs.get(job.id);
    if (!holder) return job;
    return this.canSee(viewer, job.id) ? { ...job, browserOf: holder } : this.redact(job);
  }

  /**
   * A WebSocket message as `viewer` may receive it. Deny by default: the whole message is walked (every string value
   * and every key, at any depth) for any id of a browser job's content — the job's own id, its channel / agent id, a
   * terminal session of it — and for a viewer who may not read that job (no member):
   *  - a record of the job itself (an object whose `id` is the job's: `job`, `todo.job`, a list of jobs) is replaced
   *    by what anyone may see of it (`forViewer`, a whitelist);
   *  - a reference in one of the few places PUBLIC_REFERENCES names (that a job is gone; the task a job works) is kept
   *    or cleared, as that table says;
   *  - anywhere else, the message is not theirs: null.
   * Every member of the workspace gets it whole (records marked with whose browser the job uses). Messages that name no
   * private job are returned as the same object (the broadcast reuses its JSON); the walk is done once per message,
   * however many sockets it goes to.
   */
  filterMessage<M>(msg: M, viewer: string | null | undefined): M | null {
    if (this.jobs.size === 0 || !msg || typeof msg !== 'object') return msg;
    const refs = this.referencesIn(msg as object);
    if (refs.length === 0) return msg;
    const edits: { at: (string | number)[]; to: unknown }[] = [];
    for (const ref of refs) {
      if (ref.record) {
        edits.push({ at: ref.at, to: this.forViewer(ref.record, viewer) });
        continue;
      }
      if (this.canSee(viewer, ref.jobId)) continue;
      if (ref.policy === 'keep') continue;
      if (ref.policy === 'clear') {
        edits.push({ at: ref.at, to: null });
        continue;
      }
      return null;
    }
    if (edits.length === 0) return msg;
    let out: unknown = msg;
    for (const edit of edits) out = replaceAt(out, edit.at, edit.to);
    return out as M;
  }

  /** Whether `path` (segments; `[]` for an array element) of a `type` message is a place PUBLIC_REFERENCES names. */
  isPublicReference(type: string, path: string[]): boolean {
    return !!PUBLIC_REFERENCES[type]?.[path.join('.')];
  }

  /** Every private job a message names, and where (memoised per message object). */
  private referencesIn(msg: object): MessageRef[] {
    const cached = this.scanned.get(msg);
    if (cached) return cached;
    const type = typeof (msg as { type?: unknown }).type === 'string' ? (msg as { type: string }).type : '';
    const policies = PUBLIC_REFERENCES[type];
    const refs: MessageRef[] = [];
    const seen = new Set<object>();
    const visit = (node: unknown, at: (string | number)[], shape: string[], key: string | null): void => {
      if (typeof node === 'string') {
        const jobId = this.privateJobOfId(node, key);
        if (jobId) refs.push({ jobId, at, policy: policies?.[shape.join('.')] ?? null });
        return;
      }
      if (!node || typeof node !== 'object' || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        node.forEach((item, i) => visit(item, [...at, i], [...shape, '[]'], key));
        return;
      }
      const record = node as Record<string, unknown>;
      // A record of a private job itself (not the message): what anyone may see of it replaces it.
      if (at.length > 0 && typeof record.id === 'string' && this.jobs.has(record.id)) {
        refs.push({ jobId: record.id, at, policy: null, record: record as unknown as Job });
        return;
      }
      for (const [k, v] of Object.entries(record)) {
        const keyJob = this.privateJobOfId(k, null);
        if (keyJob) refs.push({ jobId: keyJob, at: [...at, k], policy: null });
        visit(v, [...at, k], [...shape, k], k);
      }
    };
    visit(msg, [], [], null);
    this.scanned.set(msg, refs);
    return refs;
  }

  /**
   * The private job a string names, if it is the id of one's content: its id, its channel / agent id, one of its
   * terminal sessions. In-memory lookups for any string; the store is asked only for values under the keys that are
   * ids by contract (a channel indexed after the job became private).
   */
  private privateJobOfId(value: string, key: string | null): string | null {
    if (this.jobs.has(value)) return value;
    const byChannel = this.channels.get(value);
    if (byChannel) return byChannel;
    const viaTerminal = this.lookups?.jobOfTerminal(value);
    if (viaTerminal && this.jobs.has(viaTerminal)) return viaTerminal;
    if (key && ID_KEYS.has(key)) return this.jobOf(value);
    return null;
  }

  /** The private job behind any id of its content (see holderOf), or null. */
  private jobOf(id: string | null | undefined): string | null {
    if (!id) return null;
    if (this.jobs.has(id)) return id;
    const byChannel = this.channels.get(id);
    if (byChannel) return byChannel;
    const viaChannel = this.lookups?.jobOfChannel(id);
    if (viaChannel && this.jobs.has(viaChannel)) return viaChannel;
    const viaTerminal = this.lookups?.jobOfTerminal(id);
    return viaTerminal && this.jobs.has(viaTerminal) ? viaTerminal : null;
  }

  private indexChannel(jobId: string): void {
    const channel = this.lookups?.channelOf(jobId);
    if (channel) this.channels.set(channel, jobId);
  }
}
