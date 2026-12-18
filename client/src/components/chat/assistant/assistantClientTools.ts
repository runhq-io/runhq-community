/**
 * The assistant's CLIENT tools — the actions it takes in this browser.
 *
 * Reads run on the workspace server; actions run here, through the very same
 * API calls and store actions the UI itself makes (`useTodoStore.createTodo`,
 * `useJobStore.createJob`, `window.server.deploy.trigger`, the shell's
 * navigation). So every route permission applies unchanged, a failure reads
 * exactly as it would from the UI, and navigation is native. The set is
 * declared once in the protocol (`ASSISTANT_CLIENT_TOOLS`); anything not in
 * it is refused here, whatever the server asks.
 *
 * Every executor returns a plain result the model can read (ids, names) or
 * throws with a message the model can relay. Input is validated field by
 * field — the model's JSON is untrusted.
 *
 * Every result carries a `summary`: the one line the action log shows for
 * what happened ("Created task \"Fix login\""). It is written here, next to
 * the code that did the thing, so the server never has to know what each
 * tool means — it copies the summary onto the action verbatim.
 *
 * An executor that acted on something the user can OPEN also returns
 * `target`, the surface it acted on. That is what turns the action log from
 * a receipt into a way in: "Created task \"Fix login\"" becomes a link to
 * that task. Same vocabulary as `navigate`, so there is one idea of where a
 * thing lives; the server narrows it back through `parseAssistantSurface`.
 */
import {
  ASSISTANT_CLIENT_TOOL_NAMES,
  ASSISTANT_JOB_CODERS,
  ASSISTANT_PR_MERGE_METHODS,
  ASSISTANT_TASK_STATUSES,
  DEFAULT_ASSISTANT_JOB_CODER,
  assistantJobTaskTitle,
  DEPLOY_SUCCESS_ACTIONS,
  type AssistantJobCoder,
  type AssistantNavigateTarget,
  type AssistantSurface,
  type DeployEnvironment,
  type DeploySuccessAction,
  type MergePullRequestResult,
  type PrAudit,
  type RepoPullRequest,
  type TodoStatusBase,
} from '@runhq/server-protocol';
import {
  channelMatchesTab,
  isOfferedTool,
  resolveToolId,
  runPrMerge,
  TOOLS,
  useChannelStore,
  useJobStore,
  useProjectStore,
  useTabStore,
  type MergeMethod,
  type ResolveConflictsResult,
} from '@runhq/ui';
import { useTodoStore } from '@/stores/todoStore';
import { deriveAgentName } from '@/lib/agentTemplates';
import { githubCall } from '@/api/githubApi';
import { startPrPreview } from '@/api/prPreviewApi';
import { newEnvId } from '@/pages/projectSettings/DeploySection';
import { resolveAssistantNavigation } from './assistantNavigation';
import { focusAnchor } from './anchors';
import { businessAssistantTools } from './businessAssistantTools';
import {
  optionalString,
  plural,
  requireBoolean,
  requireEnum,
  requirePositiveInteger,
  requireProject,
  requireRows,
  requireString,
  type AssistantToolExecutor,
  type AssistantToolHost,
} from './assistantToolInput';

export type { AssistantToolExecutor, AssistantToolHost, AssistantToolResult } from './assistantToolInput';

function isAssistantJobCoder(value: unknown): value is AssistantJobCoder {
  return typeof value === 'string' && (ASSISTANT_JOB_CODERS as readonly string[]).includes(value);
}

/**
 * The merge vocabulary the protocol advertises, pinned to the UI's: the
 * protocol package cannot import `MergeMethod` (the UI depends on it), so a
 * protocol value the Merge button does not know fails right here, and the
 * test asserts the two lists are equal.
 */
const PR_MERGE_METHODS: readonly MergeMethod[] = ASSISTANT_PR_MERGE_METHODS;

/**
 * The pull request a git action targets, read from GitHub by number — the
 * same single-PR fetch the `?pr=N` deep link makes. Every PR action goes
 * through it so a number the model misremembered acts on nothing, and so the
 * action sees the PR's real state and branches instead of trusting the model
 * to relay them (a merge sends `headRef`/`baseRef` so every viewer learns of
 * it at once; conflict resolution needs the head branch).
 */
async function requirePullRequest(projectId: string, number: number): Promise<RepoPullRequest> {
  const pr = await githubCall<RepoPullRequest>('GET', `/api/projects/${projectId}/github/pulls/${number}`);
  if (!pr) throw new Error(`No pull request #${number} in this project — call list_pull_requests for the real numbers`);
  return pr;
}

/** A PR action that only makes sense on an open pull request — GitHub would refuse it anyway, less clearly. */
async function requireOpenPullRequest(projectId: string, number: number): Promise<RepoPullRequest> {
  const pr = await requirePullRequest(projectId, number);
  if (pr.state !== 'open') throw new Error(`PR #${number} is already ${pr.state}`);
  return pr;
}

/**
 * What a coder-dispatch route answered (audit fix, conflict resolution — the
 * `AuditFixResult` / `ResolveConflictsResult` contract): the job was reopened
 * and its coder driven, or reopened but no live trigger could wake it, or no
 * job exists and the PR's task needs an agent first. Only the first is
 * "started"; the others are told as they are, with the next step, so the
 * model never reports a fix that nobody is working on.
 */
function requireDispatched(res: ResolveConflictsResult | null, what: string): { jobId: string; channelId: string } {
  if (res && 'jobId' in res && res.dispatched) return { jobId: res.jobId, channelId: res.channelId };
  if (res && 'jobId' in res) {
    throw new Error(`Reopened job ${res.jobId}, but its agent could not be started automatically to ${what} — the user can do it from the job`);
  }
  if (res && 'needsAgent' in res) {
    throw new Error(`No job is linked to this pull request — start one for its task first (create_job with taskId ${res.todoId}), then call this again`);
  }
  throw new Error(`The workspace could not start a job to ${what}`);
}

/** A job's surface, for an action that acted on one. */
function jobTarget(projectId: string, jobId: string): AssistantSurface {
  return { kind: 'job', projectId, jobId };
}

/** A task's surface, for an action that acted on one. */
function taskTarget(projectId: string, taskId: string): AssistantSurface {
  return { kind: 'task', projectId, taskId };
}

/**
 * The project a task belongs to: its todo CHANNEL's, since `Todo.projectId`
 * is the deprecated field (kept only as a fallback for legacy rows).
 */
function todoProjectId(todo: { channelId: string; projectId?: string } | undefined): string | null {
  if (!todo) return null;
  return useChannelStore.getState().channels.get(todo.channelId)?.projectId ?? todo.projectId ?? null;
}

/** A project's todo channel — where its tasks live. */
function todoChannelFor(projectId: string): string {
  for (const ch of useChannelStore.getState().channels.values()) {
    if (ch.projectId === projectId && channelMatchesTab(ch, 'todo')) return ch.id;
  }
  throw new Error('This project has no todo channel');
}

const workspaceTools: Record<string, AssistantToolExecutor> = {
  async navigate(input, host) {
    const target = input.target as AssistantNavigateTarget | undefined;
    if (!target || typeof target !== 'object' || typeof target.kind !== 'string') throw new Error('target is required');
    const resolved = resolveAssistantNavigation(host.serverId, target);
    if (!resolved.ok) throw new Error(resolved.error);
    resolved.apply();
    host.navigate(resolved.path);
    if (!resolved.focus) return { summary: resolved.label, path: resolved.path, target };
    // Awaited so the model learns whether the field was actually there: a
    // section shows some controls only in some states (the Stripe key form
    // hides once a key is connected), and "highlighted" must not be claimed
    // for a field the user cannot see. `focusAnchor` never rejects.
    const focused = await focusAnchor(resolved.focus);
    return { summary: resolved.label, path: resolved.path, focused: focused ? resolved.focus : null, target };
  },

  async create_task(input) {
    const project = requireProject(requireString(input, 'projectId'));
    const title = requireString(input, 'title').slice(0, 200);
    const description = optionalString(input, 'description');
    const channelId = todoChannelFor(project.id);
    const taskId = await useTodoStore.getState().createTodo({ channelId, title, description, projectId: project.id });
    if (!taskId) throw new Error('The workspace refused to create the task (do you have permission?)');
    return {
      summary: `Created task "${title.slice(0, 60)}"`,
      taskId, title, projectId: project.id, projectName: project.name,
      target: taskTarget(project.id, taskId),
    };
  },

  async create_job(input) {
    const project = requireProject(requireString(input, 'projectId'));
    const givenTaskId = optionalString(input, 'taskId');
    const prompt = optionalString(input, 'prompt');
    const agentId = optionalString(input, 'agentId');
    if (!givenTaskId && !prompt) throw new Error('Either taskId or prompt is required');
    const coder = input.coder === undefined ? DEFAULT_ASSISTANT_JOB_CODER : input.coder;
    if (!isAssistantJobCoder(coder)) throw new Error(`coder must be one of: ${ASSISTANT_JOB_CODERS.join(', ')}`);
    // Every assistant job runs on a task and its own branch: a prompt is filed
    // as a task first (`assistantJobTaskTitle`), so the job never works in the
    // project's shared checkout. The task seeds the job, so no `command`.
    let taskId = givenTaskId;
    if (!taskId && prompt) {
      const title = assistantJobTaskTitle(prompt, optionalString(input, 'title'));
      taskId = await useTodoStore.getState().createTodo({
        channelId: todoChannelFor(project.id), title, description: prompt, projectId: project.id, useWorktree: true,
      }) ?? undefined;
      if (!taskId) throw new Error('The workspace refused to create the task for this job (do you have permission?)');
    }
    // No agent id means a fresh inline coder that leaves no persistent agent
    // row behind — the same launch the "what would you like to build?" flow
    // makes (`launchBuild`): a CODER template, whose graph runs the CLI on the
    // objective the moment the job exists. Not the `general` seed: that is a
    // lone trigger the workflow design loop builds out conversationally, so a
    // job minted from it spends minutes in an LLM authoring a pipeline — in a
    // conversation with no pane — while the job the assistant just called
    // "started" sits empty.
    const jobId = await useJobStore.getState().createJob({
      projectId: project.id,
      todoId: taskId,
      createBranch: true,
      ...(agentId
        ? { agentId }
        : { agentConfig: { name: deriveAgentName(coder), character: 'bot', template: coder } }),
    });
    if (!jobId) throw new Error('The workspace refused to start the job (do you have permission?)');
    const name = useJobStore.getState().getJob(jobId)?.name ?? null;
    return {
      summary: name ? `Started job "${name}"` : 'Started a coding agent',
      jobId, name, taskId, projectId: project.id, projectName: project.name,
      target: jobTarget(project.id, jobId),
    };
  },

  async deploy_project(input) {
    const project = requireProject(requireString(input, 'projectId'));
    const environmentId = requireString(input, 'environmentId');
    const skipTests = input.skipTests === true;
    const record = await window.server.deploy.trigger(project.id, environmentId, { skipTests });
    const environmentName = record.environmentName ?? environmentId;
    return {
      summary: `Deploying to ${environmentName}`,
      recordId: record.id,
      environmentId,
      environmentName,
      outcome: record.outcome,
      projectName: project.name,
    };
  },

  /**
   * Put a tool on THIS user's strip for a project — the "install" the chat
   * offers when the answer to what someone wants is a tool they never added.
   *
   * It is the strip picker's own action (`showTab`), so it saves through the
   * same per-user layout the UI writes and changes nothing for anyone else.
   * A parked tool is refused by name rather than quietly added: the library
   * does not offer one, so the tab would appear where nothing invited it.
   */
  async enable_tool(input) {
    const project = requireProject(requireString(input, 'projectId'));
    const named = requireString(input, 'tool');
    const tool = resolveToolId(named);
    if (!tool) throw new Error(`No tool with id ${named} — call list_tools for the real ids`);
    if (!isOfferedTool(tool)) throw new Error(`The ${TOOLS[tool].label} tool is not offered yet, so it cannot be added — call list_tools for what is available`);
    // Read before writing: `showTab` is idempotent, and "Added" must not be
    // claimed for a tool that was already there.
    const already = useTabStore.getState().getStripTabs(project.id).includes(tool);
    useTabStore.getState().showTab(project.id, tool);
    return {
      summary: already ? `${TOOLS[tool].label} was already on the tool strip` : `Added the ${TOOLS[tool].label} tool`,
      tool,
      label: TOOLS[tool].label,
      alreadyEnabled: already,
      projectId: project.id,
      projectName: project.name,
    };
  },

  async open_invite_member() {
    window.dispatchEvent(new CustomEvent('runhq:invite-member'));
    return { summary: 'Opened Invite member' };
  },

  async open_new_project() {
    window.dispatchEvent(new CustomEvent('runhq:create-project', { detail: { mode: 'blank' } }));
    return { summary: 'Opened New project' };
  },

  // ---- tasks & jobs -------------------------------------------------------

  async update_task_status(input) {
    const taskId = requireString(input, 'taskId');
    const status = requireEnum<TodoStatusBase>(input, 'status', ASSISTANT_TASK_STATUSES);
    const store = useTodoStore.getState();
    const before = store.todos.get(taskId);
    // The one write every status picker funnels through: it asks the user to
    // confirm a regression out of a shipped status and rolls back a refused
    // write — but it reports neither, so the store is read back afterwards.
    // A row whose status is not the one asked for means the user declined or
    // the server refused; "Marked … done" must never be claimed for that.
    await store.updateTodo(taskId, { status });
    const after = useTodoStore.getState().todos.get(taskId);
    if (after?.status !== status) {
      throw new Error(
        before && before.status !== status
          ? `The task stayed ${before.status}: the change was declined by the user or refused by the workspace`
          : `The workspace refused to update task ${taskId} (does it exist, and do you have permission?)`,
      );
    }
    const title = after.title ?? before?.title ?? taskId;
    const projectId = todoProjectId(after);
    return {
      summary: `Marked "${title.slice(0, 60)}" ${status}`,
      taskId, title, status, previousStatus: before?.status ?? null,
      ...(projectId ? { target: taskTarget(projectId, taskId) } : {}),
    };
  },

  async send_job_message(input) {
    const jobId = requireString(input, 'jobId');
    const text = requireString(input, 'text');
    // The server's own "talk to this job" route: it records the message in the
    // job's chat and fires the chat-message trigger, which injects into a live
    // coder or RESUMES one that has stopped. Writing straight into a coder
    // process (what this used to do) only ever worked while one was alive, so
    // continuing a finished job ended in "press Resume yourself".
    const outcome = await window.server.jobs.sendMessage(jobId, text);
    if (!outcome) throw new Error('The workspace did not answer');
    if ('error' in outcome) throw new Error(outcome.error);
    const name = useJobStore.getState().getJob(jobId)?.name ?? null;
    const job = name ? `job "${name}"` : 'the job';
    // An honest non-dispatch: the message is in the chat but nothing is acting
    // on it, and the model must relay that rather than report it delivered.
    if (!outcome.dispatched) {
      throw new Error(
        `The message is in ${job}'s chat but no coder started on it — the job's workflow launches no coder, or the server is at its run limit`,
      );
    }
    const projectId = useJobStore.getState().getJob(jobId)?.projectId;
    return {
      summary: `Sent a message to ${job}`, jobId, name, dispatched: true,
      ...(projectId ? { target: jobTarget(projectId, jobId) } : {}),
    };
  },

  // ---- git & pull requests ------------------------------------------------

  async open_pull_request(input) {
    const jobId = requireString(input, 'jobId');
    const confirmPush = input.confirmPush === undefined ? false : requireBoolean(input, 'confirmPush');
    const name = useJobStore.getState().getJob(jobId)?.name ?? null;
    // The job header's own call. Without `confirm` the server only preflights
    // the branch; `{}` (no commit message) is the dialog's "Push & open PR"
    // button — it pushes what is committed and never commits anything, so the
    // model can carry the user's yes without ever authorising a commit of
    // files nobody has looked at.
    const res = await window.server.jobs.openPr(jobId, confirmPush ? {} : undefined);
    if (!res) throw new Error(`The workspace refused to open a pull request for job ${jobId} (does it exist, and do you have permission?)`);
    if (!res.success) {
      const work = res.workState;
      if (res.code === 'needs_push' && work) {
        // Spelled out so the model can ask an honest question: what a
        // confirmPush would push, and what it would leave behind.
        throw new Error(
          `Nothing opened: ${plural(work.aheadOfBase, 'commit')} on ${work.branch} not pushed yet` +
            (work.uncommittedFiles > 0 ? `, plus ${plural(work.uncommittedFiles, 'uncommitted file')} that a push would leave behind` : '') +
            '. Ask the user, then call again with confirmPush: true to push and open the PR',
        );
      }
      throw new Error(res.error ?? 'Failed to open pull request');
    }
    return {
      summary: name ? `Opened a PR for job "${name}"` : 'Opened a pull request',
      jobId,
      name,
      prNumber: res.prNumber ?? null,
      prUrl: res.url ?? null,
    };
  },

  async merge_pull_request(input, host) {
    const project = requireProject(requireString(input, 'projectId'));
    const number = requirePositiveInteger(input, 'number');
    const method = input.method === undefined ? 'merge' : requireEnum(input, 'method', PR_MERGE_METHODS);
    const pr = await requireOpenPullRequest(project.id, number);
    // The Merge button is locked on a draft (GitHub refuses the merge with a
    // bare 405); say why, and what un-drafts it, before asking.
    if (pr.isDraft) throw new Error(`PR #${number} is a draft — mark its task done (update_task_status) to un-draft it, then merge`);
    // Through the shared merge store, like every Merge button: one merge per PR
    // across surfaces (a second click anywhere is refused, not doubled), and
    // the spinner the user sees on the job header is this merge.
    const outcome = await runPrMerge({ serverId: host.serverId, projectId: project.id, prNumber: number }, async () => {
      const res = await githubCall<MergePullRequestResult>('POST', `/api/projects/${project.id}/github/pulls/${number}/merge`, {
        method,
        baseRef: pr.baseRef,
        headRef: pr.headRef,
      });
      if (!res?.merged) throw new Error(res?.message || 'GitHub refused the merge');
      return res;
    });
    if (outcome.status === 'busy') throw new Error(`PR #${number} is already being merged`);
    if (outcome.status === 'failed') throw outcome.error;
    return {
      summary: `Merged PR #${number}`,
      projectId: project.id,
      number,
      title: pr.title,
      method,
      url: pr.url,
      message: outcome.result.message,
      baseSync: outcome.result.baseSync ?? null,
    };
  },

  async close_pull_request(input) {
    const project = requireProject(requireString(input, 'projectId'));
    const number = requirePositiveInteger(input, 'number');
    const pr = await requireOpenPullRequest(project.id, number);
    const res = await githubCall<{ closed: boolean; message: string }>('POST', `/api/projects/${project.id}/github/pulls/${number}/close`);
    if (!res?.closed) throw new Error(res?.message || 'GitHub refused to close the pull request');
    return { summary: `Closed PR #${number}`, projectId: project.id, number, title: pr.title, url: pr.url, message: res.message };
  },

  async audit_pull_request(input) {
    const project = requireProject(requireString(input, 'projectId'));
    const number = requirePositiveInteger(input, 'number');
    const pr = await requireOpenPullRequest(project.id, number);
    const audit = await githubCall<PrAudit>('POST', `/api/projects/${project.id}/github/pulls/${number}/audit`);
    if (!audit) throw new Error(`The workspace could not start an audit of PR #${number}`);
    return { summary: `Started an audit of PR #${number}`, projectId: project.id, number, title: pr.title, auditId: audit.id, status: audit.status };
  },

  async fix_pull_request_audit(input) {
    const project = requireProject(requireString(input, 'projectId'));
    const number = requirePositiveInteger(input, 'number');
    const pr = await requireOpenPullRequest(project.id, number);
    const res = await githubCall<ResolveConflictsResult>('POST', `/api/projects/${project.id}/github/pulls/${number}/audit/fix`);
    const { jobId, channelId } = requireDispatched(res, 'fix the audit findings');
    return {
      summary: `Started a fix job for PR #${number}`,
      projectId: project.id, number, title: pr.title, jobId, channelId,
      target: jobTarget(project.id, jobId),
    };
  },

  async resolve_pull_request_conflicts(input) {
    const project = requireProject(requireString(input, 'projectId'));
    const number = requirePositiveInteger(input, 'number');
    const pr = await requireOpenPullRequest(project.id, number);
    const res = await githubCall<ResolveConflictsResult>('POST', `/api/projects/${project.id}/github/pulls/${number}/resolve-conflicts`, {
      branch: pr.headRef,
      baseBranch: pr.baseRef,
    });
    const { jobId, channelId } = requireDispatched(res, 'resolve the conflicts');
    return {
      summary: `Started resolving conflicts on PR #${number}`,
      projectId: project.id, number, title: pr.title, jobId, channelId,
      branch: pr.headRef, baseBranch: pr.baseRef,
      target: jobTarget(project.id, jobId),
    };
  },

  async start_pr_preview(input) {
    const project = requireProject(requireString(input, 'projectId'));
    const number = requirePositiveInteger(input, 'number');
    const pr = await requireOpenPullRequest(project.id, number);
    // Previews are keyed by branch, not PR: the PR's head is the branch the
    // job checked out. A slot already held is a thrown refusal from the
    // route, relayed with its message (who holds it).
    const slot = await startPrPreview(project.id, pr.headRef);
    if (!slot) throw new Error(`The workspace could not start a preview of PR #${number}`);
    // No URL here on purpose: the preview link carries the viewer's session
    // token, and a result the model may repeat into a chat room must not. The
    // job's Preview button opens it once `ready`.
    return {
      summary: `Started a preview of PR #${number}`,
      projectId: project.id,
      number,
      title: pr.title,
      branch: pr.headRef,
      jobId: slot.jobId,
      status: slot.status,
      port: slot.port,
    };
  },

  // ---- projects & deploy --------------------------------------------------

  async create_project(input) {
    const name = requireString(input, 'name').slice(0, 80);
    const folderName = optionalString(input, 'folderName');
    const store = useProjectStore.getState();
    const projectId = await store.createProject({ name, ...(folderName ? { folderName } : {}) });
    if (!projectId) throw new Error('The workspace refused to create the project (do you have permission?)');
    // The same selection the New-project dialog makes, so the pane and the
    // dock's context move to the project the user just asked for.
    store.selectProject(projectId);
    return { summary: `Created project "${name}"`, projectId, name };
  },

  async save_deploy_environments(input) {
    const project = requireProject(requireString(input, 'projectId'));
    const rows = requireRows(input, 'environments');
    const stored = useProjectStore.getState().projects.get(project.id)?.deployConfig;
    const existing = new Map((stored?.environments ?? []).map((e) => [e.id, e]));
    const environments: DeployEnvironment[] = rows.map((row, i) => {
      const id = optionalString(row, 'id');
      // A known id keeps the row's identity (deploy history and `deployed:<id>`
      // statuses hang off it) and whatever the editor set that the model does
      // not speak of, such as its color. An id the project does not have is a
      // misremembered one, not a new environment: refused rather than minted.
      const current = id ? existing.get(id) : undefined;
      if (id && !current) throw new Error(`environments[${i}]: no environment with id ${id} — omit id for a new one, or copy it from list_deploy_environments`);
      const testCommand = optionalString(row, 'testCommand');
      return {
        ...current,
        id: current?.id ?? newEnvId(),
        name: requireString(row, 'name'),
        branch: requireString(row, 'branch'),
        command: requireString(row, 'command'),
        ...(testCommand ? { testCommand } : {}),
        onDeploySuccess:
          row.onDeploySuccess === undefined
            ? (current?.onDeploySuccess ?? 'none')
            : requireEnum<DeploySuccessAction>(row, 'onDeploySuccess', DEPLOY_SUCCESS_ACTIONS),
      };
    });
    // The workspace replaces the whole deploy config: keep what this tool does not edit (its audits).
    await useProjectStore.getState().updateProject(project.id, { deployConfig: { ...stored, environments } });
    return { summary: `Saved ${plural(environments.length, 'deploy environment')}`, projectId: project.id, environments };
  },

};

/** Every client tool this build runs: the workspace's own, and the paid modules' (an empty set in Community). */
export const assistantClientTools: Record<string, AssistantToolExecutor> = { ...workspaceTools, ...businessAssistantTools };

/**
 * Run one tool call. Never throws: the outcome is what goes back to the
 * server as `assistant:tool_result`.
 */
export async function runAssistantClientTool(
  name: string,
  input: Record<string, unknown>,
  host: AssistantToolHost,
): Promise<{ ok: boolean; result: unknown }> {
  if (!ASSISTANT_CLIENT_TOOL_NAMES.has(name) || !assistantClientTools[name]) {
    return { ok: false, result: { error: `This client does not run a tool named ${name}` } };
  }
  try {
    const result = await assistantClientTools[name](input ?? {}, host);
    return { ok: true, result };
  } catch (err) {
    return { ok: false, result: { error: err instanceof Error ? err.message : String(err) } };
  }
}
