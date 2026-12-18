/**
 * UnattendedActionExecutor — the assistant's ACTIONS, run on this server.
 *
 * Every assistant action normally runs in the requester's browser
 * (`ClientToolBridge`): `create_job` calls `useJobStore.createJob`,
 * `deploy_project` calls `window.server.deploy.trigger`. That is the right
 * design for an attended turn — every route permission applies unchanged and
 * navigation is native — but it means a turn with no socket can do nothing at
 * all, and a trigger that can only talk is not a trigger.
 *
 * So this is the same seven actions, implemented against the workspace
 * services the browser reaches through the API anyway. It is deliberately NOT
 * a second vocabulary:
 *
 *  - the input is the SAME schema the protocol advertises
 *    (`ASSISTANT_UNATTENDED_TOOLS`), validated field by field exactly as the
 *    browser executor validates it, with the same error wording — the model's
 *    JSON is untrusted here for the same reasons it is untrusted there;
 *  - the result is the SAME shape the browser returns, including the one-line
 *    `summary` the action log shows and the `target` surface it links to, so
 *    an action taken by a scheduled run reads in the chat exactly like one a
 *    person watched happen;
 *  - a failure is a RESULT the model reads (`{ ok: false, result: { error } }`),
 *    never a throw. Unattended, the only thing an exception could do is end a
 *    turn nobody is watching; a sentence lets the agent say in the room what
 *    it could not do.
 *
 * Permissions are the one thing the browser got for free and this does not.
 * The services below are reached directly, not through the HTTP routes that
 * gate them, so `permits` is a required dependency and every action names the
 * permission its route enforces (`ACTION_PERMISSIONS`). The automation runs
 * as the person who armed it, so that is the person being checked.
 *
 * The executor is constructed with narrow function dependencies, never
 * service classes, so every action is testable without a workspace. What the
 * wiring layer (`server.ts`) should hand each one is named on the dependency
 * itself.
 */

import {
  ASSISTANT_JOB_CODERS,
  ASSISTANT_PR_MERGE_METHODS,
  ASSISTANT_TASK_STATUSES,
  DEFAULT_ASSISTANT_JOB_CODER,
  assistantJobTaskTitle,
  type AssistantJobCoder,
  type AssistantPrMergeMethod,
  type AssistantSurface,
  type BaseBranchSyncResult,
  type PermissionFlag,
  type Todo,
  type TodoStatusBase,
} from '@runhq/server-protocol';
import { jobText, taskText } from './outsiderText.js';

/** Who the automation acts as: the person who armed it. */
export interface UnattendedActor {
  userId: string;
  userName: string;
}

/** What the service tells the executor about the turn an action belongs to. */
export interface UnattendedActionContext {
  actor: UnattendedActor;
}

/** The seven actions an automation may take — `ASSISTANT_UNATTENDED_TOOL_NAMES`, by name. */
export type UnattendedActionName =
  | 'create_job'
  | 'send_job_message'
  | 'create_task'
  | 'update_task_status'
  | 'open_pull_request'
  | 'merge_pull_request'
  | 'deploy_project';

/** What one action answers with: the same contract a bridged browser call answers with. */
export interface UnattendedActionOutcome {
  ok: boolean;
  result: unknown;
}

/**
 * What `open_pull_request` did, mirroring the `POST /jobs/:id/open-pr` route's
 * own contract rather than flattening it: the route answers a branch with
 * nothing pushed with a CODE and the branch's work state, and the sentence the
 * model needs ("N commits not pushed yet … call again with confirmPush: true")
 * is composed from those. Composing it here keeps the wording identical to the
 * browser's and leaves the wiring a thin adapter.
 */
export type OpenPullRequestOutcome =
  | {
      opened: true;
      prNumber: number | null;
      url: string | null;
      /** For the action log's line and its link; both optional — a summary falls back to "a pull request". */
      jobName?: string | null;
      /** The job works a visitor's ticket: its name is their words and never returns to the turn (R94). */
      untrusted?: boolean;
      projectId?: string | null;
    }
  | {
      opened: false;
      /** The route's own code: `empty`, `needs_push`, `no_pushed_commits`, or `failed` for anything else. */
      code: 'empty' | 'needs_push' | 'no_pushed_commits' | 'failed';
      /** What the route said. Used verbatim unless `workState` allows the fuller sentence. */
      error: string;
      /** `GET /jobs/:id/branch-work-state`, when the refusal was about unpushed work. */
      workState?: { branch: string; aheadOfBase: number; uncommittedFiles: number } | null;
    };

/**
 * The workspace services an automation's actions need, as functions.
 *
 * Each one is satisfiable from a service this server already runs; the note
 * says which, and what the wiring must do that the HTTP route would have done
 * (resolve a channel, refuse a regression, attribute an actor). A dependency
 * signals failure by REJECTING with a message the model can relay — the
 * executor turns that into `{ ok: false }` and never lets it escape.
 */
export interface UnattendedActionDeps {
  /**
   * May this actor do this on the server? The same `RoleService` check the
   * HTTP routes make (`createPermissionHelpers(...).requireServerPermission`),
   * asked for a user id rather than a request.
   *
   * REQUIRED, and not optional for a reason: every dependency below reaches a
   * service directly, so this is the only place the permission the attended
   * path enforces still gets enforced.
   */
  permits: (actor: UnattendedActor, permission: PermissionFlag) => boolean;

  /**
   * Start a coding agent on a project — `POST /api/jobs` without the HTTP.
   * Wire to the same path that route uses (`JobService.create` +
   * `JobCreator`/the route's own start): the task seeds the job and gets its
   * own branch (`todoId` + `createBranch: true`) — there is no task-less job
   * here: `create_job` files a `prompt` as a task first (`createTask`), so an
   * automation's job never works in the shared checkout — and an absent `agentId` means a
   * fresh inline coder built from `coder` — the CODER template
   * (`agentConfig: { template: coder }`), never the `general` seed, exactly as
   * the browser executor does it.
   */
  createJob: (input: {
    actor: UnattendedActor;
    projectId: string;
    taskId: string;
    /** An extra steer for the coder on top of its task — only when the model named both a task and a prompt. */
    prompt?: string;
    agentId?: string;
    /** Already defaulted and validated; `claude-code` unless the model named the other. */
    coder: AssistantJobCoder;
  }) => Promise<{ jobId: string; name?: string | null; projectName?: string | null; untrusted?: boolean }>;

  /**
   * Say something to a job's coder — `driveJobMessage`
   * (`server/src/services/coder/driveJobMessage.ts`), as `POST /jobs/:id/message`
   * calls it: the job resolved by id, its `channelId` required (a job without
   * one cannot be spoken to), `sender` the actor, and `dispatched` reported
   * honestly. `delivered: false` is the message recorded with no coder started
   * — never reported as delivered.
   */
  sendJobMessage: (input: { actor: UnattendedActor; jobId: string; text: string }) => Promise<{
    delivered: boolean;
    /** Why nothing started, when the service knows; appended to the sentence the model relays. */
    note?: string;
    jobName?: string | null;
    untrusted?: boolean;
    projectId?: string | null;
  }>;

  /**
   * Create a task in a project — `POST /todos` without the HTTP
   * (`CanonicalTaskApiClient.createTask` +
   * `CanonicalTaskExecutionStateService.ensureCanonicalTaskExecutionState`).
   * The wiring resolves the project's todo CHANNEL (the route takes one from
   * the client and derives the project from it) and attributes the task to
   * the actor (`createdByType: 'member'`, `createdById`). `useWorktree`: the
   * task's stored "run on an isolated branch" default (off unless given).
   */
  createTask: (input: { actor: UnattendedActor; projectId: string; title: string; description?: string; useWorktree?: boolean }) => Promise<{
    taskId: string;
    title: string;
    projectName?: string | null;
  }>;

  /**
   * Set a task's status — `PATCH /todos/:id` without the HTTP
   * (`CanonicalTaskApiClient.updateTask`).
   *
   * It must NOT pass `confirmStatusRegression`: that flag exists because the
   * browser asks the person first, and an unattended turn has nobody to ask.
   * A regression out of a shipped status therefore rejects with the API's own
   * sentence, which the agent relays and leaves for someone.
   */
  updateTaskStatus: (input: { actor: UnattendedActor; taskId: string; status: TodoStatusBase }) => Promise<{
    taskId: string;
    status: string;
    /** Read back, as the browser reads the store back: the summary names the task and what it was. */
    title?: string | null;
    previousStatus?: string | null;
    projectId?: string | null;
  } & Partial<Pick<Todo, 'sourceType' | 'visibility' | 'publicTitle' | 'sensitivityStatus'>>>;

  /**
   * Open a pull request for a job's branch — the `POST /jobs/:id/open-pr`
   * path (`CanonicalTaskApiClient.requestPullRequest`, plus the worktree
   * push when confirmed). `confirmPush` is the route's `confirmed`: without
   * it the route only preflights, and its refusal comes back as
   * `{ opened: false, code, workState }` rather than as a rejection, so the
   * model is told what a confirmed call would push.
   */
  openPullRequest: (input: { actor: UnattendedActor; jobId: string; confirmPush: boolean }) => Promise<OpenPullRequestOutcome>;

  /**
   * Merge a pull request — `executeMergePullRequest`
   * (`server/src/services/github/mergeExecutor.ts`), as
   * `POST /projects/:projectId/github/pulls/:number/merge` calls it: the
   * project's GitHub link, the PR's `baseRef`/`headRef`, the actor, and the
   * `PrMergeRegistry` so a second merge of the same PR is refused rather than
   * doubled. It throws on a refusal (a conflict, a draft, a merge already in
   * flight) — the message is what the agent relays.
   */
  mergePullRequest: (input: {
    actor: UnattendedActor;
    projectId: string;
    number: number;
    /** Already defaulted and validated; `merge` unless the model named another. */
    method: AssistantPrMergeMethod;
  }) => Promise<{
    merged: boolean;
    message?: string;
    title?: string | null;
    url?: string | null;
    baseSync?: BaseBranchSyncResult | null;
  }>;

  /**
   * Deploy a project to one of its environments — `DeployService.trigger`
   * (`server/src/services/DeployService.ts`), with the actor as
   * `userId`/`userName` so the deploy record names who it was for. It returns
   * the `running` record; the outcome lands later, and the agent must say the
   * deploy STARTED, which is what the summary says.
   */
  deployProject: (input: { actor: UnattendedActor; projectId: string; environmentId: string; skipTests: boolean }) => Promise<{
    recordId: string;
    environmentName: string;
    outcome?: string | null;
    projectName?: string | null;
  }>;
}

/**
 * The permission each action's own HTTP route enforces, so the unattended
 * path enforces the same thing.
 *
 * `create_task` is null because `POST /todos` gates on nothing beyond being a
 * member — a task is the one thing everyone here may make. `update_task_status`
 * is the deliberately conservative one: `PATCH /todos/:id` accepts either
 * `manage_todos` OR the task's own creator, and this layer cannot see who
 * created a task, so an automation armed by someone without `manage_todos` is
 * refused with a sentence rather than allowed on a guess.
 */
const ACTION_PERMISSIONS: Record<UnattendedActionName, PermissionFlag | null> = {
  create_job: 'manage_jobs',
  send_job_message: 'manage_jobs',
  open_pull_request: 'manage_jobs',
  create_task: null,
  update_task_status: 'manage_todos',
  merge_pull_request: 'manage_project',
  deploy_project: 'manage_project',
};

/** What the model is told when the person who armed the automation may not do this. */
function refusal(actor: UnattendedActor, permission: PermissionFlag): string {
  return (
    `${actor.userName}, who armed this automation, does not have the "${permission}" permission on this server, ` +
    'so this action was not taken. Say so and leave it for someone who does.'
  );
}

// -----------------------------------------------------------------------------
// Input narrowing — the same helpers, and the same sentences, as the browser
// executor (`client/src/components/chat/assistant/assistantClientTools.ts`).
// A model that gets a field wrong must read the same correction either way.
// -----------------------------------------------------------------------------

function requireString(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  if (typeof value !== 'string' || value.trim().length === 0) throw new Error(`${key} is required`);
  return value.trim();
}

function optionalString(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function requireBoolean(input: Record<string, unknown>, key: string): boolean {
  const value = input[key];
  if (typeof value !== 'boolean') throw new Error(`${key} must be true or false`);
  return value;
}

function requireEnum<T extends string>(input: Record<string, unknown>, key: string, values: readonly T[]): T {
  const value = input[key];
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    throw new Error(`${key} must be one of: ${values.join(', ')}`);
  }
  return value as T;
}

/** A whole number ≥ 1 — a pull request number. */
function requirePositiveInteger(input: Record<string, unknown>, key: string): number {
  const value = input[key];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new Error(`${key} must be a positive integer`);
  return value;
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** A job's surface, for an action that acted on one. */
function jobTarget(projectId: string, jobId: string): AssistantSurface {
  return { kind: 'job', projectId, jobId };
}

/** A task's surface, for an action that acted on one. */
function taskTarget(projectId: string, taskId: string): AssistantSurface {
  return { kind: 'task', projectId, taskId };
}

/** What an executor resolves with: the action-log line, plus whatever the model should read back. */
type ActionResult = { summary: string } & Record<string, unknown>;

export class UnattendedActionExecutor {
  constructor(private deps: UnattendedActionDeps) {}

  /** Is this a name this executor runs? (The service's own refusal is the protocol's list.) */
  static handles(name: string): name is UnattendedActionName {
    return Object.prototype.hasOwnProperty.call(ACTION_PERMISSIONS, name);
  }

  /**
   * Run one action. Never throws: a bad input, a refused permission and a
   * service that failed are all `{ ok: false, result: { error } }`, which is
   * what the turn's tool loop hands back to the model.
   */
  async run(name: string, input: Record<string, unknown>, ctx: UnattendedActionContext): Promise<UnattendedActionOutcome> {
    if (!UnattendedActionExecutor.handles(name)) {
      return { ok: false, result: { error: `This server does not run a tool named ${name} without a browser` } };
    }
    const permission = ACTION_PERMISSIONS[name];
    if (permission && !this.deps.permits(ctx.actor, permission)) {
      return { ok: false, result: { error: refusal(ctx.actor, permission) } };
    }
    try {
      return { ok: true, result: await this.execute(name, input ?? {}, ctx) };
    } catch (err) {
      return { ok: false, result: { error: err instanceof Error ? err.message : String(err) } };
    }
  }

  private execute(name: UnattendedActionName, input: Record<string, unknown>, ctx: UnattendedActionContext): Promise<ActionResult> {
    switch (name) {
      case 'create_job': return this.createJob(input, ctx);
      case 'send_job_message': return this.sendJobMessage(input, ctx);
      case 'create_task': return this.createTask(input, ctx);
      case 'update_task_status': return this.updateTaskStatus(input, ctx);
      case 'open_pull_request': return this.openPullRequest(input, ctx);
      case 'merge_pull_request': return this.mergePullRequest(input, ctx);
      case 'deploy_project': return this.deployProject(input, ctx);
    }
  }

  // ---- tasks & jobs ---------------------------------------------------------

  private async createTask(input: Record<string, unknown>, ctx: UnattendedActionContext): Promise<ActionResult> {
    const projectId = requireString(input, 'projectId');
    const title = requireString(input, 'title').slice(0, 200);
    const description = optionalString(input, 'description');
    const created = await this.deps.createTask({ actor: ctx.actor, projectId, title, ...(description ? { description } : {}) });
    return {
      summary: `Created task "${created.title.slice(0, 60)}"`,
      taskId: created.taskId,
      title: created.title,
      projectId,
      ...(created.projectName ? { projectName: created.projectName } : {}),
      target: taskTarget(projectId, created.taskId),
    };
  }

  private async createJob(input: Record<string, unknown>, ctx: UnattendedActionContext): Promise<ActionResult> {
    const projectId = requireString(input, 'projectId');
    const givenTaskId = optionalString(input, 'taskId');
    const prompt = optionalString(input, 'prompt');
    const agentId = optionalString(input, 'agentId');
    const coder = input.coder === undefined ? DEFAULT_ASSISTANT_JOB_CODER : requireEnum(input, 'coder', ASSISTANT_JOB_CODERS);
    // Every assistant job runs on a task and its own branch, as the browser
    // executor does it: a prompt is filed as a task first, which then seeds
    // the job. `POST /todos` gates on membership alone (`create_task` is null
    // in ACTION_PERMISSIONS), so the `manage_jobs` already checked is enough.
    let taskId = givenTaskId;
    if (!taskId) {
      if (!prompt) throw new Error('Either taskId or prompt is required');
      const filed = await this.deps.createTask({
        actor: ctx.actor,
        projectId,
        title: assistantJobTaskTitle(prompt, optionalString(input, 'title')),
        description: prompt,
        useWorktree: true,
      });
      taskId = filed.taskId;
    }
    const job = await this.deps.createJob({
      actor: ctx.actor,
      projectId,
      coder,
      taskId,
      // A prompt filed as the task is already its description; one beside a
      // named task steers the coder on it.
      ...(givenTaskId && prompt ? { prompt } : {}),
      ...(agentId ? { agentId } : {}),
    });
    // Every result here returns to a turn nobody is watching: a job seeded
    // from a visitor's ticket is named by its id (R94).
    const named = jobText({ name: job.name ?? null, objective: null, untrusted: job.untrusted === true }, true);
    const jobName = named.name;
    return {
      summary: jobName ? `Started job "${jobName}"` : job.untrusted ? `Started job ${job.jobId} (on a visitor's ticket)` : 'Started a coding agent',
      jobId: job.jobId,
      taskId,
      name: jobName,
      ...(named.withheld ? { withheld: named.withheld } : {}),
      projectId,
      ...(job.projectName ? { projectName: job.projectName } : {}),
      target: jobTarget(projectId, job.jobId),
    };
  }

  private async updateTaskStatus(input: Record<string, unknown>, ctx: UnattendedActionContext): Promise<ActionResult> {
    const taskId = requireString(input, 'taskId');
    const status = requireEnum<TodoStatusBase>(input, 'status', ASSISTANT_TASK_STATUSES);
    const updated = await this.deps.updateTaskStatus({ actor: ctx.actor, taskId, status });
    // The browser reads the store back because its write can be declined; the
    // same check holds here for a service that answered with another status.
    if (updated.status !== status) {
      throw new Error(`The task stayed ${updated.status}: the workspace refused to move it to ${status}`);
    }
    // A visitor's ticket is named by its public title or its id, never its raw words (R94).
    const text = taskText({
      title: updated.title ?? '', description: null, sourceType: updated.sourceType, visibility: updated.visibility,
      publicTitle: updated.publicTitle ?? null, sensitivityStatus: updated.sensitivityStatus,
    }, true, null);
    const title = text.title ?? (text.withheld ? null : taskId);
    return {
      summary: title ? `Marked "${title.slice(0, 60)}" ${status}` : `Marked task ${updated.taskId} (a visitor's ticket) ${status}`,
      taskId: updated.taskId,
      title,
      ...(text.withheld ? { withheld: text.withheld } : {}),
      status,
      previousStatus: updated.previousStatus ?? null,
      ...(updated.projectId ? { target: taskTarget(updated.projectId, updated.taskId) } : {}),
    };
  }

  private async sendJobMessage(input: Record<string, unknown>, ctx: UnattendedActionContext): Promise<ActionResult> {
    const jobId = requireString(input, 'jobId');
    const text = requireString(input, 'text');
    const outcome = await this.deps.sendJobMessage({ actor: ctx.actor, jobId, text });
    const jobName = jobText({ name: outcome.jobName ?? null, objective: null, untrusted: outcome.untrusted === true }, true).name;
    const job = jobName ? `job "${jobName}"` : outcome.untrusted ? `job ${jobId}` : 'the job';
    // An honest non-dispatch: the message is in the chat but nothing is acting
    // on it, and the agent must relay that rather than report it delivered.
    if (!outcome.delivered) {
      const why = outcome.note ?? 'the job\'s workflow launches no coder, or the server is at its run limit';
      throw new Error(`The message is in ${job}'s chat but no coder started on it — ${why}`);
    }
    return {
      summary: `Sent a message to ${job}`,
      jobId,
      name: jobName,
      dispatched: true,
      ...(outcome.projectId ? { target: jobTarget(outcome.projectId, jobId) } : {}),
    };
  }

  // ---- git & pull requests --------------------------------------------------

  private async openPullRequest(input: Record<string, unknown>, ctx: UnattendedActionContext): Promise<ActionResult> {
    const jobId = requireString(input, 'jobId');
    const confirmPush = input.confirmPush === undefined ? false : requireBoolean(input, 'confirmPush');
    const outcome = await this.deps.openPullRequest({ actor: ctx.actor, jobId, confirmPush });
    if (!outcome.opened) throw new Error(openPrRefusal(outcome));
    const name = jobText({ name: outcome.jobName ?? null, objective: null, untrusted: outcome.untrusted === true }, true).name;
    return {
      summary: name ? `Opened a PR for job "${name}"` : 'Opened a pull request',
      jobId,
      name,
      prNumber: outcome.prNumber ?? null,
      prUrl: outcome.url ?? null,
      ...(outcome.projectId ? { target: jobTarget(outcome.projectId, jobId) } : {}),
    };
  }

  private async mergePullRequest(input: Record<string, unknown>, ctx: UnattendedActionContext): Promise<ActionResult> {
    const projectId = requireString(input, 'projectId');
    const number = requirePositiveInteger(input, 'number');
    const method = input.method === undefined ? 'merge' : requireEnum(input, 'method', ASSISTANT_PR_MERGE_METHODS);
    const outcome = await this.deps.mergePullRequest({ actor: ctx.actor, projectId, number, method });
    if (!outcome.merged) throw new Error(outcome.message || 'GitHub refused the merge');
    return {
      summary: `Merged PR #${number}`,
      projectId,
      number,
      // No title: a PR's title can be an outside contributor's words, and this
      // answer returns to a turn nobody is watching (R94). The number names it.
      method,
      ...(outcome.url ? { url: outcome.url } : {}),
      message: outcome.message ?? null,
      baseSync: outcome.baseSync ?? null,
    };
  }

  // ---- deploy ---------------------------------------------------------------

  private async deployProject(input: Record<string, unknown>, ctx: UnattendedActionContext): Promise<ActionResult> {
    const projectId = requireString(input, 'projectId');
    const environmentId = requireString(input, 'environmentId');
    const skipTests = input.skipTests === true;
    const record = await this.deps.deployProject({ actor: ctx.actor, projectId, environmentId, skipTests });
    return {
      summary: `Deploying to ${record.environmentName}`,
      recordId: record.recordId,
      environmentId,
      environmentName: record.environmentName,
      outcome: record.outcome ?? null,
      projectId,
      ...(record.projectName ? { projectName: record.projectName } : {}),
    };
  }
}

/**
 * The sentence a refused `open_pull_request` gets — the browser's, word for
 * word, because a model told what to do next must be told the same thing
 * whoever is (or is not) watching: what is on the branch, what a push would
 * leave behind, and that `confirmPush: true` is the way on.
 */
function openPrRefusal(outcome: Extract<OpenPullRequestOutcome, { opened: false }>): string {
  const work = outcome.workState;
  if (outcome.code === 'needs_push' && work) {
    return (
      `Nothing opened: ${plural(work.aheadOfBase, 'commit')} on ${work.branch} not pushed yet` +
      (work.uncommittedFiles > 0 ? `, plus ${plural(work.uncommittedFiles, 'uncommitted file')} that a push would leave behind` : '') +
      '. Nobody is at the keyboard to agree to a push, so say so, or call again with confirmPush: true if the instruction already asked for one'
    );
  }
  return outcome.error || 'Failed to open pull request';
}
